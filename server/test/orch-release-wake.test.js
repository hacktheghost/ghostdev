'use strict';
// Released agents of a crew: how they are woken, and releasing by hand (the lead, the user).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { refusal, waitFor } = require('./helpers/orch-crew');
const { releaseBox, LONG } = require('./helpers/release');

const { t, ok, sessionsOf, released, release, argv, finished } = releaseBox('gdrelw-');

test('delegating again wakes it in the same conversation; one released does not count against the starts', async () => {
  const { crew, mission, lead, builder } = await finished({ after: 0 }, { builder: { agent: 'claude' } });
  await released(mission.id, 'builder');
  await ok(t.post('/crews/update', { id: crew.id, release: LONG }));
  const spawns = (await t.mission(mission.id)).spawns;
  const again = await t.hand(lead, 'builder', 'another piece', { title: 'Second' });
  assert.strictEqual(again.ws, builder.id, 'the same workspace');
  assert.strictEqual((await t.mission(mission.id)).spawns, spawns);
  await waitFor(() => fs.existsSync(P.join(t.box.fakeDir, `${again.who.session}.argv`)), { what: 'its command line' });
  const args = argv(again.who.session);
  assert.match(args[args.indexOf('--resume') + 1], /^[0-9a-f-]{36}$/);
  assert.match(args[args.length - 1], /session had been closed/);
  const [woken] = await t.activity(mission.id, 'woken');
  assert.deepStrictEqual([woken.member.name, woken.by.name, woken.how, woken.task], ['builder', 'lead', 'conversation', again.task.id]);
  const row = await t.row(mission.id, 'builder');
  assert.strictEqual(row.released, null);
  assert.strictEqual(row.agentRunning, true);
  await ok(t.report(again.who, 'second done', { uncommitted: true }));
});

test('without a conversation to continue it is told what it had done', async () => {
  const { mission, lead, builder, task } = await finished({ after: 0 });
  await released(mission.id, 'builder');
  const again = await t.hand(lead, 'builder', 'another piece');
  assert.strictEqual(again.ws, builder.id);
  const prompt = await t.prompt(again.who);
  assert.match(prompt, /What you did here before:/);
  assert.ok(prompt.includes(`${task.id} "`) && prompt.includes('built it'), prompt);
  assert.match(prompt, /another piece/);
  assert.strictEqual((await t.activity(mission.id, 'woken'))[0].how, 'briefing');
});

test('a CLI that no longer has the conversation: a new one with the briefing, and the task is not lost', async () => {
  const { mission, lead, builder, task } = await finished({ after: 0 }, { builder: { agent: 'claude' } });
  await released(mission.id, 'builder');
  const flag = P.join(t.box.fakeDir, 'refuse-resume');
  fs.writeFileSync(flag, '');
  try {
    const again = await ok(t.delegate(lead, 'builder', 'another piece'));
    await waitFor(async () => (await t.activity(mission.id, 'woken')).length === 2, { what: 'the second start' });
    assert.deepStrictEqual((await t.activity(mission.id, 'woken')).map((e) => e.how), ['conversation', 'briefing']);
    const who = await t.who(builder.id);
    assert.ok((await t.prompt(who)).includes(task.id));
    assert.strictEqual((await t.mission(mission.id)).delegations.find((d) => d.task === again.task.id).state, 'open');
    assert.deepStrictEqual(await t.activity(mission.id, 'lost'), []);
    assert.strictEqual((await sessionsOf(builder.id)).length, 1, 'the refused session is gone');
  } finally { fs.rmSync(flag); }
});

test('waking takes a slot of the crew', async () => {
  const crew = await t.squad({ limits: { maxActive: 2, maxDepth: 2 }, release: { after: 0 } });
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  refusal(await t.delegate(lead, 'tester', 'too many'), 409, 'crew.limit.active');
  await ok(t.report(builder, 'done', { uncommitted: true }));
  await released(mission.id, 'builder');
  await t.hand(lead, 'tester', 'now there is room');
  refusal(await t.delegate(lead, 'builder', 'more'), 409, 'crew.limit.active');
  refusal(await t.post('/crews/members/wake', { id: mission.id, ws: builder.id }), 409, 'crew.limit.active');
  assert.ok((await t.row(mission.id, 'builder')).released);
});

test('the lead releases by name, the finished ones, or all; nobody else may; work is cancelled only by force', async () => {
  const crew = await t.squad({ release: LONG });
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  const given = await t.hand(lead, 'tester', 'test it');
  refusal(await release(builder, { to: 'tester' }), 409, 'crew.notLead');
  refusal(await release(lead, { to: 'nobody' }), 404, 'crew.notStarted');
  refusal(await release(lead, { to: 'lead' }), 409, 'crew.self');
  refusal(await release(lead, { which: 'some' }), 400, 'crew.releaseWhich');
  refusal(await release(lead, {}), 400, 'field.required');
  assert.strictEqual(refusal(await release(lead, { to: 'builder' }), 409, 'crew.stillNeeded').params.reason, 'work');

  await ok(t.report(builder, 'done', { uncommitted: true }));
  await t.settled(mission.id, 'builder');
  const some = await ok(release(lead, { which: 'finished' }));
  assert.deepStrictEqual(some.released.map((r) => r.name), ['builder']);
  assert.deepStrictEqual(some.kept.map((r) => [r.name, r.reason]), [['tester', 'work']]);
  assert.strictEqual((await t.activity(mission.id, 'released'))[0].by.name, 'lead');
  assert.ok(!(await t.get('/messages?limit=500')).some((m) => m.code === 'crew.released' && m.recipients.some((r) => r.id === lead.id)), 'it did it itself');

  assert.deepStrictEqual((await ok(release(lead, { which: 'all' }))).kept.map((r) => r.reason), ['work']);
  const all = await ok(release(lead, { which: 'all', force: true }));
  assert.deepStrictEqual(all.released.map((r) => r.name), ['tester']);
  assert.strictEqual((await t.mission(mission.id)).delegations.find((d) => d.task.id === given.task.id || d.task === given.task.id).state, 'cancelled');
  assert.strictEqual((await t.mission(mission.id)).status, 'running');
  assert.strictEqual(refusal(await release(lead, { to: 'tester' }), 409, 'crew.stillNeeded').params.reason, 'released');

  // Nobody reads a direct message to a closed session.
  refusal(await t.agent(lead, 'POST', '/agent/msg/send', { to: builder.id, body: 'hello?' }), 409, 'message.released');
  // Everyone else is still reached.
  refusal(await t.agent(lead, 'POST', '/agent/crew/say', { body: 'anyone?' }), 409, 'crew.noRecipients');
});

test('the user releases and wakes; a message of the user wakes too', async () => {
  const { mission, lead, builder } = await finished(LONG, { builder: { agent: 'claude' } });
  await t.settled(mission.id, 'builder');
  const out = await waitFor(async () => { const r = await t.post('/crews/members/release', { id: mission.id, ws: builder.id }); return r.status === 200 && r.json; }, { what: 'the release' });
  assert.deepStrictEqual(out.released.map((r) => r.name), ['builder']);
  assert.strictEqual((await sessionsOf(builder.id)).length, 0);
  assert.match((await t.message(lead, 'crew.released')).body, /released by the user/);
  assert.strictEqual(refusal(await t.post('/crews/members/release', { id: mission.id, ws: lead.id }), 409, 'crew.stillNeeded').params.reason, 'lead');

  await ok(t.post('/crews/members/wake', { id: mission.id, ws: builder.id }));
  let ws = await t.ws(builder.id);
  assert.strictEqual(ws.sessions.length, 1);
  await waitFor(() => fs.existsSync(P.join(t.box.fakeDir, `${ws.sessions[0]}.argv`)), { what: 'its command line' });
  assert.ok(argv(ws.sessions[0]).includes('--resume'));
  refusal(await t.post('/crews/members/wake', { id: mission.id, ws: builder.id }), 409, 'crew.awake');

  await waitFor(async () => (await t.row(mission.id, 'builder')).idleSince, { what: 'idle again' });
  await ok(t.post('/crews/members/release', { id: mission.id, ws: builder.id, force: true }));
  await ok(t.post('/messages/send', { to: builder.id, body: 'one more thing' }));
  ws = await waitFor(async () => { const w = await t.ws(builder.id); return w.sessions.length && w; }, { what: 'woken by the message' });
  await waitFor(async () => (await t.get('/messages?limit=500')).find((m) => m.body === 'one more thing').recipients[0].deliveredAt, { what: 'the message typed in' });
});
