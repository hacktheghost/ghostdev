// What a finger drag sends to a program that owns the mouse, with and without tmux's bindings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const js = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const m = await import('data:text/javascript,' + encodeURIComponent(readFileSync(join(js, 'terminal/scroll-target.js'), 'utf8')));

function rig(fine) {
  const sent = new Map();
  const state = { fine };
  const wheel = m.createWheel({ fine: () => state.fine, report: (button, n) => { assert.ok(n > 0 && Number.isInteger(n)); sent.set(button, (sent.get(button) || 0) + n); } });
  const take = () => { const all = Object.fromEntries(sent); sent.clear(); return all; };
  return { wheel, take, state };
}

test('with the bindings: a report for every line, and one more kind for every third', () => {
  const { wheel, take } = rig(true);
  for (let i = 0; i < 7; i++) wheel.scroll(1);
  assert.deepEqual(take(), { [m.LINE_UP]: 7, [m.THIRD_UP]: 2 });
  wheel.scroll(-4);
  assert.deepEqual(take(), { [m.LINE_DOWN]: 4, [m.THIRD_DOWN]: 1 });
  assert.equal(wheel.away(), true);
  wheel.toEnd();
  assert.deepEqual(take(), { [m.TO_END]: 1, [m.THIRD_DOWN]: 4 });
  assert.equal(wheel.away(), false);
  wheel.toEnd();
  assert.deepEqual(take(), {}, 'nothing to go back from');
});

test('without them: plain wheel reports only, one for three lines, as before', () => {
  const { wheel, take } = rig(false);
  for (let i = 0; i < 7; i++) wheel.scroll(1);
  assert.deepEqual(take(), { [m.WHEEL_UP]: 2 });
  wheel.toEnd();
  assert.deepEqual(take(), { [m.WHEEL_DOWN]: 5 });
  wheel.scroll(2);
  wheel.reset();
  wheel.scroll(2);
  assert.deepEqual(take(), {}, 'a new finger does not inherit the remainder');
});

test('no report is one a mouse makes by itself', () => {
  const own = [m.LINE_UP, m.LINE_DOWN, m.THIRD_UP, m.THIRD_DOWN, m.TO_END];
  assert.equal(new Set(own).size, own.length);
  for (const button of own) {
    assert.ok(button & 64, 'a wheel');
    assert.ok(((button >> 2) & 7).toString(2).replace(/0/g, '').length >= 2, 'two modifiers or more');
  }
});
