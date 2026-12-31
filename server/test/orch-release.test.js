'use strict';
// Agents of a crew that are no longer in use: when they are released, what holds them back and what
// stays. How they are woken, the end of a mission and a restart: orch-release-*.test.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { refusal, waitFor } = require('./helpers/orch-crew');
const { releaseBox, GRACE, sleep } = require('./helpers/release');
const { createAuto } = require('../modules/checks/auto');

const { t, ok, sessionsOf, released, stays, holds, finished } = releaseBox('gdrel-');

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
