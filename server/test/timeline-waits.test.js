'use strict';
// Who is waiting for whom: idle time only counts as waiting on the user when the user is the
// one to act. A crew member that is done is idle, not waiting.
const test = require('node:test');
const assert = require('node:assert');
const P = require('path');
const { summarize } = require('../modules/timeline/summary');
const { createCrewBox, waitFor } = require('./helpers/orch-crew');

const FAKE_AGENT = P.join(__dirname, 'fake-agent.js');

const turn = (s, at, end, extra = {}) => Object.assign(
  { type: 'turn', id: `t${at}`, s, at, updated: end, end, outcome: 'finished', waitedMs: 0, auto: false, pending: false }, extra);

test('idle time is split by when the user owed an answer', () => {
  const items = [turn('a', 1000, 2000), turn('a', 10000, 11000)];
  const live = new Map([['a', 'input']]);
  const of = (waits) => {
    const s = summarize(items, { now: 20000, live, waits });
    return [s.waitingMs.reply, s.idleMs, s.waitingNow, s.waitingFor];
  };
  // No module knows better: every idle turn is the user's, as before.
  assert.deepStrictEqual(of(null), [8000 + 9000, 0, true, 'human']);
  assert.deepStrictEqual(of({ windows: [], asks: [] }), [0, 17000, false, 'none']);
  // Review between 4 s and 6 s, then again from 15 s on.
  assert.deepStrictEqual(of({ windows: [[4000, 6000], [15000, null]], asks: [] }), [2000 + 5000, 10000, true, 'human']);
  // A question of the first turn, answered; one of the second turn, still open.
  assert.deepStrictEqual(of({ windows: [], asks: [[1500, 3000], [10500, null]] }), [1000 + 9000, 7000, true, 'human']);
  // An open question of an earlier turn does not make a later one the user's.
  assert.deepStrictEqual(of({ windows: [], asks: [[1500, null]] }), [8000, 9000, false, 'none']);
  // Overlapping reasons count once.
  assert.deepStrictEqual(of({ windows: [[2000, 5000], [3000, 6000]], asks: [] })[0], 4000);
  assert.deepStrictEqual(summarize(items, { now: 20000, live: new Map([['a', 'error']]), waits: { windows: [], asks: [] } }).waitingMs.reply, 9000);
  const busy = summarize(items, { now: 20000, live: new Map([['a', 'busy']]), waits: { windows: [], asks: [] } });
  assert.deepStrictEqual([busy.waitingNow, busy.waitingFor], [false, null]);
});

test('a crew member that reported is idle; the lead waits for the user only when asked to', async (context) => {
  const t = await createCrewBox('gdtlc-');
  context.after(() => t.cleanup());
  await t.ok(t.post('/agents/save', { id: 'claudish', name: 'Claudish', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks' }));
  const summary = (ws) => t.get(`/timeline/summary?ws=${ws}`);
  const becomes = (ws, expected, what) => waitFor(async () => {
    const s = await summary(ws);
    return s.waitingFor === expected && s;
  }, { what: `${what}: waitingFor ${expected}`, timeout: 30000 });
  // An agent is at its prompt before its first turn too: wait until that turn has ended.
  const turned = (ws) => waitFor(async () => (await summary(ws)).turns.finished > 0, { what: 'a finished turn', timeout: 30000 });

  const alone = await t.make('alone', { agent: 'claudish', prompt: 'say hello' });
  await turned(alone.id);
  const own = await becomes(alone.id, 'human', 'a workspace of no crew');
  assert.deepStrictEqual([own.waitingNow, own.idleMs], [true, 0]);

  const crew = await t.squad({}, { lead: { agent: 'claudish' }, builder: { agent: 'claudish' } });
  const { mission, lead } = await t.assign(crew, { gate: 'human' });
  await turned(lead.id);
  const { who: builder } = await t.hand(lead, 'builder', 'write the greeting');
  await turned(builder.id);
  await becomes(builder.id, 'none', 'a member at its prompt');
  await becomes(lead.id, 'none', 'a lead waiting for its crew');

  await t.ok(t.agent(builder, 'POST', '/agent/msg/send', { to: 'human', body: 'which greeting?' }));
  assert.strictEqual((await summary(builder.id)).waitingFor, 'human');
  await t.ok(t.post('/messages/send', { to: builder.id, body: 'hello' }));
  await becomes(builder.id, 'none', 'a member whose question was answered');

  t.commit(builder, 'hello.js');
  await t.ok(t.report(builder, 'written'));
  const reported = await becomes(builder.id, 'none', 'a member that reported');
  assert.ok(reported.idleMs > 0, JSON.stringify(reported.waitingMs));

  t.box.git(lead.path, 'merge', '-q', builder.branch);
  await t.ok(t.report(lead, 'done'));
  assert.strictEqual((await t.mission(mission.id)).status, 'review');
  await becomes(lead.id, 'human', 'a lead whose mission waits for review');
  const rows = await t.get('/timeline/overview?project=all');
  const row = (ws) => rows.find((r) => r.ws === ws);
  assert.deepStrictEqual([row(lead.id).waitingNow, row(builder.id).waitingNow, row(builder.id).waitingFor], [true, false, 'none']);
  assert.ok(row(builder.id).idleMs > 0);

  await t.ok(t.post('/tasks/approve', { id: mission.rootTask }));
  await becomes(lead.id, 'none', 'a lead whose mission is done');
});
