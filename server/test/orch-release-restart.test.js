'use strict';
// Releases across a restart: of the server, onto a version that knows them (the first hour), of the machine.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { refusal, waitFor } = require('./helpers/orch-crew');
const { releaseBox, LONG } = require('./helpers/release');

// Twice the usual "minute": what is asked within the first hour (12 s) includes closing a session
// and starting the server again, which takes seconds on a Windows runner.
const MINUTE = 200;
const HOUR = 60 * MINUTE;
const { t, ok, released, stays, finished } = releaseBox('gdrelr-', { minute: MINUTE });

test('a server restart during the grace and after a release', async () => {
  const during = await finished({ after: 20 });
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

// The state as a server that knew nothing of releases left it.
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
  assert.strictEqual((await stays(spared.mission.id, 'builder', 10 * MINUTE)).releaseHold, 'never');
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
