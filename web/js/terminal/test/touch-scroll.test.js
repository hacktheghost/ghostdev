// A finger drag over a terminal: lines per pixel, the glide after a flick, and what stops it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const js = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (path) => import('data:text/javascript,' + encodeURIComponent(readFileSync(join(js, path), 'utf8')));
const { carry, createKinetic, SLOP, GLIDE_MS } = await load('terminal/touch-scroll.js');

const CELL = 17;
// A clock and a frame queue driven by hand: frames run when the test says time has passed.
function rig() {
  let t = 0, queued = null, lines = 0;
  const kinetic = createKinetic({
    cell: () => CELL,
    scroll: (n) => { assert.ok(Number.isInteger(n) && n !== 0); lines += n; },
    schedule: (fn) => { queued = fn; return 1; },
    cancel: () => { queued = null; },
    now: () => t,
  });
  // The finger goes from y0 by `px` over `ms`, one touch every 8 ms.
  const drag = (y0, px, ms) => {
    kinetic.start(y0);
    const steps = Math.max(1, Math.round(ms / 8));
    for (let i = 1; i <= steps; i++) { t += ms / steps; kinetic.move(y0 + (px * i) / steps); }
  };
  const run = (ms) => { for (let left = ms; left > 0 && queued; left -= 16) { t += 16; const fn = queued; queued = null; fn(); } };
  return { kinetic, drag, run, rest: (ms) => { t += ms; }, lines: () => lines, queued: () => !!queued };
}

test('carry gives whole units and keeps the remainder', () => {
  const c = carry();
  assert.deepEqual([c.take(0.4), c.take(0.4), c.take(0.4), c.take(-1.5)], [0, 0, 1, -1]);
  const wheel = carry(3);
  let ticks = 0;
  for (let i = 0; i < 30; i++) ticks += wheel.take(1);
  assert.equal(ticks, 10);
});

test('a slow drag moves one line per cell of finger travel, either way', () => {
  const r = rig();
  r.drag(300, 10 * CELL + SLOP + 1, 800);
  r.rest(200);
  r.kinetic.end();
  assert.equal(r.lines(), 10);
  assert.equal(r.queued(), false, 'a finger that rested does not glide');
  r.drag(500, -(4 * CELL + SLOP + 1), 600);
  r.rest(200);
  r.kinetic.end();
  assert.equal(r.lines(), 6);
});

test('a touch that stays within the slop is a tap: nothing scrolls', () => {
  const r = rig();
  r.kinetic.start(300);
  assert.equal(r.kinetic.move(300 + SLOP - 1), false);
  r.kinetic.end();
  assert.equal(r.lines(), 0);
  assert.equal(r.queued(), false);
});

test('a flick glides on: about speed x GLIDE_MS further, then stops by itself', () => {
  const r = rig();
  const px = 200, ms = 100; // 2 px/ms
  r.drag(300, px, ms);
  r.kinetic.end();
  const dragged = r.lines();
  assert.equal(dragged, Math.trunc((px - SLOP) / CELL));
  assert.ok(r.kinetic.gliding());
  r.run(5000);
  assert.equal(r.kinetic.gliding(), false);
  const glided = r.lines() - dragged;
  const expected = ((px / ms) * GLIDE_MS) / CELL;
  assert.ok(Math.abs(glided - expected) <= expected * 0.15, `glided ${glided} lines, expected about ${expected.toFixed(1)}`);
});

test('a finger put down stops the glide; a second flick the same way goes further', () => {
  const one = rig();
  one.drag(300, 200, 100);
  one.kinetic.end();
  one.run(48);
  one.kinetic.start(300);
  assert.equal(one.kinetic.gliding(), false);
  const held = one.lines();
  one.run(1000);
  assert.equal(one.lines(), held, 'nothing moves under a resting finger');
  one.kinetic.end();

  const single = rig();
  single.drag(300, 200, 100);
  single.kinetic.end();
  single.run(5000);
  const twice = rig();
  twice.drag(300, 200, 100);
  twice.kinetic.end();
  twice.run(48);
  const before = twice.lines();
  twice.drag(300, 200, 100);
  twice.kinetic.end();
  twice.run(5000);
  assert.ok(twice.lines() - before > single.lines() * 1.3, 'the speed left over is added');
});

test('a flick against the glide does not inherit its speed', () => {
  const r = rig();
  r.drag(300, 200, 100);
  r.kinetic.end();
  r.run(48);
  const up = r.lines();
  r.drag(500, -200, 100);
  r.kinetic.end();
  r.run(5000);
  const single = rig();
  single.drag(500, -200, 100);
  single.kinetic.end();
  single.run(5000);
  assert.equal(r.lines() - up, single.lines());
});

test('a busy page that handles touches late still reads the speed of the finger', () => {
  let queued = null;
  let clock = 0, lines = 0;
  const kinetic = createKinetic({ cell: () => CELL, scroll: (n) => { lines += n; }, schedule: (fn) => { queued = fn; return 1; }, cancel: () => { queued = null; }, now: () => clock });
  kinetic.start(300, 0);
  for (let i = 1; i <= 5; i++) { clock = i * 90; kinetic.move(300 + i * 40, i * 20); }
  clock = 600;
  kinetic.end(110);
  assert.ok(queued, 'a flick of 2 px/ms glides, though its events took 600 ms to handle');
});

test('steps that are not whole lines add up to the lines the finger covered', () => {
  const c = carry();
  let sum = 0;
  for (let i = 0; i < 120; i++) sum += c.take(0.1);
  assert.equal(sum, 12);
});
