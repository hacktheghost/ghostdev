import test from 'node:test';
import assert from 'node:assert/strict';
import { AGAIN, ANSWER, AWAY, UNANSWERED, createPulse } from '../pulse.js';

// A clock with timers, moved by hand. `asked` answers in the same turn, as `ask` says.
function setup() {
  let now = 0, id = 0;
  const timers = new Map();
  const state = { ready: true, ask: 'drawn', asked: 0, dead: 0 };
  const pulse = createPulse({
    ask: async () => { state.asked++; if (state.ask === 'hangs') return new Promise(() => {}); if (state.ask !== 'drawn') throw new Error('x'); return undefined; },
    ready: () => state.ready,
    dead: () => { state.dead++; },
    now: () => now,
    later: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; },
    cancel: (n) => timers.delete(n),
  });
  const turn = () => new Promise((r) => setImmediate(r));
  const pass = async (ms) => {
    await turn();
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].fn();
      await turn();
    }
    now = end;
  };
  // Asleep: time goes by and no timer runs until afterwards.
  const sleep = async (ms) => { now += ms; await pass(0); };
  return { pulse, state, pass, sleep };
}

test('back after a while: asked, and dead when nothing arrives', async () => {
  const { pulse, state, pass } = setup();
  pulse.away();
  await pass(AWAY + 1);
  pulse.back();
  await pass(ANSWER - 1);
  assert.deepEqual([state.asked, state.dead], [1, 0]);
  await pass(1);
  assert.equal(state.dead, 1);
  await pass(60000);
  assert.deepEqual([state.asked, state.dead], [1, 1]);
});

test('anything that arrives is proof enough', async () => {
  const { pulse, state, pass } = setup();
  pulse.suspect();
  await pass(ANSWER - 1);
  pulse.heard();
  await pass(60000);
  assert.deepEqual([state.asked, state.dead], [1, 0]);
});

test('a short absence is no reason to ask', async () => {
  const { pulse, state, pass } = setup();
  pulse.away();
  await pass(AWAY - 1);
  pulse.back();
  await pass(60000);
  assert.equal(state.asked, 0);
});

test('typing asks only when nothing answers, and once', async () => {
  const { pulse, state, pass } = setup();
  pulse.typed();
  await pass(200);
  pulse.heard();
  await pass(60000);
  assert.equal(state.asked, 0);
  pulse.typed();
  await pass(1000);
  pulse.typed();
  await pass(UNANSWERED - 1000);
  assert.equal(state.asked, 1);
  pulse.typed();
  await pass(ANSWER);
  assert.deepEqual([state.asked, state.dead], [1, 1]);
});

test('a server that cannot be asked is asked once more', async () => {
  const { pulse, state, pass } = setup();
  state.ask = 'fails';
  pulse.suspect();
  await pass(AGAIN - 1);
  assert.deepEqual([state.asked, state.dead], [1, 0]);
  await pass(1);
  assert.deepEqual([state.asked, state.dead], [2, 1]);
});

test('out of view nothing is asked; it is when the terminal is shown', async () => {
  const { pulse, state, pass } = setup();
  state.ready = false;
  pulse.suspect();
  await pass(60000);
  assert.equal(state.asked, 0);
  state.ready = true;
  pulse.look();
  await pass(ANSWER);
  assert.deepEqual([state.asked, state.dead], [1, 1]);
  pulse.look();
  await pass(60000);
  assert.equal(state.asked, 1);
});

test('hidden while it waits: no verdict, and a new question when it is back', async () => {
  const { pulse, state, pass } = setup();
  pulse.suspect();
  await pass(100);
  state.ready = false;
  pulse.away();
  await pass(ANSWER);
  assert.equal(state.dead, 0);
  state.ready = true;
  pulse.back();
  await pass(100);
  assert.equal(state.asked, 2);
});

test('a device that slept through the wait asks again instead of giving a verdict', async () => {
  const { pulse, state, pass, sleep } = setup();
  pulse.suspect();
  await pass(100);
  await sleep(3600000);
  assert.deepEqual([state.asked, state.dead], [2, 0]);
});

test('stopping forgets everything, an answer on its way included', async () => {
  const { pulse, state, pass } = setup();
  pulse.suspect();
  pulse.stop();
  await pass(60000);
  assert.equal(state.dead, 0);
});
