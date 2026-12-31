'use strict';
// What a company may be made of, and every brake by itself (modules/orchestration/company).
const test = require('node:test');
const assert = require('node:assert');
const { createModel, isQuiet, DEFAULTS } = require('../modules/orchestration/company/model');
const { createBrakes, STALE_MS } = require('../modules/orchestration/company/brakes');
const { templates, TEMPLATES } = require('../modules/orchestration/company/templates');
const { createRoles } = require('../modules/orchestration/roles');
const reports = require('../modules/orchestration/company/report');
const { HttpError } = require('../lib/http');

const NOW = Date.UTC(2026, 5, 10, 12, 0);
const soon = NOW / 1000 + 3600;
const crewsById = new Map([
  ['dir', { id: 'dir', name: 'Direction', projects: 'all', members: [{ name: 'chief', lead: true, agent: 'claude' }] }],
  ['eng', { id: 'eng', name: 'Engineering', projects: ['p1'], members: [{ name: 'lead', lead: true, agent: 'claude' }, { name: 'b', agent: 'codex' }] }],
  ['far', { id: 'far', name: 'Elsewhere', projects: ['p9'], members: [{ name: 'lead', lead: true, agent: 'claude' }] }]
]);
const model = createModel({ app: { HttpError, projects: { get: (id) => (/^p\d$/.test(id) ? { id, name: id } : null) } }, crews: { peek: (id) => crewsById.get(id) || null } });
const BASE = { name: ' Acme ', projects: ['p1'], chief: { crew: 'dir' }, departments: [{ crew: 'eng', remit: 'Builds it' }] };
const make = (more = {}) => model.company(Object.assign({}, BASE, more), null);
const refused = (more, code, field) => assert.throws(() => make(more), (e) => { assert.deepStrictEqual([e.status, e.extra.code, e.extra.field], [400, code, field]); return true; });

test('a company starts with careful defaults', () => {
  const c = make();
  assert.deepStrictEqual([c.name, c.autonomy, c.gate, c.afterReset], ['Acme', 'proposes', 'none', 'hold']);
  assert.deepStrictEqual(c.limits, { missionsPerCycle: 2, missionsPerDay: 4, maxAgents: 3, chiefMinutes: 45 });
  assert.deepStrictEqual(c.ceilings, { all: { window: 70, weekly: 80 }, services: {} });
  assert.deepStrictEqual(c.quiet, { from: '23:00', to: '07:00' });
  assert.strictEqual(c.departments[0].name, 'Engineering');
  assert.strictEqual(DEFAULTS.rhythm.cron, '0 9 * * *');
});

test('what does not fit together is refused, with the field', () => {
  refused({ name: '' }, 'company.required', 'name');
  refused({ projects: [] }, 'company.projects', 'projects');
  refused({ projects: ['nope'] }, 'company.project', 'projects');
  refused({ departments: [] }, 'company.departments', 'departments');
  refused({ departments: [{ crew: 'eng', remit: '' }] }, 'company.required', 'departments.0.remit');
  refused({ departments: [{ crew: 'far', remit: 'x' }] }, 'company.crewProjects', 'departments.0.crew');
  refused({ departments: [{ crew: 'eng', remit: 'x' }, { crew: 'eng', name: 'Two', remit: 'x' }] }, 'company.crewTwice', 'departments.1.crew');
  refused({ chief: { crew: 'none' } }, 'company.crew', 'chief.crew');
  refused({ autonomy: 'free' }, 'company.choice', 'autonomy');
  refused({ limits: { missionsPerDay: 0 } }, 'company.range', 'limits.missionsPerDay');
  refused({ ceilings: { all: { window: 101, weekly: 50 } } }, 'company.range', 'ceilings.all.window');
  refused({ quiet: { from: '7', to: '08:00' } }, 'company.quiet', 'quiet');
  assert.throws(() => model.trigger({ type: 'interval', minutes: 10 }, 'rhythm'), (e) => e.extra.code === 'company.interval');
  assert.throws(() => model.trigger({ type: 'event' }, 'rhythm'));
});

test('an update keeps what it does not name, and the ids of departments', () => {
  const c = make({ ceilings: { services: { codex: null } } });
  const next = model.company({ name: 'New', departments: [Object.assign({}, c.departments[0], { remit: 'Else' })] }, c);
  assert.deepStrictEqual([next.name, next.departments[0].id, next.departments[0].remit], ['New', c.departments[0].id, 'Else']);
  assert.deepStrictEqual(next.ceilings, c.ceilings);
  assert.strictEqual(model.company({ quiet: null }, c).quiet, null);
});

test('quiet hours pass midnight, and are of a time zone', () => {
  const q = { from: '23:00', to: '07:00', tz: 'UTC' };
  const at = (h, m = 0) => Date.UTC(2026, 5, 10, h, m);
  assert.deepStrictEqual([at(22, 59), at(23), at(3), at(6, 59), at(7)].map((x) => isQuiet(q, x)), [false, true, true, true, false]);
  assert.deepStrictEqual([at(8), at(12), at(17)].map((x) => isQuiet({ from: '08:00', to: '17:00', tz: 'UTC' }, x)), [true, true, false]);
  assert.strictEqual(isQuiet(null, at(3)), false);
  assert.strictEqual(isQuiet({ from: '23:00', to: '07:00', tz: 'America/Mexico_City' }, at(12)), true);
});

// ---- the brakes ----

const window5 = (pct, more) => Object.assign({ id: 'five_hour', scope: 'window', label: '5-hour limit', pct, resetsAt: soon, state: 'ok' }, more);
const week = (pct) => ({ id: 'seven_day', scope: 'weekly', label: 'Weekly limit', pct, resetsAt: soon, state: 'ok' });
const claude = (limits, more) => Object.assign({ service: 'claude', name: 'Claude', limits, checkedAt: NOW, expired: [] }, more);
const codex = (more) => Object.assign({ service: 'codex', name: 'Codex', limits: [Object.assign(window5(10), { id: 'primary' })], checkedAt: NOW, expired: [] }, more);
function box({ readings = {}, budgets = {}, room = { ok: true }, company = {}, at = NOW } = {}) {
  const c = Object.assign(make({ quiet: null }), { state: 'running', starts: [] }, company);
  const all = Object.assign({ claude: claude([window5(10), week(10)]), codex: codex() }, readings);
  const asked = [];
  const b = createBrakes({ now: () => at, limitsOf: (agent) => all[agent], touch() {}, budgetOf: (agent) => budgets[agent] || null, room: (agent) => { asked.push(agent); return room; } });
  return { c, b, asked, crew: crewsById.get('eng'), codes: (list) => list.map((x) => x.code) };
}
const chief = { agent: 'claude' };
const mission = (t, more = {}) => t.codes(t.b.mission(t.c, Object.assign({ crew: t.crew, open: [], active: 0, despite: '' }, more)));

test('nothing holds a company with room', () => {
  const t = box();
  assert.deepStrictEqual(t.b.cycle(t.c, chief), []);
  assert.deepStrictEqual(mission(t), []);
  assert.deepStrictEqual(t.asked, ['claude', 'claude'], 'the machine is asked for the agent that starts');
});

test('paused, quiet hours, a busy or paused department, a deleted crew', () => {
  assert.deepStrictEqual(mission(box({ company: { state: 'paused' } })), ['company.paused']);
  assert.deepStrictEqual(mission(box({ company: { quiet: { from: '11:00', to: '13:00', tz: 'UTC' } } })), ['quiet']);
  const t = box();
  assert.deepStrictEqual(mission(t, { open: ['m1'] }), ['department.busy']);
  assert.deepStrictEqual(mission(t, { open: ['m1'], despite: 'urgent' }), []);
  assert.deepStrictEqual(mission(t, { crew: Object.assign({}, t.crew, { paused: true }) }), ['crew.paused']);
  assert.deepStrictEqual(mission(t, { crew: null }), ['crew.gone']);
});

test('the caps: missions in 24 hours, agents at once', () => {
  const HOUR = 3600 * 1000;
  assert.deepStrictEqual(mission(box({ company: { starts: [1, 2, 3, 4].map((h) => NOW - h * HOUR) } })), ['limit.day']);
  assert.deepStrictEqual(mission(box({ company: { starts: [1, 2, 3, 25].map((h) => NOW - h * HOUR) } })), []);
  assert.deepStrictEqual(mission(box(), { active: 3 }), ['limit.agents']);
});

test('usage above the ceiling, per window; at the ceiling is not above it', () => {
  const read = (a, b, company) => mission(box({ readings: { claude: claude([window5(a), week(b)]) }, company }));
  assert.deepStrictEqual(read(70, 80), []);
  assert.deepStrictEqual(read(71, 10), ['usage.ceiling']);
  assert.deepStrictEqual(read(10, 81), ['usage.ceiling']);
  assert.deepStrictEqual(read(60, 10, { ceilings: { all: { window: 70, weekly: 80 }, services: { claude: { window: 50, weekly: 80 } } } }), ['usage.ceiling']);
  const other = box({ readings: { codex: codex({ limits: [Object.assign(window5(90), { id: 'primary' })] }) } });
  assert.deepStrictEqual(mission(other), ['usage.ceiling'], 'any member counts, not the lead alone');
  assert.deepStrictEqual(other.b.cycle(other.c, chief), [], 'and the chief is asked for its own service only');
});

test('a reading that is not there holds; it is never taken for a low one', () => {
  const read = (reading, company) => { const t = box({ readings: { claude: reading }, company }); return t.codes(t.b.cycle(t.c, chief)); };
  assert.deepStrictEqual(read(claude([])), ['usage.missing']);
  assert.deepStrictEqual(read(claude([window5(10)])), ['usage.missing'], 'Claude reports both windows');
  assert.deepStrictEqual(mission(box({ readings: { codex: codex({ limits: [] }) } })), ['usage.missing']);
  assert.deepStrictEqual(mission(box({ readings: { codex: codex({ checkedAt: NOW - STALE_MS - 1 }) } })), ['usage.stale']);
  const waived = { ceilings: { all: { window: 70, weekly: 80 }, services: { claude: null } } };
  assert.deepStrictEqual(read(claude([]), waived), [], 'unless the user accepted it');
  assert.deepStrictEqual(read(claude([window5(100, { state: 'reached' })]), waived), ['usage.reached'], 'a limit that is reached holds all the same');
});

test('after a window reset the company holds, or lets the chief alone take the new reading', () => {
  const reset = claude([week(10)], { expired: [{ id: 'five_hour', scope: 'window', pct: 60, resetsAt: soon - 7200 }] });
  const hold = box({ readings: { claude: reset } });
  assert.deepStrictEqual(hold.codes(hold.b.cycle(hold.c, chief)), ['usage.expired']);
  const probe = box({ readings: { claude: reset }, company: { afterReset: 'chief' } });
  assert.deepStrictEqual(probe.b.cycle(probe.c, chief), []);
  assert.deepStrictEqual(mission(probe), ['usage.expired']);
});

const budget = (more = {}) => Object.assign({ id: 'deep', name: 'Deep', enabled: true, free: false, state: 'ok', by: null, day: { spent: 1, cap: 10, pct: 10, resetsAt: NOW + 1 }, month: { spent: 1, cap: 100, pct: 1, resetsAt: NOW + 1 } }, more);
test('a paid provider: its caps, the ceiling on them, and no cap at all', () => {
  const ask = (b, company) => mission(box({ budgets: { codex: b }, company }));
  assert.deepStrictEqual(ask(budget()), []);
  assert.deepStrictEqual(ask(budget({ state: 'reached', by: 'day' })), ['provider.reached']);
  assert.deepStrictEqual(ask(budget({ day: { spent: 8, cap: 10, pct: 80, resetsAt: NOW } })), ['provider.ceiling']);
  assert.deepStrictEqual(ask(budget({ enabled: false })), ['provider.off']);
  assert.deepStrictEqual(ask(budget({ state: 'none' })), ['provider.noCap']);
  assert.deepStrictEqual(ask(budget({ state: 'none' }), { ceilings: { all: { window: 70, weekly: 80 }, services: { deep: null } } }), []);
  assert.deepStrictEqual(ask(budget({ state: 'none', free: true })), [], 'a model on this machine costs nothing');
});

test('the resource guard has the last word, and is not asked in vain', () => {
  const t = box({ room: { ok: false, code: 'machine.memory', message: 'not enough memory', params: { free: 1 } } });
  assert.deepStrictEqual(t.b.cycle(t.c, chief), [{ code: 'machine.memory', message: 'not enough memory', params: { free: 1 } }]);
  assert.deepStrictEqual(mission(t), ['machine.memory']);
  const paused = box({ company: { state: 'paused' } });
  mission(paused);
  assert.deepStrictEqual(paused.asked, []);
});

test('the meters say the same as the brakes', () => {
  const t = box({ readings: { claude: claude([window5(88), week(41)]) }, budgets: { codex: budget() } });
  const [a, b] = t.b.meters(t.c, [chief, { agent: 'codex' }, chief]);
  assert.deepStrictEqual([a.service, a.rows.map((r) => [r.id, r.pct, r.max]), a.brakes.map((x) => x.code)], ['claude', [['five_hour', 88, 70], ['seven_day', 41, 80]], ['usage.ceiling']]);
  assert.deepStrictEqual([b.service, b.money, b.rows.map((r) => [r.id, r.spent, r.cap, r.max])], ['deep', true, [['day', 1, 10, 70], ['month', 1, 100, 80]]]);
});

// ---- templates, reports ----

test('every template can be set up as it is', () => {
  const list = templates(createRoles());
  assert.strictEqual(list.length, TEMPLATES.length, 'all their roles exist');
  for (const t of list) {
    const keys = t.crews.map((c) => c.key);
    assert.ok(keys.includes(t.chief) && !t.departments.some((d) => d.crew === t.chief), t.id);
    assert.ok(t.departments.every((d) => keys.includes(d.crew) && d.remit) && t.objectives.every((o) => keys.includes(o.department) && o.result), t.id);
    for (const c of t.crews) assert.strictEqual(c.members.filter((m) => m.lead).length, 1, `${t.id}/${c.key}`);
  }
});

test('a report has a mission behind each line, and marks the chief\'s words', () => {
  const m = (id, status, more) => Object.assign({ id, title: `T${id}`, project: 'p1', status, crew: 'eng', summary: 'did\nit', company: { department: 'd', objective: 'o' } }, more);
  const r = reports.build({
    kind: 'cycle', at: 2, since: 1, missions: [m('a', 'done'), m('b', 'failed')], open: [m('c', 'running'), m('d', 'running', { leadGone: true })],
    items: [{ id: 'i', state: 'waiting', title: 'Later', department: 'd', hold: [{ code: 'quiet', message: 'quiet hours' }] }], needs: [{ message: 'look' }], words: 'All good.',
    spend: { missions: 1, agents: 2, costUsd: null, usage: [{ name: 'Claude', label: '5h', pct: 10 }], before: [] }
  });
  assert.deepStrictEqual([r.moved, r.blocked, r.open].map((l) => l.map((x) => x.mission)), [['a'], ['b', 'd'], ['c']]);
  const text = reports.toText(r, { title: 'Report', names: { department: () => 'Eng', chief: 'chief' } });
  for (const part of ['- a Ta (Eng)', '- b Tb (Eng): failed', 'Later: quiet hours', '- look', "(the chief's words):\nAll good."]) assert.ok(text.includes(part), text);
});
