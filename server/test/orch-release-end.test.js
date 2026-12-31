'use strict';
// Releasing at the end of a mission, and the list of agents not in use.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { waitFor } = require('./helpers/orch-crew');
const { releaseBox, LONG, sleep } = require('./helpers/release');
const { createUnused } = require('../modules/orchestration/unused');

const { t, ok, sessionsOf, released, finished } = releaseBox('gdrele-');

test('the end of a mission releases everybody, the lead after its own grace, and archives merged helpers', async () => {
  const crew = await t.squad({ release: { after: LONG.after, leadAfter: 60 } });
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  const merged = await t.who((await ok(t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'merged help' }))).ws);
  const open = await t.who((await ok(t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'unmerged help' }))).ws);
  const kept = await t.who((await ok(t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'help the user keeps' }))).ws);
  const dirty = await t.who((await ok(t.agent(lead, 'POST', '/agent/crew/spawn', { brief: 'dirty help' }))).ws);
  t.commit(builder, 'b.txt');
  t.commit(merged, 'm.txt');
  t.commit(kept, 'k.txt');
  await ok(t.post('/workspaces/update', { id: kept.id, adopted: true }));
  t.commit(open, 'o.txt');
  t.commit(dirty, 'd.txt');
  fs.writeFileSync(P.join(dirty.path, 'left.txt'), 'x');
  for (const who of [builder, merged, kept, open, dirty]) await ok(t.report(who, 'done', { uncommitted: true }));
  for (const who of [builder, merged, kept, dirty]) t.box.git(lead.path, 'merge', '-q', '--no-edit', who.branch);

  await ok(t.report(lead, 'finished'));
  const view = await waitFor(async () => { const m = await t.mission(mission.id); return m.members.filter((r) => r.released).length >= 5 && m; }, { what: 'everybody released' });
  assert.strictEqual(view.status, 'done');
  assert.ok((await sessionsOf(lead.id)).length === 1, 'the lead has its own grace');
  await waitFor(async () => (await t.ws(merged.id)).status === 'archived', { what: 'the merged helper archived' });
  assert.ok(fs.existsSync(P.join(merged.path, 'm.txt')), 'archiving keeps the folder');
  assert.strictEqual((await t.ws(kept.id)).status, 'ready', 'what the user keeps as their own stays');
  assert.strictEqual((await t.ws(open.id)).status, 'ready', 'unmerged work stays');
  assert.strictEqual((await t.ws(dirty.id)).status, 'ready', 'uncommitted work stays');
  assert.strictEqual((await t.ws(builder.id)).status, 'ready', 'named members stay by default');
  assert.strictEqual((await t.row(mission.id, 'builder')).merged, true);
  assert.deepStrictEqual((await t.activity(mission.id, 'archived')).map((e) => e.member.ws), [merged.id]);

  await released(mission.id, 'lead', 60000); // five reports are typed in first, one turn each
  assert.strictEqual((await t.mission(mission.id)).sessionsClosed, 6);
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
  // Said by its hooks: an agent that is still starting counts as busy too, and is at its prompt for a
  // moment before it takes its first one. Released in that moment, no turn is cut short.
  await waitFor(async () => { const r = await t.row(mission.id, 'builder'); return r.state === 'busy' && r.stateSource === 'hooks'; }, { what: 'its turn' });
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
