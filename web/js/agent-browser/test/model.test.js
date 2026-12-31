// The agent browser's panel without a browser: who drives, where the picture goes, and what a
// mouse, a finger and a keyboard send to the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KEYS, VERBS, createOutbox, createTouch, driver, editInput, enqueue, errorKey, fit, glideStep, keyInput, lastAction, localPage, pointIn, readList, shownUrl, sizeFor,
} from '../model.js';

test('who drives', () => {
  const on = { running: true, control: 'agent' };
  assert.equal(driver(null, 'v'), 'loading');
  assert.equal(driver({ running: false, available: false }, 'v'), 'unavailable');
  assert.equal(driver({ running: false, available: true, starting: true }, 'v'), 'starting');
  assert.equal(driver({ running: false, available: true }, 'v'), 'closed');
  assert.equal(driver(on, 'v'), 'idle');
  assert.equal(driver({ ...on, acting: true }, 'v'), 'agent');
  assert.equal(driver({ ...on, control: 'user', driver: 'v' }, 'v'), 'you');
  assert.equal(driver({ ...on, control: 'user', driver: 'w' }, 'v'), 'other');
  assert.equal(driver({ ...on, control: 'user', driver: null }, null), 'other', 'a view without a stream drives nothing');
});

test('the last action is said from its verb, or as the server wrote it', () => {
  assert.deepEqual(lastAction({ did: 'clicked button "Save" [e3]', verb: 'click', target: 'Save' }), { key: 'ab_did_click', vars: { target: 'Save' } });
  assert.deepEqual(lastAction({ did: 'did a new thing', verb: 'new' }), { text: 'did a new thing' });
  assert.equal(lastAction(null), null);
  assert.equal(lastAction({ did: 'x', verb: 'open', target: 'y'.repeat(200) }).vars.target.length, 60);
});

test('the whole page is shown, at the top and never enlarged', () => {
  assert.deepEqual(fit({ width: 640, height: 600 }, { width: 1280, height: 800 }), { scale: 0.5, width: 640, height: 400, left: 0, top: 0 });
  assert.deepEqual(fit({ width: 2000, height: 1000 }, { width: 1280, height: 800 }), { scale: 1, width: 1280, height: 800, left: 360, top: 0 });
});

test('with a keyboard on screen the page keeps its size and shows what is typed into', () => {
  const page = { width: 390, height: 844 };
  const rest = fit({ width: 390, height: 700 }, page).scale;
  const low = fit({ width: 390, height: 300 }, page, { keep: rest, focus: 0.9 });
  assert.equal(low.scale, rest);
  const y = low.top + 0.9 * low.height;
  assert.ok(y > 0 && y < 300, `the field is at ${y}`);
  assert.equal(low.top + low.height, 300, 'no empty space below the page');
  assert.equal(fit({ width: 390, height: 300 }, page, { keep: rest, focus: 0 }).top, 0);
});

test('points are shares of the picture', () => {
  const rect = { left: 10, top: 20, width: 200, height: 100 };
  assert.deepEqual(pointIn(rect, 110, 70), { x: 0.5, y: 0.5, inside: true });
  assert.deepEqual(pointIn(rect, 0, 500), { x: 0, y: 1, inside: false });
  assert.equal(pointIn({ left: 0, top: 0, width: 0, height: 0 }, 1, 1), null);
  assert.equal(sizeFor({ width: 389.6, height: 100 }), '390x240');
});

const key = (k, more = {}) => ({ key: k, code: '', keyCode: 65, ...more });
test('keys go to the page as keys; input methods and paste go to the field', () => {
  assert.deepEqual(keyInput(key('a', { code: 'KeyA' }), true), { t: 'key', down: true, key: 'a', code: 'KeyA', vk: 65, mods: 0, text: 'a', repeat: false });
  assert.equal(keyInput(key('Enter'), true).text, '\r');
  assert.equal(keyInput(key('F5'), true).text, '');
  assert.equal(keyInput(key('a', { metaKey: true }), true).mods, 2, 'Command is Control on the server');
  for (const e of [key('a', { isComposing: true }), key('a', { keyCode: 229 }), key('Unidentified'), key('Dead'), key('v', { ctrlKey: true }), key('V', { metaKey: true })]) assert.equal(keyInput(e, true), null);
  assert.deepEqual(keyInput(key('@', { ctrlKey: true, altKey: true, getModifierState: () => true }), true), { t: 'text', text: '@' });
  assert.deepEqual(keyInput(key('å', { altKey: true }), true), { t: 'text', text: 'å' });
  assert.deepEqual(keyInput(key('å', { altKey: true }), false), { t: 'none' });
  assert.equal(keyInput(key('f', { altKey: true }), true).mods, 1, 'a shortcut stays one');
});

test('what an on-screen keyboard rewrites becomes backspaces and text', () => {
  const said = (a, b) => editInput(a, b).filter((e) => e.t === 'text' || e.down).map((e) => e.text === '\r' ? 'Enter' : e.t === 'text' ? e.text : e.key);
  assert.deepEqual(said('  ', '  h'), ['h']);
  assert.deepEqual(said('  helo', '  hello '), ['Backspace', 'lo ']);
  assert.deepEqual(said('  ', ' '), ['Backspace'], 'Backspace in an empty field');
  assert.deepEqual(said('  a', '  a\nb'), ['Enter', 'b']);
  assert.deepEqual(said('  😀', '  '), ['Backspace'], 'one character, whatever it is made of');
  assert.deepEqual(said('x', 'x'), []);
});

const finger = (px, py, time) => ({ x: px / 400, y: py / 800, px, py, time });
test('a tap clicks', () => {
  const touch = createTouch();
  assert.deepEqual(touch.down(finger(100, 100, 0)), []);
  assert.deepEqual(touch.move(finger(103, 102, 30)), []);
  const { input, glide } = touch.up(finger(103, 102, 80));
  assert.deepEqual(input.map((e) => [e.t, e.x]), [['move', 0.25], ['down', 0.25], ['up', 0.25]]);
  assert.equal(glide, null);
});

test('a drag scrolls as far as the finger went, and glides on', () => {
  const touch = createTouch({ scale: () => 0.5 });
  touch.down(finger(200, 600, 0));
  let sum = 0;
  for (let i = 1; i <= 10; i++) for (const e of touch.move(finger(200, 600 - i * 20, i * 16))) { assert.equal(e.t, 'wheel'); sum += e.dy; }
  assert.equal(sum, 400, '200 px on the glass are 400 px of the page');
  let { input, glide } = touch.up(finger(200, 400, 165));
  assert.deepEqual(input, []);
  assert.ok(glide.vy > 1.5 && glide.vy < 3, String(glide.vy));
  let rest = 0, steps = 0;
  while (glide && steps++ < 500) { const next = glideStep(glide, 16); rest += next.input[0].dy; glide = next.glide; }
  assert.ok(steps < 200 && rest > 300 && rest < 1200, `${rest} px in ${steps} frames`);
});

test('a finger that stops first does not glide; a hold drags', () => {
  const touch = createTouch();
  touch.down(finger(200, 600, 0));
  touch.move(finger(200, 500, 50));
  assert.equal(touch.up(finger(200, 500, 900)).glide, null);
  touch.down(finger(10, 10, 1000));
  assert.deepEqual(touch.hold().map((e) => e.t), ['move', 'down']);
  assert.deepEqual(touch.move(finger(60, 10, 1600)).map((e) => [e.t, e.button]), [['move', 'left']]);
  assert.deepEqual(touch.up(finger(60, 10, 1700)).input.map((e) => e.t), ['up']);
  touch.down(finger(10, 10, 2000));
  touch.hold();
  assert.deepEqual(touch.cancel(finger(10, 10, 2100)).map((e) => e.t), ['up'], 'the button is not left down');
  assert.deepEqual(touch.move(finger(1, 1, 2200)), []);
});

test('what waits to be sent stays short and in order', () => {
  const q = enqueue([], [{ t: 'move', x: 0.1 }, { t: 'move', x: 0.2 }, { t: 'down', x: 0.2 }, { t: 'move', x: 0.3, button: 'left' }, { t: 'move', x: 0.4, button: 'left' }, { t: 'none' }, { t: 'up', x: 0.4 }, { t: 'wheel', dx: 0, dy: 5 }, { t: 'wheel', dx: 1, dy: 5 }, { t: 'text', text: 'a' }, { t: 'text', text: 'b' }, ...KEYS.Enter]);
  assert.deepEqual(q.map((e) => e.t), ['move', 'down', 'move', 'up', 'wheel', 'text', 'key', 'key']);
  assert.deepEqual([q[0].x, q[2].x, q[4].dy, q[5].text], [0.2, 0.4, 10, 'ab']);
});

test('one request at a time; a failure drops what waited', async () => {
  const sent = [];
  let let1;
  const box = createOutbox((events) => { sent.push(events.map((e) => e.text || e.key)); return new Promise((resolve) => { let1 = resolve; }); });
  const done = box.push([{ t: 'text', text: 'a' }]);
  box.push([{ t: 'text', text: 'b' }]);
  box.push([{ t: 'text', text: 'c' }]);
  assert.deepEqual(sent, [['a']]);
  let1();
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(sent, [['a'], ['bc']]);
  let1();
  await done;
  const errors = [];
  let tries = 0;
  const bad = createOutbox(async () => { tries++; throw new Error('gone'); }, (e) => errors.push(e.message));
  const first = bad.push([{ t: 'text', text: 'a' }]);
  bad.push([{ t: 'text', text: 'b' }]);
  await first;
  assert.deepEqual([tries, errors], [1, ['gone']]);
});

test('addresses', () => {
  assert.equal(shownUrl('about:blank'), '');
  assert.equal(shownUrl('http://localhost:3000/a'), 'localhost:3000/a');
  for (const kept of ['http://localhost/', 'https://localhost:3000/', 'http://localhost.example:80/']) assert.equal(shownUrl(kept), kept);
  assert.deepEqual(localPage('http://localhost:5173/a?b=1#c'), { port: 5173, path: '/a?b=1', hash: '#c' });
  for (const other of ['https://localhost:5173/', 'http://example.com:5173/', 'http://localhost/', 'about:blank', '', undefined]) assert.equal(localPage(other), null, String(other));
});

test('refusals are said by code and reason', () => {
  const has = (k) => ['ab_e_blocked', 'ab_e_blocked_port'].includes(k);
  assert.equal(errorKey({ data: { code: 'browser.blocked', params: { reason: 'port', port: 1 } } }, has).key, 'ab_e_blocked_port');
  assert.equal(errorKey({ data: { code: 'browser.blocked', params: { reason: 'new' } } }, has).key, 'ab_e_blocked');
  assert.equal(errorKey({ data: { code: 'browser.other' } }, has), null);
  assert.equal(errorKey({ data: { code: 'preview.blocked' } }, has), null);
  assert.equal(errorKey(null, has), null);
});

test('the list of sites as people write lists', () => {
  assert.deepEqual(readList('# docs\nexample.com, *.a.org  # why\n\n  localhost:5432\nexample.com'), ['example.com', '*.a.org', 'localhost:5432']);
  assert.ok(VERBS.length > 10);
});
