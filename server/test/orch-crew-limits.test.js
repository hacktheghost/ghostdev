'use strict';
// What the server refuses or holds back, the user's controls, and what survives a restart.
const test = require('node:test');
const assert = require('node:assert');
const { createCrewBox, refusal, waitFor } = require('./helpers/orch-crew');

let t;
const ok = (promise) => t.ok(promise);
const stateOf = async (mission, id) => (await t.mission(mission)).delegations.find((d) => d.task === id).state;
// A crew of fake agents; `extra` overrides the crew's fields.
const squad = (extra, fields) => t.squad(extra, fields);
const stop = async (id) => {
  const m = await t.mission(id);
  if (['planning', 'running', 'review'].includes(m.status)) await ok(t.post('/crews/missions/stop', { id }));
  for (const member of m.members) if (member.ws) await t.post('/workspaces/archive', { id: member.ws, force: true });
};

test.before(async () => { t = await createCrewBox('gdlim-'); });
test.after(() => t.cleanup());

test('maxActive and maxSpawnsPerMission, with what to do instead', async () => {
  const crew = await squad({ limits: { maxActive: 2, maxDepth: 1, maxSpawnsPerMission: 2 } });
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'first piece')).who;
  const full = refusal(await t.delegate(lead, 'tester', 'second piece'), 409, 'crew.limit.active');
  assert.deepStrictEqual(full.params, { max: 2 });
  assert.match(full.error, /Wait for a member to report, then delegate again/);
  // A running member can be given more, and whoever reported frees the slot.
  await ok(t.delegate(lead, 'builder', 'more of it'));
  await ok(t.report(builder, 'first done'));
  await ok(t.report(builder, 'more done'));
  const tester = (await t.hand(lead, 'tester', 'second piece')).who;
  await ok(t.report(tester, 'tested'));
  // Two agents were started: no third one, helpers included.
  refusal(await t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'a helper for the docs' }), 409, 'crew.limit.spawns');
  await ok(t.delegate(lead, 'builder', 'and the docs'));
  assert.strictEqual((await t.mission(mission.id)).spawns, 2);
  await stop(mission.id);
});

test('a paused crew takes no work and types no messages', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  await ok(t.post('/crews/update', { id: crew.id, paused: true }));
  refusal(await t.delegate(lead, 'tester', 'another piece'), 409, 'crew.paused');
  refusal(await t.post('/crews/assign', { crew: crew.id, project: t.project.id, title: 'x' }), 409, 'crew.paused');
  assert.strictEqual((await t.mission(mission.id)).paused, true);
  await ok(t.agent(builder, 'POST', '/agent/msg/send', { to: 'lead', body: 'held while paused' }));
  await new Promise((r) => setTimeout(r, 1500));
  const held = (await t.get('/messages?limit=500')).find((m) => m.body === 'held while paused');
  assert.strictEqual(held.deliveredAt, null);
  await ok(t.post('/crews/update', { id: crew.id, paused: false }));
  await ok(t.delegate(lead, 'builder', 'kick the queue'));
  await waitFor(async () => (await t.get('/messages?limit=500')).find((m) => m.id === held.id).deliveredAt, { what: 'delivery after unpause' });
  await stop(mission.id);
});

test('a delegation that waits for another starts when that one is done', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  const first = await t.hand(lead, 'builder', 'build it');
  const second = await ok(t.delegate(lead, 'tester', 'test what was built', { depends: [first.task.id] }));
  assert.deepStrictEqual([second.state, second.ws, second.waitsFor], ['queued', null, [first.task.id]]);
  assert.strictEqual((await t.row(mission.id, 'tester')).state, 'not-started');
  t.commit(first.who, 'built.txt');
  await ok(t.report(first.who, 'built'));
  await waitFor(async () => (await stateOf(mission.id, second.task.id)) === 'open', { what: 'queued delegation to start' });
  const tester = await t.who((await t.row(mission.id, 'tester')).ws);
  const brief = await t.prompt(tester);
  assert.ok(brief.includes(`git merge ${first.who.branch}`) && brief.includes(first.task.id), brief);
  await stop(mission.id);
});

test('rate limit: ten delegations in ten minutes', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  await t.hand(lead, 'builder', 'piece 0');
  for (let i = 1; i < 10; i++) await ok(t.delegate(lead, 'builder', `piece ${i}`));
  const out = refusal(await t.delegate(lead, 'builder', 'piece 10'), 429, 'crew.rate');
  assert.ok(out.params.retryAfter > 0 && out.params.retryAfter <= 600);
  await stop(mission.id);
});

test('approveSpawns: the user approves or denies each delegation', async () => {
  const crew = await squad({ approveSpawns: true });
  const { mission, lead } = await t.assign(crew);
  const one = await ok(t.delegate(lead, 'builder', 'build the thing'));
  const two = await ok(t.delegate(lead, 'tester', 'test the thing'));
  assert.deepStrictEqual([one.state, one.ws, two.state], ['pending', null, 'pending']);
  const requests = await t.get(`/crews/requests?mission=${mission.id}`);
  assert.deepStrictEqual(requests.map((r) => [r.name, r.state, r.brief]),
    [['builder', 'pending', 'build the thing'], ['tester', 'pending', 'test the thing']]);
  const notice = (await t.get('/notices')).find((n) => n.code === 'crew.approve' && n.params.request === requests[0].id);
  assert.deepStrictEqual([notice.params.mission, notice.params.from, notice.params.to], [mission.id, 'lead', 'builder']);

  await ok(t.post('/crews/requests/approve', { mission: mission.id, id: requests[0].id }));
  await waitFor(async () => (await stateOf(mission.id, one.task.id)) === 'open', { what: 'approved delegation' });
  await t.message(lead, 'crew.approved');
  await ok(t.post('/crews/requests/deny', { mission: mission.id, id: requests[1].id, note: 'not yet' }));
  const denied = await t.message(lead, 'crew.denied');
  assert.ok(denied.body.includes('not yet'), denied.body);
  const view = await t.mission(mission.id);
  assert.deepStrictEqual([view.spawns, view.delegations.map((d) => d.state), view.requests], [1, ['open', 'rejected'], []]);
  assert.ok(!view.tasks.some((x) => x.id === two.task.id));
  assert.deepStrictEqual((await t.activity(mission.id, 'approval')).map((e) => e.state), ['requested', 'requested', 'granted', 'denied']);
  refusal(await t.post('/crews/requests/approve', { mission: mission.id, id: requests[1].id }), 409, 'crew.notPending');
  refusal(await t.post('/crews/requests/deny', { mission: 'nope', id: 'x' }), 404, 'mission.notFound');
  await stop(mission.id);
});

test('a human gate holds the finished mission for review', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew, { gate: 'human' });
  assert.ok((await t.prompt(lead)).includes('The user reviews your final report'));
  const done = await ok(t.report(lead, 'ready for you'));
  assert.deepStrictEqual([done.task.status, done.missionDone], ['review', false]);
  assert.strictEqual((await t.mission(mission.id)).status, 'review');
  await ok(t.post('/tasks/approve', { id: mission.rootTask }));
  assert.strictEqual((await t.mission(mission.id)).status, 'done');
  await stop(mission.id);
});

test('an existing task can be the mission, and assigning is refused with reasons', async () => {
  const crew = await squad();
  const other = await t.addProject('elsewhere');
  const limited = await t.crew([t.member('solo', { lead: true })], { name: 'Limited', projects: [other.id] });
  const add = async (fields) => ok(t.post('/tasks/create', Object.assign({ project: t.project.id, title: 'from the board' }, fields)));
  const base = { crew: crew.id, project: t.project.id };
  const dep = await add();
  refusal(await t.post('/crews/assign', Object.assign({}, base, { task: (await add({ dependsOn: [dep.id] })).id })), 409, 'crew.dependencies');
  refusal(await t.post('/crews/assign', Object.assign({}, base, { task: 'nope' })), 404, 'task.notFound');
  refusal(await t.post('/crews/assign', base), 400, 'field.required');
  refusal(await t.post('/crews/assign', Object.assign({ title: 'x', gate: 'maybe' }, base)), 400, 'mission.gate');
  refusal(await t.post('/crews/assign', { crew: crew.id, project: 'nope', title: 'x' }), 404, 'project.unknown');
  refusal(await t.post('/crews/assign', { crew: 'nope', project: t.project.id, title: 'x' }), 404, 'crew.notFound');
  refusal(await t.post('/crews/assign', { crew: limited.id, project: t.project.id, title: 'x' }), 409, 'crew.notInProject');

  const task = await add({ body: 'the body of the task' });
  const { mission, lead } = await t.assign(crew, { task: task.id, title: undefined, body: undefined });
  assert.deepStrictEqual([mission.rootTask, mission.title, mission.body], [task.id, 'from the board', 'the body of the task']);
  refusal(await t.post('/crews/assign', Object.assign({}, base, { task: task.id })), 409, 'crew.inMission');
  assert.deepStrictEqual(refusal(await t.post('/crews/delete', { id: crew.id }), 409, 'crew.busy').missions, [mission.id]);
  await ok(t.report(lead, 'done'));
  refusal(await t.post('/crews/assign', Object.assign({}, base, { task: task.id })), 409, 'crew.taskStatus');
  assert.strictEqual((await t.get(`/crews/missions?crew=${crew.id}`)).length, 1);
  assert.strictEqual((await t.get(`/crews/missions?project=${other.id}`)).length, 0);
  await stop(mission.id);
});

test('stop holds the agents and asks for summaries; resume continues', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a long piece')).who;
  const stopped = await ok(t.post('/crews/missions/stop', { id: mission.id }));
  assert.strictEqual(stopped.status, 'stopped');
  refusal(await t.post('/crews/missions/stop', { id: mission.id }), 409, 'mission.notRunning');
  for (const who of [lead, builder]) await t.message(who, 'crew.stop');
  refusal(await t.delegate(lead, 'tester', 'too late'), 409, 'mission.stopped');
  refusal(await t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'too late' }), 409, 'mission.stopped');
  refusal(await t.agent(lead, 'POST', '/agent/crew/say', { body: 'x' }), 409, 'mission.stopped');
  const summary = await ok(t.report(builder, 'half done: see hello.js'));
  assert.deepStrictEqual(summary, { recorded: true, stopped: true });
  assert.strictEqual((await t.row(mission.id, 'builder')).summary, 'half done: see hello.js');
  await ok(t.agent(builder, 'POST', '/agent/msg/send', { to: 'lead', body: 'held while stopped' }));
  await new Promise((r) => setTimeout(r, 1500));
  assert.strictEqual((await t.get('/messages?limit=500')).find((m) => m.body === 'held while stopped').deliveredAt, null);
  // Stopping archives nothing.
  assert.strictEqual((await t.ws(builder.id)).status, 'ready');

  const resumed = await ok(t.post('/crews/missions/resume', { id: mission.id }));
  assert.strictEqual(resumed.status, 'running');
  await t.message(builder, 'crew.resume');
  refusal(await t.post('/crews/missions/resume', { id: mission.id }), 409, 'mission.notStopped');
  refusal(await t.post('/crews/missions/remove', { id: mission.id }), 409, 'mission.running');
  assert.deepStrictEqual((await t.activity(mission.id)).filter((e) => e.type === 'stopped' || e.type === 'resumed').map((e) => e.type),
    ['stopped', 'resumed']);
  await stop(mission.id);
});

test('a lead whose program ended is noticed, and resume starts it again', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  await t.prompt(lead);
  await t.quit(lead);
  await waitFor(async () => (await t.mission(mission.id)).leadGone, { what: 'lead gone', timeout: 30000 });
  assert.strictEqual((await t.row(mission.id, 'lead')).state, 'ended');
  assert.ok((await t.get('/notices')).some((n) => n.code === 'mission.leadGone' && n.params.mission === mission.id));
  const resumed = await ok(t.post('/crews/missions/resume', { id: mission.id }));
  assert.strictEqual(resumed.leadGone, false);
  const again = await t.who(lead.id);
  assert.notStrictEqual(again.session, lead.session);
  assert.ok((await t.prompt(again)).includes(mission.id));
  assert.deepStrictEqual((await t.activity(mission.id, 'started')).map((e) => e.restarted), [false, true]);
  await stop(mission.id);
});

test('a member that will not finish: task blocked, delegator told; a lost lead fails the mission', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  const builder = await t.hand(lead, 'builder', 'a piece');
  const tester = await t.hand(lead, 'tester', 'another piece');
  await t.prompt(builder.who);
  await t.quit(builder.who);
  await waitFor(async () => (await stateOf(mission.id, builder.task.id)) === 'failed', { what: 'exited member', timeout: 30000 });
  const task = await t.get(`/tasks/get?id=${builder.task.id}`);
  assert.deepStrictEqual([task.status, task.assignee], ['blocked', null]);
  const told = await t.message(lead, 'crew.memberLost');
  assert.strictEqual(told.params.reason, 'exited');

  // What waited for an archived workspace is set aside, and queued again on restore.
  const note = await ok(t.post('/messages/send', { to: tester.ws, body: 'are you there' }));
  await ok(t.post('/workspaces/archive', { id: tester.ws, force: true }));
  await waitFor(async () => (await stateOf(mission.id, tester.task.id)) === 'failed', { what: 'archived member' });
  const find = async () => (await t.get('/messages?limit=500')).find((m) => m.id === note.id);
  const after = await find();
  if (!after.deliveredAt) {
    assert.deepStrictEqual([after.reason, after.recipients[0].reason], ['workspace.archived', 'workspace.archived']);
    assert.ok(after.undeliverableAt > 0);
  }

  await ok(t.post('/workspaces/archive', { id: lead.id, force: true }));
  await waitFor(async () => (await t.mission(mission.id)).status === 'failed', { what: 'failed mission' });
  assert.strictEqual((await t.mission(mission.id)).reason, 'lead.archived');
  assert.ok((await t.get('/notices')).some((n) => n.code === 'mission.failed' && n.params.mission === mission.id));
  refusal(await t.post('/crews/missions/resume', { id: mission.id }), 409, 'mission.noLead');
});

test('a queued message is undeliverable while its workspace is archived', async () => {
  const who = await t.make('parked');
  await ok(t.agent(who, 'POST', '/agent/msg/send', { to: 'human', body: 'x' }));
  await t.quit(who); // no agent: what is sent now stays queued
  await new Promise((r) => setTimeout(r, 1000));
  const note = await ok(t.post('/messages/send', { to: who.id, body: 'wait for me' }));
  const find = async () => (await t.get('/messages?limit=500')).find((m) => m.id === note.id);
  await ok(t.post('/workspaces/archive', { id: who.id, force: true }));
  await waitFor(async () => (await find()).undeliverableAt, { what: 'undeliverable' });
  assert.deepStrictEqual([(await find()).reason, (await find()).deliveredAt], ['workspace.archived', null]);
  await ok(t.post('/workspaces/restore', { id: who.id }));
  await waitFor(async () => (await find()).undeliverableAt === null, { what: 'queued again' });
  assert.strictEqual((await find()).reason, null);
});

test('--force cancels what is still open', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  const builder = await t.hand(lead, 'builder', 'a piece nobody will need');
  await ok(t.agent(builder.who, 'POST', '/agent/tasks/block', { id: builder.task.id, reason: 'no specification' }));
  const note = await t.message(lead, 'crew.blocked');
  assert.ok(note.body.includes('no specification'), note.body);
  assert.ok((await t.get('/notices')).some((n) => n.code === 'task.blocked' && n.params.task === builder.task.id));
  refusal(await t.report(lead, 'done anyway'), 409, 'crew.openDelegations');
  const done = await ok(t.report(lead, 'done anyway', { force: true }));
  assert.strictEqual(done.missionDone, true);
  assert.strictEqual(await stateOf(mission.id, builder.task.id), 'cancelled');
  await t.message(builder.who, 'crew.cancelled');
  await stop(mission.id);
});

test('the project\'s required checks gate a report, and runs appear in the activity', async () => {
  const check = await ok(t.post('/checks/save', { project: t.project.id, name: 'tests', command: 'test -f passes', when: 'manual', required: true }));
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  const refused = refusal(await t.report(lead, 'done'), 409, 'check.blocking');
  assert.ok(refused.error.includes('tests'), refused.error);
  await ok(t.agent(lead, 'POST', '/agent/checks/run', { name: 'tests' }));
  await waitFor(async () => (await t.activity(mission.id, 'check')).length, { what: 'check entry', timeout: 30000 });
  const [run] = await t.activity(mission.id, 'check');
  assert.deepStrictEqual([run.member.name, run.name, run.state], ['lead', 'tests', 'failed']);
  t.commit(lead, 'passes');
  await ok(t.agent(lead, 'POST', '/agent/checks/run', { name: 'tests' }));
  await waitFor(async () => (await t.activity(mission.id, 'check')).some((e) => e.state === 'passed'), { what: 'passing run', timeout: 30000 });
  const done = await ok(t.report(lead, 'done'));
  assert.strictEqual(done.missionDone, true);
  await ok(t.post('/checks/delete', { project: t.project.id, id: check.id }));
  await stop(mission.id);
});

test('a mission continues after a server restart', async () => {
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  const builder = await t.hand(lead, 'builder', 'survive this');
  const queued = await ok(t.delegate(lead, 'tester', 'after the build', { depends: [builder.task.id] }));
  const before = await t.mission(mission.id);
  await t.restart();
  const after = await t.mission(mission.id);
  assert.deepStrictEqual([after.status, after.spawns, after.delegations], [before.status, before.spawns, before.delegations]);
  assert.deepStrictEqual(after.members.map((m) => [m.name, m.ws]), before.members.map((m) => [m.name, m.ws]));
  refusal(await t.delegate(lead, 'builder', 'survive this'), 409, 'crew.duplicate');
  t.commit(builder.who, 'survived.txt');
  await ok(t.report(builder.who, 'survived'));
  await waitFor(async () => (await stateOf(mission.id, queued.task.id)) === 'open', { what: 'queued work after restart' });
  await t.message(lead, 'crew.report');
  await stop(mission.id);
});

test('the cap for the whole server', async () => {
  for (const m of await t.get('/crews/missions')) await stop(m.id);
  await t.restart({ GHOSTDEV_CREW_MAX: '1' });
  const crew = await squad();
  const { mission, lead } = await t.assign(crew);
  refusal(await t.delegate(lead, 'builder', 'over the server cap'), 409, 'crew.limit.global');
  refusal(await t.post('/crews/assign', { crew: crew.id, project: t.project.id, title: 'another' }), 409, 'crew.limit.global');
  await stop(mission.id);
});
