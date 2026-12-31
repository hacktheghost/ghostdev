'use strict';
// Companies end to end on the test server: the cycle, the plan and its approval, the brakes on
// real missions, pause and kill, and a restart in the middle. The agents are stand-ins; the test
// itself speaks for the chief, with the token of its session.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createCrewBox, refusal, waitFor } = require('./helpers/orch-crew');

const ENV = { GHOSTDEV_DELIVERY: 'off', GHOSTDEV_COMPANY_TICK_MS: '200', GHOSTDEV_COMPANY_TIDY_MS: '600000' };
let t;
test.before(async () => { t = await createCrewBox('gdco-', ENV); });
test.after(() => t.cleanup());

// The stand-in agent has no usage meter: the user accepts working without one.
const OPEN = { quiet: null, rhythm: { type: 'manual' }, digest: null, ceilings: { services: { fake: null } } };
const get = (c) => t.get(`/companies/get?id=${c.id}`);
const post = (path, body) => t.ok(t.post(path, body));
const until = (c, match, what) => waitFor(async () => { const v = await get(c); return match(v) && v; }, { what, timeout: 40000 });
async function company(fields = {}, { state = 'running', objectives } = {}) {
  const lead = (name) => [t.member('lead', { name, lead: true })];
  const crew = async (name) => t.crew(lead('lead'), { name });
  const [dir, eng, docs] = [await t.crew(lead('chief'), { name: 'Direction' }), await crew('Engineering'), await crew('Docs')];
  const c = await post('/companies/create', Object.assign({}, OPEN, {
    name: 'Acme', purpose: 'Greet everybody.', projects: [t.project.id], chief: { crew: dir.id },
    departments: [{ crew: eng.id, name: 'Engineering', remit: 'Builds.' }, { crew: docs.id, name: 'Docs', remit: 'Writes.' }],
    objectives: objectives || [{ title: 'Greetings work', result: 'The test passes', priority: 'high', department: 0 }, { title: 'Docs are true', result: 'Checked', department: 1 }]
  }, fields));
  if (state === 'running') await post('/companies/resume', { id: c.id });
  return Object.assign(c, { eng, docs, dir });
}
// Start a cycle and be its chief.
async function cycle(c) {
  await post('/companies/cycle', { id: c.id });
  const v = await until(c, (x) => x.cycle && x.cycle.status === 'thinking', 'the chief at work');
  const who = await t.who(v.cycle.ws);
  return Object.assign(who, { cycle: v.cycle, do: (what, body) => t.agent(who, 'POST', `/agent/company/${what}`, body) });
}
const plan = (c, department = 'Engineering', more = {}) => Object.assign({ department, brief: `Work for ${department}`, title: `Do ${department}`, objective: c.objectives[department === 'Docs' ? 1 : 0].id }, more);
const finish = async (mission) => t.ok(t.report(await t.who((await t.mission(mission)).lead), 'Done and tested.'));

test('proposes: the chief plans, the user approves in an order, missions start, the report tells', async () => {
  const c = await company();
  assert.strictEqual(c.state, 'paused', 'a new company is paused');
  const chief = await cycle(c);
  assert.match(await t.prompt(chief), /You are "chief", the chief of the company "Acme"[\s\S]*Greetings work[\s\S]*ghostdev company submit/);
  const brief = await t.ok(t.agent(chief, 'GET', '/agent/company'));
  assert.match(brief.text, /Engineering: Builds\.[\s\S]*at most 2 mission\(s\) in this cycle, and 4 of 4 left today/);

  refusal(await chief.do('assign', plan(c, 'Sales')), 404, 'company.noDepartment');
  refusal(await chief.do('assign', plan(c, 'Docs', { objective: 'none' })), 404, 'company.noObjective');
  const one = await t.ok(chief.do('assign', plan(c)));
  assert.deepStrictEqual([one.waitsForUser, one.left], [true, 1]);
  refusal(await chief.do('assign', plan(c, 'Engineering', { brief: 'More of it' })), 409, 'company.departmentBusy');
  const two = await t.ok(chief.do('assign', plan(c, 'Docs', { department: 'docs' })));
  refusal(await chief.do('assign', plan(c, 'Docs', { brief: 'And more', despite: 'it is urgent' })), 409, 'company.limit.cycle');
  await t.ok(chief.do('progress', { objective: c.objectives[0].id, text: 'README greets', percent: 40, achieved: true }));
  const sent = await t.ok(chief.do('submit', { text: 'Two small things.' }));
  assert.strictEqual(sent.status, 'proposed');

  let v = await get(c);
  assert.deepStrictEqual(v.cycle.items.map((i) => [i.state, i.mission]), [['proposed', null], ['proposed', null]], 'nothing starts by itself');
  assert.deepStrictEqual([v.objectives[0].progress, v.objectives[0].status, v.objectives[0].claimed.text], [40, 'open', 'README greets'], 'achieved is the user\'s word');
  assert.ok((await t.get('/notices')).some((n) => n.code === 'company.plan' && n.level === 'attention' && n.params.count === 2));
  refusal(await t.post('/companies/cycle', { id: c.id }), 409, 'company.planWaits');

  v = await post('/companies/plan/decide', { id: c.id, cycle: v.cycle.id, approve: [two.item, one.item] });
  assert.deepStrictEqual(v.cycle.items.map((i) => [i.id, i.state]), [[two.item, 'started'], [one.item, 'started']], 'in the order of the user');
  v = await until(c, (x) => x.cycle.status === 'closed' && x.cycle.report, 'the report');
  assert.deepStrictEqual([v.cycle.report.started.length, v.cycle.report.words, v.cycle.report.needs.map((n) => n.kind)], [2, 'Two small things.', ['objective']]);
  assert.deepStrictEqual([v.budget.startedToday, v.departments.map((d) => d.state)], [2, ['working', 'working']]);
  assert.ok((await t.get('/notices')).some((n) => n.code === 'company.report'));
  assert.match((await t.get(`/companies/report?id=${c.id}`)).text, /Started:[\s\S]*Two small things\./);

  const mission = v.cycle.items[1].mission;
  const m = await t.mission(mission);
  assert.deepStrictEqual([m.company.objective, m.company.department, m.company.approved], [c.objectives[0].id, v.departments[0].id, true]);
  assert.match(await t.prompt(await t.who(m.lead)), /written by "chief", the chief agent of the company "Acme"[\s\S]*Your user approved it/);
  assert.deepStrictEqual((await get(c)).objectives[0].missions, [mission]);
  refusal(await chief.do('skip', { department: 'Docs', why: 'x' }), 409, 'company.cycleOver');
  refusal(await t.agent(await t.who(m.lead), 'GET', '/agent/company'), 403, 'company.notChief');
  refusal(await t.post('/crews/delete', { id: c.eng.id }), 409, 'crew.busy');
  await finish(mission);

  const next = await cycle(c);
  const seen = await t.ok(t.agent(next, 'GET', '/agent/company'));
  assert.match(seen.text, new RegExp(`since the last cycle: mission ${mission} "Do Engineering" done: "Done and tested\\."`));
  refusal(await next.do('assign', plan(c, 'Docs', { brief: 'Second' })), 409, 'company.departmentBusy');
  await t.ok(next.do('assign', plan(c, 'Docs', { brief: 'Second', despite: 'the first waits for review' })));
  await t.ok(next.do('skip', { department: 'Engineering', why: 'nothing left' }));
  await t.ok(t.report(next, 'By the ordinary report.')); // also ends the cycle
  v = await until(c, (x) => x.cycle.status === 'proposed', 'the second plan');
  assert.deepStrictEqual(v.cycle.left.map((l) => [l.why, l.by]), [['nothing left', 'chief']]);
  v = await post('/companies/plan/decide', { id: c.id, cycle: v.cycle.id, veto: [{ id: v.cycle.items[0].id, note: 'not now' }] });
  assert.deepStrictEqual([v.cycle.status, v.cycle.items[0].state, v.cycle.items[0].note], ['closed', 'vetoed', 'not now']);
  assert.deepStrictEqual(v.cycle.report.moved.map((x) => x.mission), [mission]);
  await post('/companies/kill', { id: c.id });
});

test('acts within limits: starts by itself, except what an objective or a crew asks for', async () => {
  const c = await company({ autonomy: 'acts', gate: 'human' });
  await post('/companies/objectives/save', { company: c.id, id: c.objectives[1].id, autonomy: 'proposes' });
  const chief = await cycle(c);
  await t.ok(chief.do('assign', plan(c)));
  await t.ok(chief.do('assign', plan(c, 'Docs')));
  const told = await t.ok(chief.do('submit', { text: 'Go.' }));
  assert.deepStrictEqual(told.items.map((i) => i.state), ['started', 'proposed']);
  const v = await get(c);
  const m = await t.mission(v.cycle.items[0].mission);
  assert.deepStrictEqual([m.gate, m.company.approved], ['human', false], 'the review gate stays');
  assert.match(await t.prompt(await t.who(m.lead)), /Your user has not read it/);
  await finish(m.id);
  assert.strictEqual((await t.mission(m.id)).status, 'review');
  await post('/companies/kill', { id: c.id });
});

test('no reading of usage: the cycle is held, says so once, and goes on when the user accepts it', async () => {
  const c = await company({ ceilings: {} });
  await post('/companies/cycle', { id: c.id });
  let v = await until(c, (x) => x.cycle && x.cycle.brakes.length, 'the brake');
  assert.deepStrictEqual([v.cycle.status, v.cycle.brakes[0].code, v.budget.meters[0].brakes[0].code], ['held', 'usage.missing', 'usage.missing']);
  await new Promise((r) => setTimeout(r, 700));
  assert.strictEqual((await t.get('/notices')).filter((n) => n.code === 'company.held' && n.params.company === c.id).length, 1);
  assert.strictEqual((await t.get('/crews/missions')).filter((m) => m.company && m.company.id === c.id).length, 0);
  await post('/companies/update', { id: c.id, ceilings: { services: { fake: null } } });
  v = await until(c, (x) => x.cycle.status === 'thinking', 'the chief after the brake');
  assert.ok(v.cycle.heldBy[0].until >= v.cycle.heldBy[0].at, 'the entry keeps how long');
  await post('/companies/kill', { id: c.id });
});

test('the daily cap holds an approved mission back, in the entry and in the report', async () => {
  const c = await company({ autonomy: 'acts', limits: { missionsPerDay: 1 } });
  const chief = await cycle(c);
  await t.ok(chief.do('assign', plan(c)));
  await t.ok(chief.do('assign', plan(c, 'Docs')));
  const told = await t.ok(chief.do('submit', { text: 'Go.' }));
  assert.deepStrictEqual(told.items.map((i) => i.state), ['started', 'waiting']);
  let v = await until(c, (x) => x.cycle.report, 'the report');
  assert.deepStrictEqual([v.cycle.status, v.cycle.items[1].hold[0].code, v.cycle.report.waiting[0].brakes[0].code], ['running', 'limit.day', 'limit.day']);
  await post('/companies/update', { id: c.id, limits: { missionsPerDay: 5 } });
  v = await until(c, (x) => x.cycle.status === 'closed', 'the rest of the plan');
  assert.strictEqual(v.cycle.items[1].state, 'started');
  await post('/companies/kill', { id: c.id });
});

test('pause stops new work at once and lets missions go on; their delegations wait', async () => {
  const c = await company({ autonomy: 'acts' });
  const crew = await t.squad({ name: 'Squad' });
  await post('/companies/update', { id: c.id, departments: [Object.assign({}, c.departments[0], { crew: crew.id }), c.departments[1]] });
  const chief = await cycle(c);
  await t.ok(chief.do('assign', plan(c)));
  await t.ok(chief.do('submit', { text: 'Go.' }));
  const m = (await get(c)).cycle.items[0].mission;
  const lead = await t.who((await t.mission(m)).lead);
  await post('/companies/pause', { id: c.id });
  refusal(await t.post('/companies/cycle', { id: c.id }), 409, 'company.paused');
  const given = await t.ok(t.delegate(lead, 'builder', 'Build it'));
  assert.deepStrictEqual([given.state, /the company is paused/.test(given.held)], ['queued', true]);
  assert.strictEqual((await t.mission(m)).status, 'running', 'the mission itself goes on');
  await post('/companies/resume', { id: c.id });
  await waitFor(async () => (await t.row(m, 'builder')).ws, { what: 'the builder after the pause' });
  // The company's own cap on agents counts across its missions.
  await post('/companies/update', { id: c.id, limits: { maxAgents: 2 } });
  refusal(await t.delegate(lead, 'tester', 'Test it'), 409, 'crew.limit.company');
  await post('/companies/kill', { id: c.id });
});

test('the kill switch ends the agents of every mission and drops the plan', async () => {
  const c = await company({ autonomy: 'acts', limits: { missionsPerDay: 1 } });
  const chief = await cycle(c);
  await t.ok(chief.do('assign', plan(c)));
  await t.ok(chief.do('assign', plan(c, 'Docs')));
  await t.ok(chief.do('submit', { text: 'Go.' }));
  const m = (await get(c)).cycle.items[0].mission;
  const lead = await t.who((await t.mission(m)).lead);
  const v = await post('/companies/kill', { id: c.id });
  assert.deepStrictEqual([v.state, v.stopped, v.cycle.status, v.cycle.items[1].state], ['paused', [m], 'cancelled', 'dropped']);
  assert.ok(v.killedAt);
  assert.strictEqual((await t.mission(m)).status, 'stopped');
  await waitFor(async () => !(await t.get('/sessions')).some((s) => s.name === lead.session), { what: 'the lead\'s session to end' });
  assert.ok(await t.ws(lead.id), 'its work stays');
  // While the chief itself is starting, too: nobody is left at work.
  await post('/companies/resume', { id: c.id });
  await post('/companies/cycle', { id: c.id });
  await post('/companies/kill', { id: c.id });
  await waitFor(async () => {
    const mine = (await t.get('/crews/missions')).filter((x) => x.company && x.company.id === c.id);
    const spaces = new Set(mine.flatMap((x) => x.members.map((y) => y.ws)).filter(Boolean));
    const list = await t.get('/workspaces');
    return mine.every((x) => ['stopped', 'done'].includes(x.status)) && list.every((w) => !spaces.has(w.id) || w.status !== 'creating') && !(await t.get('/sessions')).some((s) => spaces.has(s.workspaceId));
  }, { what: 'no agent of the company left', timeout: 40000 });
});

test('a word to the chief: now while it plans, else in its next briefing', async () => {
  const c = await company();
  assert.strictEqual((await post('/companies/message', { id: c.id, text: 'Prefer the docs.' })).delivered, 'next');
  const chief = await cycle(c);
  assert.match(await t.prompt(chief), /From your user since the last cycle[\s\S]*Prefer the docs\./);
  assert.strictEqual((await post('/companies/message', { id: c.id, text: 'And be brief.' })).delivered, 'now');
  assert.ok((await t.inbox(chief)).some((m) => m.body === 'And be brief.'));
  assert.deepStrictEqual((await get(c)).notes, []);
  await post('/companies/kill', { id: c.id });
});

test('a chief that goes away fails the cycle, once, and the next one can run', async () => {
  const c = await company();
  const chief = await cycle(c);
  await t.quit(chief);
  const v = await until(c, (x) => x.cycle.status === 'failed', 'the failed cycle');
  assert.strictEqual(v.cycle.reason.code, 'chief.ended');
  assert.strictEqual((await t.get('/notices')).filter((n) => n.params && n.params.company === c.id && n.level === 'error').length, 1);
  await cycle(c);
  await post('/companies/kill', { id: c.id });
});

test('set up from a template in one go, or not at all', async () => {
  const { templates } = await t.get('/companies/templates');
  const base = templates.find((x) => x.id === 'content-studio');
  const crews = base.crews.map((k) => Object.assign({}, k, { members: k.members.map((m) => Object.assign({}, m, { agent: 'fake' })) }));
  const index = (key) => base.departments.findIndex((d) => d.crew === key);
  const body = {
    crews, company: Object.assign({}, OPEN, {
      name: base.name, purpose: base.purpose, projects: [t.project.id], chief: { crew: base.chief }, departments: base.departments,
      objectives: base.objectives.map((o) => Object.assign({}, o, { department: index(o.department) }))
    })
  };
  const before = (await t.get('/crews')).length;
  const bad = structuredClone(body);
  bad.company.objectives[1].result = '';
  assert.strictEqual(refusal(await t.post('/companies/setup', bad), 400, 'company.required').field, 'objectives.1.result');
  assert.strictEqual((await t.get('/crews')).length, before, 'no crew is left behind');
  const c = await post('/companies/setup', body);
  assert.deepStrictEqual([c.state, c.departments.length, c.objectives.length, (await t.get('/crews')).length - before], ['paused', 3, 3, 4]);
  refusal(await t.post('/crews/delete', { id: c.departments[0].crew }), 409, 'crew.inCompany');
  refusal(await t.post('/companies/update', { id: c.id, departments: c.departments.slice(1) }), 409, 'company.departmentUsed');
  await post('/companies/delete', { id: c.id });
  refusal(await t.post('/companies/pause', { id: c.id }), 404, 'company.notFound');
  await post('/crews/delete', { id: c.departments[0].crew });
});

// Change what the server kept while it is down.
async function between(change, env) {
  const file = P.join(t.app().server.config.stateDir, 'state.json');
  await t.app().close();
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(state.data);
  fs.writeFileSync(file, JSON.stringify(state));
  await t.restart(env);
}
const slot = (data, name) => data[Object.keys(data).find((k) => k.endsWith(`:${name}`))];

test('a restart neither loses a cycle nor runs it twice', async () => {
  const c = await company({ autonomy: 'acts' });
  const chief = await cycle(c);
  const mine = async () => (await t.get('/crews/missions')).filter((m) => m.company && m.company.id === c.id);
  const origin = (await t.ws(chief.id)).origin;
  assert.deepStrictEqual([origin.role, origin.company], ['chief', { id: c.id, cycle: chief.cycle.id, name: 'Acme', n: chief.cycle.n }]);
  // As if it had stopped right after the chief was asked for, before that was written down.
  await between((data) => { Object.assign(slot(data, 'companyCycles')[c.id].at(-1), { status: 'starting', mission: null, ws: null }); delete data.workspaces.find((w) => w.id === chief.id).origin; });
  let v = await until(c, (x) => x.cycle.status === 'thinking', 'the same cycle');
  assert.deepStrictEqual((await t.ws(chief.id)).origin, origin, 'written down for those from before');
  assert.deepStrictEqual([v.cycle.id, v.cycle.ws, (await mine()).length], [chief.cycle.id, chief.id, 1]);
  await t.ok(chief.do('assign', plan(c)));
  await t.ok(chief.do('submit', { text: 'Go.' }));
  v = await until(c, (x) => x.cycle.status === 'closed', 'the plan');
  const mission = v.cycle.items[0].mission;
  // The same for a mission of the plan, and for one that nobody had started.
  await between((data) => {
    const cyc = slot(data, 'companyCycles')[c.id].at(-1);
    Object.assign(cyc, { status: 'running' });
    Object.assign(cyc.items[0], { state: 'starting', mission: null });
    cyc.items.push(Object.assign({}, cyc.items[0], { id: 'never001', department: v.departments[1].id, title: 'Never started' }));
  });
  v = await until(c, (x) => x.cycle.status === 'closed' && x.cycle.items.every((i) => i.state === 'started'), 'both missions');
  assert.strictEqual(v.cycle.items[0].mission, mission);
  assert.strictEqual((await mine()).length, 3, 'the chief, the old mission and the new one');
  await post('/companies/kill', { id: c.id });
});

test('the rhythm opens cycles; a missed one is said, a plan that waits is not overtaken', async () => {
  const c = await company({ rhythm: { type: 'interval', minutes: 60 }, digest: { type: 'schedule', cron: '0 9 * * 1' } });
  assert.ok((await get(c)).rhythm.nextRun > Date.now());
  const due = (ago, digest) => between((data) => {
    const own = slot(data, 'companies').find((x) => x.id === c.id);
    own.rhythm.nextRun = Date.now() - ago;
    if (digest) own.digest.nextRun = Date.now() - 1000;
  });
  await due(1000);
  let v = await until(c, (x) => x.cycle && x.cycle.status === 'thinking', 'the cycle that was due');
  assert.deepStrictEqual([v.cycle.source, v.cycle.n], ['interval', 1]);
  const chief = await t.who(v.cycle.ws);
  await t.ok(t.agent(chief, 'POST', '/agent/company/assign', plan(c)));
  await t.ok(t.agent(chief, 'POST', '/agent/company/submit', { text: 'Please.' }));
  await due(1000, true);
  v = await until(c, (x) => x.cycle.skipped === 1 && x.reports.digest, 'the slot that was left out, and the digest');
  assert.deepStrictEqual([v.cycle.status, v.cycle.n, v.reports.digest.kind], ['proposed', 1, 'week']);
  await post('/companies/plan/decide', { id: c.id, cycle: v.cycle.id, veto: v.cycle.items.map((i) => i.id) });
  await until(c, (x) => x.cycle.status === 'closed', 'the end of the first');
});

test('the workspace of the chief is archived after its cycle', async () => {
  await t.restart({ GHOSTDEV_COMPANY_TIDY_MS: '300' });
  const c = await company();
  const chief = await cycle(c);
  await t.ok(chief.do('submit', { text: 'Nothing to do.' }));
  await waitFor(async () => (await t.ws(chief.id)).status === 'archived', { what: 'the archived workspace' });
  const { cycles } = await t.get(`/companies/cycles?id=${c.id}`);
  assert.deepStrictEqual([cycles.length, cycles[0].status, cycles[0].left.length], [1, 'closed', 2]);
  // The release of the crews did it: once, and the place it took is free.
  const m = (await t.get('/crews/missions')).find((x) => x.lead === chief.id);
  const row = m.members.find((r) => r.ws === chief.id);
  assert.deepStrictEqual([row.released.rule, row.released.by, m.sessionsClosed], ['mission', 'server', 1]);
  const { entries } = await t.get(`/crews/missions/activity?id=${m.id}`);
  assert.deepStrictEqual(['released', 'archived'].map((type) => entries.filter((e) => e.type === type).length), [1, 1]);
  assert.strictEqual((await get(c)).budget.active, 0);
});

test('a finished mission of a company: its agents are released once, and count no more', async () => {
  const c = await company({ autonomy: 'acts' });
  await post('/crews/update', { id: c.eng.id, release: { leadAfter: 0 } });
  const chief = await cycle(c);
  await t.ok(chief.do('assign', plan(c)));
  await t.ok(chief.do('submit', { text: 'Go.' }));
  const v = await until(c, (x) => x.cycle.items[0].mission, 'the mission');
  const { mission } = v.cycle.items[0];
  await waitFor(async () => (await t.mission(mission)).lead, { what: 'its lead' });
  await finish(mission);
  const m = await waitFor(async () => { const x = await t.mission(mission); return x.members.every((r) => !r.ws || r.released) && x; }, { what: 'everybody released', timeout: 30000 });
  assert.strictEqual(m.sessionsClosed, 1);
  assert.strictEqual((await t.get(`/crews/missions/activity?id=${mission}`)).entries.filter((e) => e.type === 'released').length, 1);
  assert.strictEqual((await t.ws(m.lead)).status, 'ready', 'a member keeps its workspace');
  await waitFor(async () => (await get(c)).budget.active === 0, { what: 'nobody at work' });
});

test('the command: the chief inside its cycle, the user outside', async () => {
  const { spawn } = require('child_process');
  const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
  const url = `http://127.0.0.1:${t.app().port}`;
  const cli = (env, ...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'company', ...args], { env: Object.assign({ PATH: process.env.PATH, HOME: t.box.tmp, GHOSTDEV_URL: url }, env), stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { text += d; });
    child.on('close', (code) => resolve({ code, text }));
  });
  const c = await company({ name: 'Commanded' });
  const chief = await cycle(c);
  const own = (...args) => cli({ GHOSTDEV_WS: chief.id, GHOSTDEV_TOKEN: chief.token }, ...args);
  const user = (...args) => cli({}, ...args);
  assert.match((await own()).text, /Objectives \(highest priority first\):/);
  assert.match((await own('assign', 'Docs', 'Check the README', '--title', 'README', '--objective', c.objectives[1].id)).text, /on the plan for Docs: "README"; your user approves it first/);
  assert.strictEqual((await own('assign', 'Docs', 'x')).code, 2, 'an objective is needed');
  assert.strictEqual((await own('assign', 'Docs', 'Another', '--objective', c.objectives[1].id)).code, 5);
  assert.match((await own('progress', c.objectives[1].id, 'half of it read', '--percent', '50')).text, /Docs are true: 50 %/);
  assert.strictEqual((await own('pause', 'Commanded')).code, 3, 'an agent does not run the company');
  assert.match((await own('submit', 'One thing.')).text, /the plan waits for your user/);
  assert.match((await user('list')).text, /running {2}Commanded {2}cycle 1: proposed {2}WAITS FOR YOU/);
  assert.match((await user('show', 'commanded')).text, /Docs: README[\s\S]*approve it with: ghostdev company approve/);
  assert.match((await user('approve', 'Commanded')).text, /started {2}Docs: README/);
  await until(c, (x) => x.cycle.report, 'the report');
  assert.match((await user('report', 'Commanded')).text, /report of cycle 1[\s\S]*One thing\./);
  assert.match((await user('pause', 'Commanded')).text, /paused/);
  assert.strictEqual((await user('cycle', 'Commanded')).code, 5);
  assert.match((await user('kill', 'Commanded')).text, /1 mission\(s\) stopped/);
  assert.strictEqual((await user('show', 'nobody')).code, 4);
});

test('preview: the next times of a rhythm and what the meters say, and nothing is changed', async () => {
  const before = (await t.get('/companies')).length;
  const v = await post('/companies/preview', { trigger: { type: 'interval', minutes: 120 }, agents: [{ agent: 'fake', model: null }] });
  assert.ok(v.next.length && v.next[0] > Date.now());
  assert.deepStrictEqual(v.meters.map((m) => [m.service, m.brakes.map((b) => b.code)]), [['fake', ['usage.missing']]]);
  const open = await post('/companies/preview', { agents: [{ agent: 'fake' }], ceilings: { services: { fake: null } } });
  assert.deepStrictEqual([open.meters[0].ceiling, open.meters[0].brakes], [null, []]);
  refusal(await t.post('/companies/preview', { trigger: { type: 'interval', minutes: 5 } }), 400, 'company.interval');
  refusal(await t.post('/companies/preview', { agents: 'fake' }), 400, 'company.choice');
  assert.strictEqual((await t.get('/companies')).length, before);
});
