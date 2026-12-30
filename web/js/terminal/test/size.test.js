import test from 'node:test';
import assert from 'node:assert/strict';
import { EVERY, SETTLE, agrees, createFitter, resizeMessage, usable } from '../size.js';

// A clock with timers, moved by hand.
function setup({ ready = true } = {}) {
  let now = 0, id = 0;
  const timers = new Map();
  const log = [];
  const state = { ready };
  const fitter = createFitter({
    fit: () => log.push(`fit@${now}`),
    ready: () => state.ready,
    settled: () => log.push(`settled@${now}`),
    now: () => now,
    later: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; },
    cancel: (n) => timers.delete(n),
  });
  const pass = (ms) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
  };
  return { fitter, log, state, pass };
}

test('a single resize fits at once and settles once', () => {
  const { fitter, log, pass } = setup();
  fitter.request();
  pass(1000);
  assert.deepEqual(log, ['fit@0', `settled@${SETTLE}`]);
});

test('a storm is limited to one fit per interval, and the last one is always done', () => {
  const { fitter, log, pass } = setup();
  for (let i = 0; i < 100; i++) { fitter.request(); pass(5); } // 500 ms, the last at 495
  pass(1000);
  const fits = log.filter((x) => x.startsWith('fit')).map((x) => Number(x.slice(4)));
  assert.equal(fits.length, 500 / EVERY + 1);
  assert.ok(fits.at(-1) >= 495);
  assert.equal(log.filter((x) => x.startsWith('settled')).length, 1);
});

test('nothing is fitted out of sight; showing it fits at once, and once more when its frame moves', () => {
  const { fitter, log, state, pass } = setup({ ready: false });
  fitter.request();
  pass(1000);
  assert.deepEqual(log, []);
  state.ready = true;
  fitter.shown();
  fitter.request();
  assert.deepEqual(log, ['fit@1000', 'fit@1000']);
  pass(1000);
  assert.deepEqual(log.slice(2), [`settled@${1000 + SETTLE}`]);
});

test('hidden before its turn: neither fitted nor redrawn', () => {
  const { fitter, log, state, pass } = setup();
  fitter.request();
  fitter.request();
  state.ready = false;
  pass(1000);
  assert.deepEqual(log, ['fit@0']);
});

test('nothing happens after stop', () => {
  const { fitter, log, pass } = setup();
  fitter.request();
  fitter.stop();
  fitter.request();
  fitter.shown();
  pass(1000);
  assert.deepEqual(log, ['fit@0']);
});

test('size agreement', () => {
  const size = { cols: 160, rows: 91 };
  assert.equal(agrees([{ cols: 45, rows: 43 }, { cols: 160, rows: 91 }], size), true);
  assert.equal(agrees([{ cols: 160, rows: 38 }], size), false);
  assert.equal(agrees([], size), true); // nobody attached, or a server that does not say
  assert.equal(agrees(undefined, size), true);
  assert.equal(new TextDecoder().decode(resizeMessage(size)), '1{"columns":160,"rows":91}');
  assert.equal(usable(800, 0), false);
  assert.equal(usable(800, 600), true);
});
