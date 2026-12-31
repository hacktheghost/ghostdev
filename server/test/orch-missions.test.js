'use strict';
// A mission from assignment to completion, on the real server with fake agents.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createCrewBox, refusal, waitFor } = require('./helpers/orch-crew');

let t, crew, stream, mission, lead, builder, tester, helper;
const ok = (promise) => t.ok(promise);

test.before(async () => {
  t = await createCrewBox('gdmis-');
  stream = t.app().subscribe();
  crew = await t.squad({}, { builder: { role: 'builder' }, tester: { role: 'tester', canSpawn: false } });
});
test.after(async () => {
  stream.close();
  await t.cleanup();
});

test('assigning starts the lead with a briefing and a root task', async () => {
  ({ mission, lead } = await t.assign(crew));
  assert.deepStrictEqual([mission.status, mission.crew, mission.project, mission.gate, mission.spawns], ['planning', crew.id, t.project.id, 'none', 0]);
  const task = await t.get(`/tasks/get?id=${mission.rootTask}`);
  assert.deepStrictEqual([task.status, task.assignee, task.mission, task.title], ['doing', lead.id, mission.id, 'Add a greeting']);

  const brief = await t.prompt(lead);
  assert.ok(brief.startsWith('You are "lead", the lead of a crew of agents in ghostdev.'), brief.slice(0, 120));
  for (const part of ['Your role (Crew lead):', 'Does the lead work.', `Mission ${mission.id}: Add a greeting`, 'Say hello.', '- builder (Builder): Does the builder work.',
    '- tester (Tester): Does the tester work.', 'ghostdev delegate <name or role>', 'ghostdev report', 'git merge <its branch>',
    'at most 6 agents at work', 'delegation depth 2']) assert.ok(brief.includes(part), part);

  const { keepAwake } = t.app().server.app.parts;
  assert.strictEqual(keepAwake.of(lead.id), true, 'an idle member of a mission under way is not put to sleep');
  assert.strictEqual(keepAwake.of('aaaaaaaa'), false);

  await stream.wait('mission', (m) => m.id === mission.id);
  const rows = (await t.mission(mission.id)).members;
  assert.deepStrictEqual(rows.map((m) => [m.name, m.lead, !!m.ws]), [['lead', true, true], ['builder', false, false], ['tester', false, false]]);
  // Never started is not the same as idle.
  assert.deepStrictEqual([rows[1].state, rows[1].stateSource, rows[1].session, rows[1].lastActivityAt], ['not-started', 'mission', null, null]);
  const idle = await waitFor(async () => { const r = await t.row(mission.id, 'lead'); return r.state === 'quiet' && r; }, { what: 'idle lead' });
  // An agent without hooks: the state comes from its output, and it says nothing about tools.
  assert.deepStrictEqual([idle.stateSource, idle.agentRunning, idle.session, idle.tool, idle.toolSource, idle.background],
    ['activity', true, lead.session, null, null, null]);
  assert.ok(idle.lastActivityAt > 0);
  assert.strictEqual(idle.lastActivitySource, 'terminal');

  const log = await t.activity(mission.id);
  assert.deepStrictEqual(log.filter((e) => e.type === 'assigned').map((e) => [e.by, e.to.name]), [['human', 'lead']]);
  assert.deepStrictEqual(log.filter((e) => e.type === 'started').map((e) => [e.member.name, e.ws, e.depth]), [['lead', lead.id, 0]]);
  assert.ok(log.every((e, i) => e.mission === mission.id && e.at > 0 && (!i || e.seq > log[i - 1].seq)));
  const view = await ok(t.agent(lead, 'GET', '/agent/crew'));
  assert.deepStrictEqual([view.you.name, view.you.lead, view.you.depth, view.you.canDelegate, view.you.canSpawn], ['lead', true, 0, true, true]);
  assert.deepStrictEqual([view.limits.active, view.limits.maxActive, view.limits.spawns], [1, 6, 0]);
  assert.strictEqual((await ok(t.agent(lead, 'GET', '/agent/status'))).mission.id, mission.id);
});

test('delegating starts the member from the lead\'s branch with the brief', async () => {
  t.commit(lead, 'plan.md', 'the plan\n');
  fs.writeFileSync(P.join(lead.path, 'notes.txt'), 'not committed');
  const given = await t.hand(lead, 'builder', 'Write hello.js that prints hello.', { title: 'Write the greeting' });
  builder = given.who;
  assert.strictEqual(given.uncommitted, 1);
  assert.deepStrictEqual([given.to.name, given.task.title], ['builder', 'Write the greeting']);
  assert.ok(fs.existsSync(P.join(builder.path, 'plan.md')), 'the lead\'s commit is there');
  assert.ok(!fs.existsSync(P.join(builder.path, 'notes.txt')), 'the uncommitted file is not');
  const ws = await t.ws(builder.id);
  assert.deepStrictEqual([ws.base, ws.parentId], [lead.branch, lead.id]);
  const task = await t.get(`/tasks/get?id=${given.task.id}`);
  assert.deepStrictEqual([task.status, task.assignee, task.mission, task.createdBy], ['doing', builder.id, mission.id, lead.id]);

  const brief = await t.prompt(builder);
  for (const part of ['You are "builder", the Builder of a crew', `started from ${lead.branch}`, 'Does the builder work.',
    'Your role is expected to deliver', `Your task ${given.task.id}, from "lead"`, 'Write hello.js that prints hello.',
    'not by your user', 'ghostdev report', 'ghostdev spawn']) assert.ok(brief.includes(part), part);
  assert.strictEqual((await t.mission(mission.id)).status, 'running');
  const sent = (await t.activity(mission.id, 'delegated'))[0];
  assert.deepStrictEqual([sent.from.name, sent.to.name, sent.task, sent.depth], ['lead', 'builder', given.task.id, 1]);
  assert.strictEqual(sent.brief, 'Write hello.js that prints hello.');
});

test('a workspace says which mission made it; the user can keep it, and no request can claim that', async () => {
  const from = { mission: mission.id, title: 'Add a greeting', crew: crew.id, crewName: crew.name, company: null };
  assert.deepStrictEqual((await t.ws(lead.id)).origin, { ...from, name: 'lead', role: 'lead' });
  assert.deepStrictEqual((await t.ws(builder.id)).origin, { ...from, name: 'builder', role: 'member' });
  const own = await ok(t.post('/workspaces/create', { projectId: t.project.id, kind: 'main', agent: 'shell', name: 'mine', origin: from, parentId: lead.id }));
  await ok(t.post('/workspaces/update', { id: own.id, origin: from, adopted: true }));
  const mine = await t.ws(own.id);
  assert.deepStrictEqual([mine.origin, mine.adopted], [undefined, undefined], 'what the user makes is the user\'s');
  assert.strictEqual((await ok(t.post('/workspaces/update', { id: builder.id, adopted: true }))).adopted, true);
  const back = await ok(t.post('/workspaces/update', { id: builder.id, adopted: false }));
  assert.deepStrictEqual([back.adopted, back.origin.name], [undefined, 'builder']);
  await ok(t.post('/workspaces/delete', { id: own.id }));
});

test('a role finds a member; a running member gets new work as a message', async () => {
  tester = (await t.hand(lead, 'Tester', 'Test the greeting once it exists.')).who;
  const before = (await t.get('/workspaces')).length;
  const more = await ok(t.delegate(lead, 'builder', 'Also add a README line about hello.js.'));
  assert.deepStrictEqual([more.state, more.ws], ['open', builder.id]);
  assert.strictEqual((await t.get('/workspaces')).length, before, 'no second workspace');
  const task = await t.get(`/tasks/get?id=${more.task.id}`);
  assert.deepStrictEqual([task.assignee, task.status], [builder.id, 'todo']);
  const note = await t.message(builder, 'crew.task');
  assert.deepStrictEqual([note.mission, note.params.task, note.params.mission], [mission.id, more.task.id, mission.id]);
  // Queued, delivered and read are separate facts.
  await waitFor(async () => (await t.activity(mission.id, 'message')).some((e) => e.id === note.id && e.state === 'delivered'), { what: 'delivered' });
  const states = (await t.activity(mission.id, 'message')).filter((e) => e.id === note.id).map((e) => e.state);
  assert.deepStrictEqual(states, ['queued', 'delivered']);
  await ok(t.agent(builder, 'GET', '/agent/inbox'));
  assert.deepStrictEqual((await t.activity(mission.id, 'message')).filter((e) => e.id === note.id).map((e) => e.state), ['queued', 'delivered', 'read']);
  const row = await t.row(mission.id, 'builder');
  assert.strictEqual(row.tasks.length, 2);
});

test('spawning a helper, and what the server refuses', async () => {
  const spawned = await ok(t.agent(builder, 'POST', '/agent/crew/spawn', { brief: 'Check the node version supports it.' }));
  assert.deepStrictEqual([spawned.state, spawned.to.name, spawned.to.role, spawned.to.member], ['open', 'builder-helper1', 'helper', null]);
  helper = await t.who(spawned.ws);
  assert.strictEqual((await t.ws(helper.id)).parentId, builder.id);
  assert.strictEqual((await t.ws(helper.id)).origin.role, 'helper');
  const brief = await t.prompt(helper);
  assert.ok(brief.startsWith('You are "builder-helper1", a helper that "builder" started'), brief.slice(0, 100));
  assert.ok(!brief.includes('ghostdev spawn'));
  const event = (await t.activity(mission.id, 'spawned'))[0];
  assert.deepStrictEqual([event.from.name, event.child.name, event.depth], ['builder', 'builder-helper1', 2]);

  refusal(await t.agent(tester, 'POST', '/agent/crew/spawn', { brief: 'x' }), 409, 'crew.cannotSpawn');
  refusal(await t.agent(builder, 'POST', '/agent/crew/spawn', { brief: 'z', agent: 'nope' }), 400, 'crew.agent');
  const roster = await t.get(`/crews/roster?id=${crew.id}`);
  assert.deepStrictEqual(roster.members.map((m) => [m.name, m.instances.length, m.instances[0].mission]),
    [['lead', 1, mission.id], ['builder', 1, mission.id], ['tester', 1, mission.id]]);
  assert.deepStrictEqual(roster.helpers.map((h) => [h.name, h.ws]), [['builder-helper1', helper.id]]);
  refusal(await t.agent(helper, 'POST', '/agent/crew/spawn', { brief: 'x' }), 409, 'crew.cannotSpawn');
  refusal(await t.delegate(helper, 'tester', 'x'), 409, 'crew.limit.depth');
  refusal(await t.delegate(builder, 'lead', 'do it for me'), 409, 'crew.loop');
  refusal(await t.delegate(builder, 'builder', 'do it for me'), 409, 'crew.self');
  refusal(await t.delegate(lead, 'nobody', 'x'), 404, 'crew.noMember');
  refusal(await t.delegate(lead, 'builder', 'Write  HELLO.js that prints hello.'), 409, 'crew.duplicate');
  refusal(await t.delegate(lead, 'builder', ''), 400, 'field.required');
  refusal(await t.delegate(lead, 'builder', 'y', { depends: ['nope'] }), 400, 'task.unknownDependency');
  const logged = (await t.activity(mission.id, 'refused')).map((e) => [e.member.name, e.action, e.reason]);
  assert.ok(logged.some((e) => e.join() === 'builder,delegate,crew.loop'), JSON.stringify(logged));
  assert.ok(logged.some((e) => e.join() === 'tester,spawn,crew.cannotSpawn'));
});

test('a member cannot touch the mission beyond its own part', async () => {
  const tasks = (await t.mission(mission.id)).tasks;
  const mine = tasks.find((x) => x.assignee === tester.id);
  for (const action of ['claim', 'release']) refusal(await t.agent(builder, 'POST', `/agent/tasks/${action}`, { id: mine.id }), 409, 'task.mission');
  refusal(await t.agent(builder, 'POST', '/agent/tasks/done', { id: mine.id }), 403, 'task.otherWorkspace');
  refusal(await t.report(builder, 'done', { task: mine.id }), 404, 'crew.noTask');
  const outsider = await t.make('outsider');
  refusal(await t.agent(outsider, 'POST', '/agent/tasks/claim', { id: mission.rootTask }), 409, 'task.mission');
  refusal(await t.agent(outsider, 'POST', '/agent/crew/say', { body: 'hi' }), 409, 'crew.noMission');
  assert.ok(!(await ok(t.agent(outsider, 'GET', '/agent/status'))).ready.length);
  for (const path of ['/crews/assign', '/crews/missions/stop']) assert.strictEqual((await t.agent(builder, 'POST', path, { id: mission.id })).status, 403);
});

test('crew say reaches everyone else; member names address direct messages', async () => {
  const said = await ok(t.agent(tester, 'POST', '/agent/crew/say', { body: 'the test folder is test/' }));
  assert.deepStrictEqual([said.to, said.mission, said.recipients.length], ['crew', mission.id, 3]);
  assert.ok(!said.recipients.some((r) => r.id === tester.id));
  const direct = await ok(t.agent(builder, 'POST', '/agent/msg/send', { to: 'tester', body: 'which node version?' }));
  assert.deepStrictEqual([direct.to, direct.mission], [tester.id, mission.id]);
});

test('reports go to whoever delegated, with the branch and what changed', async () => {
  fs.writeFileSync(P.join(helper.path, 'version.md'), 'node 20\n');
  const dirty = refusal(await t.report(helper, 'node 20 is fine'), 409, 'crew.uncommitted');
  assert.strictEqual(dirty.uncommitted, 1);
  t.commit(helper, 'version.md', 'node 20\n');
  const done = await ok(t.report(helper, 'node 20 is fine'));
  assert.deepStrictEqual([done.task.status, done.to, done.missionDone, done.remaining], ['done', 'builder', false, []]);
  const note = await t.message(builder, 'crew.report');
  assert.deepStrictEqual([note.from, note.params.name, note.params.files, note.params.insertions, note.params.branch],
    [helper.id, 'builder-helper1', 1, 1, helper.branch]);
  assert.ok(note.body.includes(`git merge ${helper.branch}`), note.body);
  const reported = (await t.activity(mission.id, 'reported'))[0];
  assert.deepStrictEqual([reported.member.name, reported.to.name, reported.branch, reported.stat.files, reported.result],
    ['builder-helper1', 'builder', helper.branch, 1, 'node 20 is fine']);
  t.box.git(builder.path, 'merge', '-q', helper.branch);

  // The lead cannot finish while others are at work.
  const open = refusal(await t.report(lead, 'all done'), 409, 'crew.openDelegations');
  assert.strictEqual(open.open.length, 3);
  refusal(await t.agent(lead, 'POST', '/agent/tasks/done', { id: mission.rootTask }), 409, 'crew.openDelegations');

  t.commit(builder, 'hello.js', "console.log('hello');\n");
  const first = await ok(t.report(builder, 'hello.js written'));
  assert.strictEqual(first.remaining.length, 1);
  const second = await ok(t.report(builder, 'README updated'));
  assert.deepStrictEqual(second.remaining, []);
  await ok(t.report(tester, 'node hello.js prints hello', { uncommitted: true }));
  await waitFor(async () => (await t.activity(mission.id, 'reported')).length === 4, { what: 'reports' });
  t.box.git(lead.path, 'merge', '-q', builder.branch);
  assert.ok(fs.existsSync(P.join(lead.path, 'hello.js')) && fs.existsSync(P.join(lead.path, 'version.md')));
});

test('the lead\'s report finishes the mission', async () => {
  const done = await ok(t.report(lead, 'hello.js added and run'));
  assert.deepStrictEqual([done.missionDone, done.to], [true, 'the user']);
  const view = await t.mission(mission.id);
  assert.deepStrictEqual([view.status, view.summary, view.limits.active], ['done', 'hello.js added and run', 0]);
  assert.ok(view.tasks.every((x) => x.status === 'done'));
  const notice = (await t.get('/notices')).find((n) => n.code === 'mission.done');
  assert.strictEqual(notice.params.mission, mission.id);
  const statuses = (await t.activity(mission.id, 'status')).map((e) => [e.from, e.to]);
  assert.deepStrictEqual(statuses, [['planning', 'running'], ['running', 'done']]);
  refusal(await t.delegate(lead, 'builder', 'one more thing'), 409, 'mission.closed');
  refusal(await t.post('/crews/missions/stop', { id: mission.id }), 409, 'mission.notRunning');
  refusal(await t.post('/crews/missions/resume', { id: mission.id }), 409, 'mission.done');

  const since = (await t.get(`/crews/missions/activity?id=${mission.id}&limit=2`));
  assert.strictEqual(since.entries.length, 2);
  assert.strictEqual(since.entries[1].seq, since.last);
  const page = await t.get(`/crews/missions/activity?id=${mission.id}&since=2&limit=3`);
  assert.deepStrictEqual([page.entries.map((e) => e.seq), page.more, page.truncated], [[3, 4, 5], true, false]);
  await stream.wait('mission-activity', (e) => e.mission === mission.id && e.type === 'reported');

  // What happened is still there after a restart.
  const kept = await t.activity(mission.id);
  await t.restart();
  stream.close();
  stream = t.app().subscribe();
  await waitFor(() => stream.events.length, { what: 'the event stream' });
  const after = await t.activity(mission.id);
  assert.deepStrictEqual(after.slice(0, kept.length), kept);
  const roster = await t.get(`/crews/roster?id=${crew.id}`);
  assert.ok(roster.members.every((m) => m.instances.length === 0), 'done missions are not current work');

  await ok(t.post('/crews/missions/remove', { id: mission.id }));
  refusal(await t.app().api('GET', `/crews/missions/get?id=${mission.id}`), 404, 'mission.notFound');
  await stream.wait('mission-removed', (e) => e.id === mission.id);
  assert.ok(!fs.existsSync(P.join(t.app().server.config.stateDir, 'crews', `${mission.id}.jsonl`)));
});
