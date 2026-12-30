import test from 'node:test';
import assert from 'node:assert/strict';
import { GIVE_UP, QUIET, STABLE, WAITS, createLink } from '../reconnect.js';

// A clock with timers, moved by hand; probes answer in the same turn.
function setup({ found = 'here', hidden = false } = {}) {
  let now = 0, id = 0;
  const timers = new Map();
  const state = { found, hidden, said: [], probes: 0, reloads: 0 };
  const link = createLink({
    probe: async () => { state.probes++; if (state.found === 'throw') throw new Error('x'); return state.found; },
    hidden: () => state.hidden,
    say: (s) => state.said.push(s),
    reload: () => { state.reloads++; },
    later: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; },
    cancel: (n) => timers.delete(n),
  });
  const pass = async (ms) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await new Promise((r) => setImmediate(r));
    }
    now = end;
    await new Promise((r) => setImmediate(r));
  };
  return { link, state, pass, clock: () => now };
}

test('a lost connection comes back at once, without a word', async () => {
  const { link, state, pass } = setup();
  let again = 0;
  link.lost(() => { again++; link.opened(); });
  await pass(0);
  assert.equal(again, 1);
  await pass(QUIET * 2);
  assert.deepEqual(state.said, []);
  assert.equal(link.waiting, false);
});

test('a reconnect that takes a while says so, and says when it is over', async () => {
  const { link, state, pass } = setup();
  link.lost(() => {});
  await pass(QUIET);
  assert.deepEqual(state.said, ['reconnecting']);
  link.opened();
  assert.deepEqual(state.said, ['reconnecting', 'ok']);
});

test('nothing is tried while the page is hidden; coming back tries at once', async () => {
  const { link, state, pass } = setup({ hidden: true });
  let again = 0;
  link.lost(() => { again++; });
  await pass(60000);
  assert.equal(state.probes, 0);
  assert.equal(again, 0);
  state.hidden = false;
  link.wake();
  await pass(0);
  assert.equal(again, 1);
});

test('a server that does not answer is asked again, further and further apart', async () => {
  for (const found of ['unreachable', 'throw']) {
    const { link, state, pass } = setup({ found });
    let again = 0;
    link.lost(() => { again++; });
    await pass(0);
    assert.deepEqual(state.said, ['offline']);
    await pass(WAITS[1] + WAITS[2] + WAITS[3]);
    assert.equal(state.probes, 4);
    await pass(WAITS[4] + WAITS[5] * 3);
    assert.equal(state.probes, 8); // the last wait repeats
    assert.equal(again, 0);
    state.found = 'here';
    link.wake();
    await pass(0);
    assert.equal(again, 1);
  }
});

test('a session the server no longer has is not attached again, unless the user asks', async () => {
  const { link, state, pass } = setup({ found: 'gone' });
  let again = 0;
  link.lost(() => { again++; });
  await pass(60000);
  assert.deepEqual(state.said, ['ended']);
  assert.equal(state.probes, 1);
  link.wake();
  await pass(0);
  assert.equal(again, 0);
  link.retry();
  await pass(0);
  assert.equal(again, 1);
});

test('what does not open a connection in time gives way to a fresh frame', async () => {
  const { link, state, pass } = setup();
  link.lost(() => {});
  await pass(GIVE_UP - 1);
  assert.equal(state.reloads, 0);
  await pass(1 + WAITS[1]); // through the same door: the server is asked first
  assert.equal(state.reloads, 1);
});

test('a connection that keeps closing is retried a little later each time, and a lasting one starts over', async () => {
  const { link, state, pass, clock } = setup();
  const times = [];
  let flapping = true;
  const flap = () => link.lost(() => { times.push(clock()); link.opened(); if (flapping) flap(); });
  flap();
  await pass(20000);
  flapping = false;
  assert.deepEqual(times.slice(0, 5), [0, 1000, 3000, 5000, 7000]);
  await pass(STABLE + 20000);
  link.lost(() => { times.push('again'); });
  await pass(0);
  assert.equal(times.at(-1), 'again');
  assert.equal(state.probes, times.length);
});

test('stopping forgets everything', async () => {
  const { link, state, pass } = setup({ found: 'unreachable' });
  link.lost(() => {});
  await pass(0);
  link.stop();
  await pass(60000);
  assert.equal(state.probes, 1);
});
