// The company views: what they work out before anything is drawn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentsOf, decision, draftFrom, draftOf, holding, meterTone, moved, pulse, rebase, requestOf, rhythmOf, runOn, triggerOf, waitingFor } from '../company/model.js';

const here = dirname(fileURLToPath(import.meta.url));
const { TEMPLATES } = createRequire(import.meta.url)('../../../../server/modules/orchestration/company/templates.js');

const item = (id, over = {}) => ({ id, state: 'proposed', title: id, ...over });
const company = (over = {}) => ({ id: 'c', state: 'running', killedAt: null, cycle: null, objectives: [], departments: [], budget: { active: 0 }, ...over });
const plan = (...items) => company({ cycle: { id: 'y', status: 'proposed', brakes: [], items } });

test('one word for the state of a company', () => {
  assert.equal(pulse(company({ state: 'paused' })), 'paused');
  assert.equal(pulse(company({ state: 'paused', killedAt: 5 })), 'killed');
  assert.equal(pulse(plan(item('a'))), 'waiting');
  assert.equal(pulse(company({ cycle: { status: 'held', items: [], brakes: [] } })), 'held');
  assert.equal(pulse(company({ budget: { active: 2 } })), 'working');
  assert.equal(pulse(company()), 'idle');
});

test('what holds it back is said once', () => {
  const quiet = { code: 'quiet', params: {} };
  const claude = { code: 'usage.ceiling', params: { service: 'claude', limit: '5h' } };
  assert.deepEqual(holding(company({ cycle: { status: 'held', items: [], brakes: [quiet] } })), [quiet]);
  const running = company({ cycle: { status: 'running', brakes: [], items: [item('a', { state: 'waiting', hold: [claude, quiet] }), item('b', { state: 'waiting', hold: [claude] }), item('c', { state: 'started', hold: [quiet] })] } });
  assert.deepEqual(holding(running), [claude, quiet]);
  assert.deepEqual(holding(company({ cycle: { status: 'closed', brakes: [quiet], items: [] } })), []);
});

test('the plan is answered in the order of the user, and survives a change of the plan', () => {
  const c = plan(item('a'), item('b'), item('d'));
  let draft = rebase(null, c);
  draft.order = moved(draft.order, 'd', -1);
  draft.dropped.add('a');
  draft.notes.a = ' not now ';
  assert.deepEqual(decision(c, draft), { id: 'c', cycle: 'y', approve: ['d', 'b'], veto: [{ id: 'a', note: 'not now' }] });
  draft = rebase(draft, plan(item('a'), item('b'), item('e')));
  assert.deepEqual(draft.order, ['a', 'b', 'e']);
  assert.ok(draft.dropped.has('a'));
  assert.deepEqual(moved(['a', 'b'], 'a', -1), ['a', 'b']);
  assert.equal(waitingFor(c), 1);
});

test('a meter past its ceiling is over, and one without a ceiling never is', () => {
  assert.equal(meterTone({ pct: 71, max: 70 }), 'over');
  assert.equal(meterTone({ pct: 70, max: 70 }), 'near');
  assert.equal(meterTone({ pct: 20, max: 70 }), 'ok');
  assert.equal(meterTone({ pct: 99, max: null }), 'ok');
  assert.equal(meterTone({ pct: 10, max: 70, reached: true }), 'over');
});

test('a rhythm goes to the form and back', () => {
  for (const trigger of [{ type: 'manual' }, { type: 'interval', minutes: 240 }, { type: 'schedule', cron: '30 8 * * *' }, { type: 'schedule', cron: '0 9 * * 1-5', tz: 'Europe/Madrid' }, { type: 'schedule', cron: '15 7 * * 3' }, { type: 'schedule', cron: '*/30 9-17 1 * *' }]) {
    assert.deepEqual(triggerOf(rhythmOf(trigger)), trigger);
  }
  assert.equal(rhythmOf({ type: 'schedule', cron: '0 9 * * 7' }).day, 0);
});

const defaults = { autonomy: 'proposes', gate: 'none', telegram: true, afterReset: 'hold', limits: { missionsPerCycle: 2 }, ceilings: { all: { window: 70, weekly: 80 }, services: {} }, quiet: { from: '23:00', to: '07:00' }, rhythm: { type: 'schedule', cron: '0 9 * * *' }, digest: { type: 'schedule', cron: '0 9 * * 1' } };
const template = {
  id: 'content-studio', name: 'Content', purpose: 'p', chief: 'direction',
  crews: [{ key: 'direction', name: 'Direction', description: '', members: [{ name: 'chief', agent: 'claude' }] }, { key: 'writing', name: 'Writing', description: '', members: [{ name: 'w', agent: 'claude' }] }, { key: 'editorial', name: 'Editorial', description: '', members: [{ name: 'e', agent: 'claude' }] }],
  departments: [{ crew: 'editorial', name: 'Editorial', remit: 'r' }, { crew: 'writing', name: 'Writing', remit: 'r' }],
  objectives: [{ title: 't', result: 'r', priority: 'high', department: 'writing' }],
};

test('a template becomes the request that creates it', () => {
  const d = draftFrom(template, defaults, { projects: ['p1'], say: (key, text) => (key.endsWith('_name') ? 'Estudio' : text) });
  assert.equal(d.name, 'Estudio');
  runOn(d, 'codex', 'gpt');
  assert.deepEqual(agentsOf(d, new Map()), [{ agent: 'codex', model: 'gpt' }]);
  const { path, body } = requestOf(d);
  assert.equal(path, 'companies/setup');
  assert.equal(body.company.objectives[0].department, 1);
  assert.equal(body.company.chief, 'direction');
  assert.equal(body.crews.length, 3);
  d.departments[0].crew = 'existing'; // a crew that nobody uses any more is not created
  assert.deepEqual(requestOf(d).body.crews.map((c) => c.key), ['direction', 'writing']);
  assert.equal(template.crews[1].members[0].agent, 'claude'); // the catalogue is not touched
});

test('settings of a company go back as they came', () => {
  const c = company({ name: 'n', purpose: '', projects: ['p'], ...defaults, chief: { crew: 'k' }, departments: [{ id: 'd1', crew: 'k2', name: 'E', remit: '' }], rhythm: { trigger: defaults.rhythm }, digest: null, quiet: null });
  const { path, body } = requestOf(draftOf(c, defaults));
  assert.equal(path, 'companies/update');
  assert.equal(body.quiet, null);
  assert.equal(body.digest, null);
  assert.deepEqual(body.rhythm, defaults.rhythm);
  assert.deepEqual(body.departments, [{ id: 'd1', crew: 'k2', name: 'E', remit: '' }]);
});

test('every template of the server is translated, and the English is the server\'s', async () => {
  const strings = (await import('data:text/javascript,' + encodeURIComponent(readFileSync(join(here, '../../i18n/companies.js'), 'utf8')))).default;
  for (const t of TEMPLATES) {
    const T = 'or_cot_' + t.id.replace(/-/g, '_') + '_';
    const same = (key, text) => assert.equal(strings[key]?.[0], text, key);
    same(T + 'name', t.name);
    same(T + 'purpose', t.purpose);
    for (const [key, name, remit] of t.departments) { same(T + key, name); same(T + key + '_r', remit); }
    t.objectives.forEach(([title, result], i) => { same(T + 'o' + i, title); same(T + 'o' + i + '_m', result); });
  }
});
