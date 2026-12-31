'use strict';
// Agents of a crew that are no longer in use: when they are released, what holds them back, what
// stays, and how they are woken. A "minute" of the crew settings lasts 100 ms here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createCrewBox, refusal, waitFor } = require('./helpers/orch-crew');
const { fakeClis } = require('./helpers/fake-clis');
const { createUnused } = require('../modules/orchestration/unused');
const { createAuto } = require('../modules/checks/auto');

const GRACE = 1000;             // the default ten minutes
const LONG = { after: 600 };    // a minute of real time: nothing is released by itself meanwhile
const clis = fakeClis({ conversations: true });
const ENV = Object.assign({ GHOSTDEV_CREW_MINUTE_MS: '100', GHOSTDEV_CREW_MAX: '100' }, clis.env);
let t;
const ok = (promise) => t.ok(promise);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test.before(async () => { t = await createCrewBox('gdrel-', ENV); });
test.after(async () => { await t.cleanup(); clis.remove(); });

const sessionsOf = async (id) => (await t.ws(id)).sessions;
const released = async (id, name, timeout = 15000) => {
  let r = null;
  try {
    return await waitFor(async () => { r = await t.row(id, name); return r.released && r.state === 'released' && r; }, { what: `${name} released`, timeout });
  } catch (e) { throw new Error(`${e.message}: ${JSON.stringify([r.state, r.releaseHold, r.releaseAt, r.idleSince, r.queued, Date.now()])}`); }
};
const stays = async (id, name, ms = GRACE * 2) => {
  await sleep(ms);
  const r = await t.row(id, name);
  assert.strictEqual(r.released, null, JSON.stringify(r.released));
  return r;
};
const holds = async (id, name, hold) => {
  let r = null;
  try {
    return await waitFor(async () => { r = await t.row(id, name); return r.releaseHold === hold; }, { what: `${name} held by ${hold}` });
  } catch (e) { throw new Error(`${e.message}: ${JSON.stringify([r.state, r.releaseHold, r.releaseAt, r.idleSince, r.released, Date.now()])}`); }
};
const release = (who, body) => t.agent(who, 'POST', '/agent/crew/release', body);
const argv = (session) => JSON.parse(fs.readFileSync(P.join(t.box.fakeDir, `${session}.argv`), 'utf8'));

// The stand-in for Claude Code has had its first turn: there is a conversation to continue.
const said = (session) => waitFor(async () => (await t.get('/sessions')).some((s) => s.name === session && s.state === 'input') &&
  (t.app().server.app.parts.launches.get(session) || {}).turned, { what: 'its first turn' });

// A mission with a lead and a builder that has reported.
async function finished(settings, fields) {
  const crew = await t.squad(settings ? { release: settings } : {}, fields);
  const { mission, lead } = await t.assign(crew);
  const given = await t.hand(lead, 'builder', `piece ${Math.random()}`);
  if (fields) await said(given.who.session);
  await ok(t.report(given.who, 'built it', { uncommitted: true }));
  return { crew, mission, lead, builder: given.who, task: given.task };
}

test('the setting: defaults, also for crews without one; validated; kept by other changes', async () => {
  const crew = await t.squad();
  assert.deepStrictEqual(crew.release, { after: 10, leadAfter: 30, archiveHelpers: true, archiveMembers: false });
  const set = await ok(t.post('/crews/update', { id: crew.id, release: { after: null, archiveMembers: true } }));
  assert.deepStrictEqual(set.release, { after: null, leadAfter: 30, archiveHelpers: true, archiveMembers: true });
  assert.deepStrictEqual((await ok(t.post('/crews/update', { id: crew.id, name: 'Other' }))).release, set.release);
  for (const after of [-1, 1.5, 1441, '10']) refusal(await t.post('/crews/update', { id: crew.id, release: { after } }), 400, 'crew.range');
  refusal(await t.post('/crews/update', { id: crew.id, release: { archiveHelpers: 1 } }), 400, 'crew.boolean');
  refusal(await t.post('/crews/update', { id: crew.id, release: 'never' }), 400, 'crew.release');
});

test('a member that has reported is released after the grace; everything but the session stays', async () => {
  const { crew, mission, lead, builder } = await finished();
  fs.writeFileSync(P.join(builder.path, 'left.txt'), 'not committed\n');
  const at = Date.now();
  const row = await released(mission.id, 'builder');
  assert.ok(row.released.at - at > GRACE * 0.6, 'not before the grace');
  assert.strictEqual(row.released.rule, 'idle');
  assert.strictEqual(row.released.uncommitted, 1);
  assert.strictEqual(row.released.sessions, 1);
  assert.strictEqual(row.agentRunning, false);
  const ws = await t.ws(builder.id);
  assert.deepStrictEqual([ws.status, ws.sessions], ['ready', []]);
  assert.strictEqual(fs.readFileSync(P.join(builder.path, 'left.txt'), 'utf8'), 'not committed\n');
  assert.ok((await t.get('/sessions')).some((s) => s.name === lead.session), 'the lead stays while the mission is open');
  const [entry] = await t.activity(mission.id, 'released');
  assert.strictEqual(entry.member.name, 'builder');
  assert.strictEqual(entry.rule, 'idle');
  const told = await t.message(lead, 'crew.released');
  assert.match(told.body, /"builder" was released.*Uncommitted files stay in the workspace \(builder: 1\)/);
  assert.strictEqual((await t.mission(mission.id)).limits.active, 1, 'only the lead counts');
  assert.strictEqual((await t.mission(mission.id)).status, 'running');
  assert.strictEqual(crew.release.after, 10);
  assert.ok(!(await t.get('/sessions/restore')).pending.some((p) => p.workspaceId === builder.id), 'it is not offered as a lost session');
});

test('writing to it starts the grace again', async () => {
  const { mission, builder } = await finished();
  await sleep(GRACE * 0.6);
  const at = Date.now();
  await ok(t.post('/messages/send', { to: builder.id, body: 'well done' }));
  const row = await released(mission.id, 'builder');
  assert.ok(row.released.at - at >= GRACE * 0.9, `${row.released.at - at} ms after the message`);
});

test('never: nobody is released by itself, not even at the end; at once: right after the report', async () => {
  const never = await finished({ after: null, leadAfter: null });
  await stays(never.mission.id, 'builder', GRACE * 1.5);
  await ok(t.report(never.lead, 'all done'));
  await stays(never.mission.id, 'builder', 700);
  assert.strictEqual((await sessionsOf(never.builder.id)).length, 1);
  await waitFor(async () => (await t.mission(never.mission.id)).members.filter((r) => r.idleSince).length === 2, { what: 'both idle' });
  const all = await ok(t.post('/crews/missions/release', { id: never.mission.id, which: 'all' }));
  assert.deepStrictEqual([all.released.length, all.kept], [2, []]);
  assert.strictEqual((await sessionsOf(never.builder.id)).length, 0);

  const now = await finished({ after: 0 });
  await released(now.mission.id, 'builder');
});

test('not while: open work, a turn, a question of its own, work of a colleague, a draft of the user', async () => {
  const crew = await t.squad({ release: { after: 2 } });
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  await stays(mission.id, 'builder', 800);
  assert.strictEqual((await t.row(mission.id, 'builder')).releaseHold, 'work');

  // It waits for its helper.
  const spawned = await ok(t.agent(builder, 'POST', '/agent/crew/spawn', { brief: 'a helper piece' }));
  const helper = await t.who(spawned.ws);
  await t.box.terminal.type(builder.session, 'busy:4 go on');
  await waitFor(async () => (await t.row(mission.id, 'builder')).state === 'busy', { what: 'busy' });
  await ok(t.report(helper, 'helped', { uncommitted: true }));
  // It asks the user, and reports.
  const asked = await ok(t.agent(builder, 'POST', '/agent/msg/send', { to: 'human', body: 'Red or blue?' }));
  assert.ok(asked);
  await ok(t.report(builder, 'done', { uncommitted: true }));
  await released(mission.id, spawned.to.name);
  await holds(mission.id, 'builder', 'question');
  await stays(mission.id, 'builder', 800);
  await ok(t.post('/messages/send', { to: builder.id, body: 'Red.' }));
  await released(mission.id, 'builder');

  // A question to the lead after its report.
  const tester = (await t.hand(lead, 'tester', 'test it')).who;
  await ok(t.report(tester, 'tested', { uncommitted: true }));
  await ok(t.agent(tester, 'POST', '/agent/msg/send', { to: lead.id, body: 'Shall I also test the other one' }));
  await holds(mission.id, 'tester', 'question');
  await stays(mission.id, 'tester', 600);
  await ok(t.agent(lead, 'POST', '/agent/msg/send', { to: tester.id, body: 'No.' }));
  await released(mission.id, 'tester');
});

test('not while something is typed there and not sent', async () => {
  const { mission, builder } = await finished({ after: 40 }, { builder: { agent: 'claude' } });
  await waitFor(async () => (await t.get('/sessions')).find((s) => s.name === builder.session && s.state === 'input'), { what: 'the prompt' });
  // The stand-in draws its box once, a moment after its turn: what is typed before shows above it.
  await waitFor(async () => /❯\s*\n─/.test((await t.get(`/sessions/peek?s=${builder.session}&lines=30`)).text), { what: 'the box' });
  await ok(t.post('/sessions/send', { s: builder.session, text: 'half a sentence', enter: false }));
  await holds(mission.id, 'builder', 'draft');
  await stays(mission.id, 'builder', 1000);
  assert.strictEqual((await sessionsOf(builder.id)).length, 1);
  assert.strictEqual((await t.row(mission.id, 'builder')).releaseHold, 'draft');
  assert.deepStrictEqual((await ok(t.post('/crews/missions/release', { id: mission.id, which: 'finished' }))).kept.map((k) => k.reason), ['draft']);
});

test('not while its screen cannot be read', async () => {
  const { tmux } = t.app().server.app.parts;
  const read = tmux.captureStyled;
  const { mission, builder } = await finished({ after: 5 }, { builder: { agent: 'claude' } });
  let asked = 0;
  tmux.captureStyled = async (pane) => {
    if (pane !== t.app().server.app.parts.launches.get(builder.session).paneId) return read(pane);
    asked++;
    throw new Error('no answer');
  };
  try {
    await waitFor(() => asked > 1, { what: 'a look at its screen' });
    await stays(mission.id, 'builder', 500);
    assert.strictEqual((await sessionsOf(builder.id)).length, 1);
  } finally { tmux.captureStyled = read; }
  await released(mission.id, 'builder');
});

test('a turn that ended holds nobody back for checks its project does not have', () => {
  let ended;
  const spaces = { with: { id: 'with', projectId: 'p1' }, without: { id: 'without', projectId: 'p2' }, folder: { id: 'folder', projectId: null } };
  const auto = createAuto({
    app: { cfg: { env: {} }, beforeComplete: { add() {} }, hooks: { on(fn) { ended = fn; } }, events: { on() {} }, workspaces: { get: (id) => spaces[id] || null } },
    config: { of: (project) => ({ checks: project === 'p1' ? [{ name: 'tests', when: 'onStop' }] : [{ name: 'tests', when: 'manual' }] }) },
    debounceMs: 60000
  });
  for (const id of Object.keys(spaces)) ended({ session: `gw-${id}-1`, workspaceId: id }, { hook_event_name: 'Stop' });
  assert.deepStrictEqual(Object.keys(spaces).map((id) => auto.waiting(id)), [true, false, false]);
  auto.stop();
  assert.strictEqual(auto.waiting('with'), false);
});

test('not while a check of its work runs', async () => {
  await ok(t.post('/checks/save', { project: t.project.id, name: 'slow', command: 'sleep 3' }));
  try {
    const { mission, builder } = await finished({ after: 2 });
    await ok(t.agent(builder, 'POST', '/agent/checks/run', { name: 'slow' }));
    await holds(mission.id, 'builder', 'check');
    await released(mission.id, 'builder');
    const run = (await t.get(`/checks/status?ws=${builder.id}`)).checks.find((c) => c.name === 'slow').last;
    assert.ok(run && run.status === 'passed', JSON.stringify(run));
  } finally {
    for (const c of (await t.get(`/checks?project=${t.project.id}`)).checks) await ok(t.post('/checks/delete', { project: t.project.id, id: c.id }));
  }
});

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

test('the end of a mission releases everybody, the lead after its own grace, and archives merged helpers', async () => {
  const crew = await t.squad({ release: { after: LONG.after, leadAfter: 20 } });
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  const merged = await t.who((await ok(t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'merged help' }))).ws);
  const open = await t.who((await ok(t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'unmerged help' }))).ws);
  const dirty = await t.who((await ok(t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'dirty help' }))).ws);
  t.commit(builder, 'b.txt');
  t.commit(merged, 'm.txt');
  t.commit(open, 'o.txt');
  t.commit(dirty, 'd.txt');
  fs.writeFileSync(P.join(dirty.path, 'left.txt'), 'x');
  for (const who of [builder, merged, open, dirty]) await ok(t.report(who, 'done', { uncommitted: true }));
  for (const who of [builder, merged, dirty]) t.box.git(lead.path, 'merge', '-q', '--no-edit', who.branch);

  await ok(t.report(lead, 'finished'));
  const view = await waitFor(async () => { const m = await t.mission(mission.id); return m.members.filter((r) => r.released).length >= 4 && m; }, { what: 'everybody released' });
  assert.strictEqual(view.status, 'done');
  assert.ok((await sessionsOf(lead.id)).length === 1, 'the lead has its own grace');
  await waitFor(async () => (await t.ws(merged.id)).status === 'archived', { what: 'the merged helper archived' });
  assert.ok(fs.existsSync(P.join(merged.path, 'm.txt')), 'archiving keeps the folder');
  assert.strictEqual((await t.ws(open.id)).status, 'ready', 'unmerged work stays');
  assert.strictEqual((await t.ws(dirty.id)).status, 'ready', 'uncommitted work stays');
  assert.strictEqual((await t.ws(builder.id)).status, 'ready', 'named members stay by default');
  assert.strictEqual((await t.row(mission.id, 'builder')).merged, true);
  assert.deepStrictEqual((await t.activity(mission.id, 'archived')).map((e) => e.member.ws), [merged.id]);

  await released(mission.id, 'lead', 60000); // four reports are typed in first, one turn each
  assert.strictEqual((await t.mission(mission.id)).sessionsClosed, 5);
  assert.strictEqual((await sessionsOf(lead.id)).length, 0);

  // What the user starts there afterwards is the user's.
  await ok(t.post('/workspaces/terminal', { id: builder.id, agent: 'fake' }));
  await sleep(1500);
  assert.strictEqual((await sessionsOf(builder.id)).length, 1);
});

test('the end of a mission lets a turn end first', async () => {
  const crew = await t.squad({ release: { after: LONG.after } }, { builder: { agent: 'claude' } });
  const { mission, lead } = await t.assign(crew);
  // Two "minutes" are too short for a turn here, so the turn is one that lasts longer than them.
  const builder = (await t.hand(lead, 'builder', 'busy:20 a long turn')).who;
  await waitFor(async () => (await t.row(mission.id, 'builder')).state === 'busy', { what: 'busy' });
  await ok(t.report(builder, 'done', { uncommitted: true }));
  const at = Date.now();
  await ok(t.report(lead, 'finished'));
  const row = await released(mission.id, 'builder');
  assert.ok(row.released.at - at >= 180, `closed after ${row.released.at - at} ms`);
});

test('a stopped mission: who works gets to write its summary; resuming wakes who has open work', async () => {
  const crew = await t.squad({ release: { after: LONG.after } });
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  await ok(t.post('/crews/missions/stop', { id: mission.id }));
  await ok(t.report(builder, 'got half way'));
  await released(mission.id, 'builder');
  assert.strictEqual((await t.row(mission.id, 'builder')).summary, 'got half way');
  await ok(t.post('/crews/missions/resume', { id: mission.id }));
  const row = await t.row(mission.id, 'builder');
  assert.strictEqual(row.released, null);
  assert.strictEqual((await sessionsOf(builder.id)).length, 1);
  assert.strictEqual((await t.mission(mission.id)).delegations[0].state, 'open');
  await ok(t.post('/crews/missions/stop', { id: mission.id }));
});

test('a mission removed from the list leaves no session behind', async () => {
  const { mission, lead, builder } = await finished({ after: LONG.after, leadAfter: 5 });
  await ok(t.post('/crews/missions/stop', { id: mission.id }));
  await ok(t.post('/crews/missions/remove', { id: mission.id }));
  for (const who of [builder, lead]) {
    await waitFor(async () => !(await sessionsOf(who.id)).length, { what: 'the session closed' });
    assert.strictEqual((await t.ws(who.id)).status, 'ready');
  }
});

test('a server restart during the grace and after a release', async () => {
  const during = await finished({ after: 40 });
  const after = await finished({ after: 0 });
  await released(after.mission.id, 'builder');
  await waitFor(async () => (await t.row(during.mission.id, 'builder')).idleSince, { what: 'idle' });
  await t.restart();
  assert.ok((await t.row(after.mission.id, 'builder')).released);
  assert.strictEqual((await t.mission(after.mission.id)).status, 'running');
  await released(during.mission.id, 'builder');
  // It can still be woken.
  await t.hand(after.lead, 'builder', 'after the restart');
});

// The state as a server that knew nothing of releases left it. The first hour lasts 6 s here.
async function older() {
  await t.app().close();
  const file = P.join(t.box.tmp, 'state', 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const kept = (name) => state.data[`mod:orchestration:${name}`];
  delete state.data['mod:orchestration:crewRelease'];
  for (const c of kept('crews')) delete c.release;
  for (const m of kept('missions')) { delete m.over; delete m.tidied; delete m.sessionsClosed; for (const a of m.agents) for (const key of ['released', 'idleSince', 'memory', 'wokenAt', 'awake', 'toldAt', 'merged']) delete a[key]; }
  fs.writeFileSync(file, JSON.stringify(state));
  const at = Date.now();
  await t.restart();
  return at;
}
const HOUR = 6000;
const soonNotices = async () => (await t.get('/notices')).filter((n) => n.code === 'crew.releaseSoon');

test('the first hour on a server that had missions: nobody closes by itself, the user is told once and can keep a crew', async () => {
  assert.strictEqual((await t.get('/crews/release/first')).until, null, 'a new server has no such hour');
  assert.strictEqual((await soonNotices()).length, 0);
  const over = await finished({ after: null, leadAfter: null });
  const open = await finished({ after: null });
  const spared = await finished({ after: null });
  const byHand = await finished({ after: null });
  await ok(t.report(over.lead, 'all done'));
  const before = new Set((await soonNotices()).map((n) => n.id));
  const at = await older();

  const told = await waitFor(async () => (await soonNotices()).find((n) => !before.has(n.id)), { what: 'the notice' });
  const { until } = told.params;
  assert.ok(until - at >= HOUR && until - at < HOUR * 2, `${until - at}`);
  assert.deepStrictEqual([told.level, told.workspaceId], ['attention', null]);
  assert.match(told.body, /Nothing is closed before \d\d:\d\d\..*Keep/);
  const first = await t.get('/crews/release/first');
  assert.strictEqual(first.until, until);
  const of = (x, view = first) => view.crews.find((c) => c.crew === x.crew.id);
  assert.deepStrictEqual(of(over).agents.map((a) => a.name).sort(), ['builder', 'lead']);
  for (const a of [...of(over).agents, of(open).agents.find((x) => x.name === 'builder')]) assert.ok(a.at === null || a.at >= until, JSON.stringify(a));
  assert.strictEqual(of(open).agents.find((a) => a.lead).at, null, 'the lead of an open mission stays');

  // Kept, undone, kept again; the setting of the crew is what holds.
  const keep = (x, on = true) => ok(t.post('/crews/release/keep', { crew: x.crew.id, keep: on }));
  assert.strictEqual(of(spared, await keep(spared)).kept, true);
  assert.strictEqual((await t.get(`/crews/get?id=${spared.crew.id}`)).release.after, null);
  assert.strictEqual(of(spared, await keep(spared, false)).kept, false);
  assert.deepStrictEqual((({ after, leadAfter }) => [after, leadAfter])((await t.get(`/crews/get?id=${spared.crew.id}`)).release), [10, 30]);
  await keep(spared);
  refusal(await t.post('/crews/release/keep', { crew: 'nobody' }), 404, 'crew.notFound');

  // By hand it works all the same.
  await waitFor(async () => (await t.row(byHand.mission.id, 'builder')).idleSince, { what: 'at its prompt' });
  await ok(t.post('/crews/members/release', { id: byHand.mission.id, ws: byHand.builder.id }));
  assert.ok((await t.row(byHand.mission.id, 'builder')).released);

  // Another start within the hour: the same hour, and no second notice.
  await t.restart();
  assert.strictEqual((await t.get('/crews/release/first')).until, until);
  for (const m of [over, open]) assert.ok((await released(m.mission.id, 'builder', 30000)).released.at >= until, 'not before the hour is over');
  assert.ok((await released(over.mission.id, 'lead', 30000)).released.at >= until);
  assert.strictEqual((await t.row(open.mission.id, 'lead')).released, null);
  assert.strictEqual((await stays(spared.mission.id, 'builder', GRACE)).releaseHold, 'never');
  assert.strictEqual((await t.ws(over.builder.id)).status, 'ready', 'nothing is archived');
  assert.strictEqual((await soonNotices()).filter((n) => !before.has(n.id)).length, 1, 'told once');
  assert.deepStrictEqual(await t.get('/crews/release/first'), { until: null, crews: [] });
});

test('the first hour: put away, it stays away, and still nobody closes early', async () => {
  const one = await finished({ after: null });
  await older();
  const { until } = await t.get('/crews/release/first');
  assert.ok(until);
  assert.strictEqual((await ok(t.post('/crews/release/dismiss', {}))).until, null);
  await t.restart();
  assert.strictEqual((await t.get('/crews/release/first')).until, null);
  assert.ok((await released(one.mission.id, 'builder', 30000)).released.at >= until);
});

test('after a reboot, who had finished is released and not offered to be resumed', async () => {
  const { mission, lead, builder } = await finished(LONG);
  await t.settled(mission.id, 'builder');
  await t.app().close();
  await t.box.terminal.killAll();
  await t.restart();
  const row = await released(mission.id, 'builder');
  assert.strictEqual(row.released.rule, 'ended');
  const { pending } = await t.get('/sessions/restore');
  assert.ok(!pending.some((p) => p.workspaceId === builder.id), JSON.stringify(pending));
  assert.ok(pending.some((p) => p.workspaceId === lead.id), 'the lead of an open mission is');
});

test('not in use: what the list shows, and closing from it', async () => {
  const { mission, lead, builder } = await finished(LONG);
  const plain = await t.make('plain');
  const row = async (session, minutes = '') => (await t.get(`/sessions/unused?minutes=${minutes}`)).sessions.find((s) => s.session === session);
  const own = await waitFor(() => row(builder.session), { what: 'the finished member listed' });
  assert.deepStrictEqual([own.why, own.mission, own.member], ['finished', mission.id, 'builder']);
  assert.ok(own.closesAt > Date.now());
  assert.strictEqual(await row(lead.session), undefined, 'the lead of an open mission is in use');
  assert.strictEqual(await row(plain.session), undefined, 'an agent that has just started is in use');

  const out = await ok(t.post('/sessions/unused/close', { sessions: [builder.session, lead.session, plain.session, 'nothing'] }));
  assert.deepStrictEqual(out.closed, [builder.session]);
  assert.deepStrictEqual(out.skipped.map((s) => s.reason), ['inUse', 'inUse', 'inUse']);
  assert.ok((await t.row(mission.id, 'builder')).released, 'a member is released, so that it can be woken');
  assert.strictEqual((await sessionsOf(plain.id)).length, 1);
  assert.strictEqual((await t.post('/sessions/unused/close', { sessions: [] })).status, 400);
});

test('not in use: an agent of no crew only after long at its prompt, and never while anything is owed', async () => {
  const now = Date.now(), old = now - 3 * 3600 * 1000;
  const waiting = new Set(), seen = new Set(), checks = new Set();
  const list = [];
  const spaces = { a: { id: 'a', name: 'A', projectId: 'p', status: 'ready' }, home: { id: 'home', name: 'Ghost', projectId: null, status: 'ready', role: 'assistant' } };
  const unused = createUnused({
    app: { HttpError: Error, workspaces: { get: (id) => spaces[id] || null }, sessions: { list: async () => list, onScreen: (s) => seen.has(s) }, inUse: { of: (ws) => checks.has(ws) } },
    messages: { counts: (id) => ({ queued: waiting.has(id) ? 1 : 0 }) }, missions: {}, release: { entries: () => [], releasing: () => false, sessionHold: (own) => (own.some((s) => s.asked || s.state === 'perms') ? 'question' : own.some((s) => s.state === 'busy') ? 'busy' : null) }
  });
  const shown = async (fields = {}, minutes = '') => {
    list.splice(0, list.length, Object.assign({ name: 's', workspaceId: 'a', agent: 'claude', state: 'input', since: old, activity: old / 1000 }, fields));
    return (await unused.list(new URLSearchParams({ minutes }))).sessions.length;
  };
  assert.strictEqual(await shown(), 1);
  assert.strictEqual(await shown({ workspaceId: null }), 1, 'a loose one too');
  assert.strictEqual(await shown({ since: now, activity: now / 1000 }), 0);
  assert.strictEqual(await shown({}, 240), 0, 'the time is the one asked for');
  for (const fields of [{ state: 'busy' }, { state: 'perms' }, { asked: true }, { agent: 'shell' }, { workspaceId: 'home' }]) assert.strictEqual(await shown(fields), 0, JSON.stringify(fields));
  for (const [set, key] of [[waiting, 'a'], [seen, 's'], [checks, 'a']]) { set.add(key); assert.strictEqual(await shown(), 0, key); set.delete(key); }
  assert.strictEqual(await shown(), 1);
});
