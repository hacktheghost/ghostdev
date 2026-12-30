// Ghost's rules without a browser: which pose, what waits, what is said aloud, where the button rests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOLD_MS, QUICK_ACTIONS, SPEAK_MS, STATES, badgeText, defaultRest, finalAnswer, mascotState, micLevel, needsYou, newestReply,
  freeSpot, placeFab, pressKind, restFromDrop, speakable, statusLine, voiceSupport,
} from '../model.js';
import strings from '../i18n.js';

test('every pose has a name the stylesheet knows, and one is always chosen', () => {
  const now = 1_000_000;
  const cases = [
    [{ online: false, listening: true, phase: 'running' }, 'offline'],
    [{ listening: true, phase: 'running', sessionState: 'busy', waiting: 3 }, 'listening'],
    [{ failed: true, phase: 'stopped' }, 'error'],
    [{ phase: 'running', sessionState: 'error' }, 'error'],
    [{ phase: 'running', reading: true, sessionState: 'busy' }, 'speaking'],
    [{ phase: 'running', sessionState: 'busy', repliedAt: now - 500, now }, 'speaking'],
    [{ phase: 'running', sessionState: 'busy', repliedAt: now - SPEAK_MS - 1, now }, 'thinking'],
    [{ phase: 'starting' }, 'thinking'],
    [{ phase: 'running', sessionState: 'done', waiting: 2 }, 'needs-you'],
    [{ phase: 'unopened', waiting: 1 }, 'needs-you'],
    [{ phase: 'disabled' }, 'asleep'],
    [{ phase: 'running', sessionState: 'input' }, 'idle'],
    [{ phase: 'unopened' }, 'idle'],
    [{}, 'idle'],
  ];
  for (const [input, expected] of cases) {
    const state = mascotState(input);
    assert.equal(state, expected, JSON.stringify(input));
    assert.ok(STATES.includes(state));
  }
  // A reply that arrived while Ghost was stopped does not make it talk.
  assert.equal(mascotState({ phase: 'stopped', repliedAt: now, now }), 'idle');
});

test('what waits for the user: sessions with a dialog open, and what Ghost asked for', () => {
  const sessions = [{ name: 'a', attention: 'needs-you' }, { name: 'b', attention: null }, null, { name: 'c', attention: 'needs-you' }];
  const confirmations = [{ id: '1', state: 'pending' }, { id: '2', state: 'approved' }, null];
  const waiting = needsYou(sessions, confirmations);
  assert.equal(waiting.count, 3);
  assert.deepEqual(waiting.sessions.map((s) => s.name), ['a', 'c']);
  assert.equal(waiting.requests, 1);
  assert.deepEqual(needsYou(), { count: 0, sessions: [], requests: 0 });
  assert.equal(needsYou([], null).count, 0);
  assert.equal(badgeText(0), '');
  assert.equal(badgeText(3), '3');
  assert.equal(badgeText(9), '9');
  assert.equal(badgeText(10), '9+');
});

test('a reply is said without its code, marks, addresses and tables', () => {
  const md = [
    '## Status', '', 'Two **workspaces** are _busy_; `api` waits for you.', '',
    '```sh', 'rm -rf build', '```', '',
    '- [the pull request](https://example.com/pr/1) is open', '1. see https://example.com/x for more', '',
    '| name | state |', '| --- | --- |', '| api | busy |', '', '> done',
  ].join('\n');
  const said = speakable(md);
  assert.equal(said, 'Status. Two workspaces are busy; api waits for you. the pull request is open. see for more. done');
  for (const mark of ['```', 'rm -rf', '**', 'https://', '|', '#', '`']) assert.ok(!said.includes(mark), mark);
  assert.equal(speakable(''), '');
  assert.equal(speakable(null), '');
  assert.equal(speakable('```js\nonly code\n```'), '');
  assert.equal(speakable('an unfinished block\n```js\nconst a = 1;'), 'an unfinished block');
  assert.equal(speakable('snake_case_name stays'), 'snake_case_name stays');
});

test('a long reply is cut at a sentence', () => {
  const long = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
  const said = speakable(long, 200);
  assert.ok(said.length <= 200);
  assert.ok(said.endsWith('.'));
  const unbroken = speakable('word '.repeat(100), 60);
  assert.ok(unbroken.length <= 61);
  assert.ok(unbroken.endsWith('…'));
});

test('the final answer is the last thing said after the last tool call, once the turn is over', () => {
  const steps = [
    { id: 'u1', type: 'user', turn: 1, text: 'old' }, { id: 'a0', type: 'assistant', turn: 1, text: 'old answer' },
    { id: 'u2', type: 'user', turn: 2, text: 'status?' },
    { id: 'a1', type: 'assistant', turn: 2, text: 'Let me look.' },
    { id: 't1', type: 'tool', turn: 2 },
    { id: 'a2', type: 'assistant', turn: 2, text: 'sub', sidechain: true },
    { id: 'a3', type: 'assistant', turn: 2, text: 'All is quiet.' },
  ];
  assert.deepEqual(finalAnswer(steps), { id: 'a3', text: 'All is quiet.' });
  assert.equal(finalAnswer(steps, { working: true }), null);
  assert.equal(finalAnswer(steps.slice(0, 5)), null, 'nothing said after the tool call yet');
  assert.equal(finalAnswer([]), null);
  assert.equal(finalAnswer([{ id: 'u', type: 'user', turn: 1, text: 'hi' }]), null);
});

test('the newest piece of a reply is one not seen before, by id and revision', () => {
  const steps = [{ id: 'u', type: 'user' }, { id: 'a', type: 'assistant', rev: 1 }, { id: 'b', type: 'assistant', sidechain: true }];
  const seen = new Set();
  assert.equal(newestReply(steps, seen).id, 'a');
  seen.add('a:1');
  assert.equal(newestReply(steps, seen), null);
  assert.equal(newestReply([{ id: 'a', type: 'assistant', rev: 2 }], seen).id, 'a', 'the same step, grown');
});

test('a press is a tap, a hold or a drag', () => {
  assert.equal(pressKind({ ms: 80 }), 'tap');
  assert.equal(pressKind({ ms: HOLD_MS }), 'hold');
  assert.equal(pressKind({ ms: 2000, moved: 3 }), 'hold');
  assert.equal(pressKind({ ms: 50, moved: 30 }), 'drag');
});

test('the button rests against an edge, above whatever takes the bottom', () => {
  const desktop = { width: 1440, height: 900, size: 60, top: 36, bottom: 0 };
  assert.deepEqual(placeFab(defaultRest(false), desktop), { left: 1368, top: 828 });
  assert.deepEqual(placeFab({ side: 'left', y: 0 }, desktop), { left: 12, top: 48 });
  // A phone with the key bar up: never under it.
  const phone = { width: 390, height: 700, size: 60, top: 36, bottom: 96 };
  const at = placeFab({ side: 'right', y: 1 }, phone);
  assert.equal(at.top + 60 + 12, 700 - 96);
  assert.ok(placeFab(defaultRest(true), phone).top < at.top, 'higher on a phone: clear of a message box');
  // Nonsense in storage, or no room at all: still on screen.
  assert.deepEqual(placeFab({ side: 'up', y: 'x' }, desktop), { left: 1368, top: 828 });
  assert.deepEqual(placeFab(null, { width: 50, height: 60, size: 60, top: 36, bottom: 40 }), { left: 12, top: 48 });
});

test('the button goes to the nearest place that is on no control', () => {
  const on = { lefts: [12, 328], size: 60, minTop: 48, maxTop: 600 };
  const row = (top, left = 0, right = 390, height = 40) => ({ left, right, top, bottom: top + height });
  const want = { left: 328, top: 600 };
  assert.deepEqual(freeSpot(want, [], on), want);
  // A button under it: just above it, with the gap.
  assert.deepEqual(freeSpot(want, [row(620, 300)], on), { left: 328, top: 620 - 60 - 6 });
  // Two rows with less than its height between them are passed over.
  assert.deepEqual(freeSpot(want, [row(620, 300), row(530, 300)], on), { left: 328, top: 530 - 66 });
  // The other edge, when that is nearer than up.
  assert.deepEqual(freeSpot(want, [row(100, 300, 390, 560)], on), { left: 12, top: 600 });
  // A control beside the column is not under it.
  assert.deepEqual(freeSpot(want, [row(600, 100, 300)], on), want);
  // Full: nowhere.
  assert.equal(freeSpot(want, [row(0, 0, 390, 700)], on), null);
});

test('a drag ends at the nearer edge, at the height it was dropped', () => {
  const box = { width: 1000, height: 800, size: 60, top: 0, bottom: 0 };
  assert.deepEqual(restFromDrop({ x: 100, y: 12 }, box), { side: 'left', y: 0 });
  assert.equal(restFromDrop({ x: 700, y: 5000 }, box).side, 'right');
  assert.equal(restFromDrop({ x: 700, y: 5000 }, box).y, 1);
  const mid = restFromDrop({ x: 480, y: 370 }, box);
  assert.equal(mid.side, 'right');
  assert.equal(placeFab(mid, box).top, 370);
  assert.equal(restFromDrop({ x: 0, y: 0 }, { width: 100, height: 60, size: 60, top: 36, bottom: 40 }).y, 1);
});

test('voice controls exist only where the browser has the parts', () => {
  assert.deepEqual(voiceSupport({}), { recognition: false, synthesis: false });
  assert.deepEqual(voiceSupport(null), { recognition: false, synthesis: false });
  assert.deepEqual(voiceSupport({ webkitSpeechRecognition: class {} }), { recognition: true, synthesis: false });
  assert.deepEqual(voiceSupport({ SpeechRecognition: class {}, speechSynthesis: {}, SpeechSynthesisUtterance: class {} }), { recognition: true, synthesis: true });
  assert.equal(voiceSupport({ speechSynthesis: {} }).synthesis, false);
});

test('the microphone level rises fast, falls slowly and stays between 0 and 1', () => {
  const silence = new Uint8Array(256).fill(128);
  const loud = Uint8Array.from({ length: 256 }, (_, i) => (i % 2 ? 250 : 6));
  assert.equal(micLevel(silence, 0), 0);
  const up = micLevel(loud, 0);
  assert.ok(up > 0.5 && up <= 1);
  const down = micLevel(silence, up);
  assert.ok(down < up && down > up * 0.7, 'falls slowly');
  assert.ok(micLevel(loud, 1) <= 1);
  assert.ok(micLevel(null, 0.5) < 0.5);
});

test('the line under the name says what Ghost is doing, in words that exist in four languages', () => {
  const lines = [
    statusLine('offline'), statusLine('error'), statusLine('listening'), statusLine('speaking'),
    statusLine('thinking', { phase: 'starting' }), statusLine('thinking', { phase: 'running' }),
    statusLine('needs-you', { waiting: 1 }), statusLine('needs-you', { waiting: 4 }), statusLine('asleep'),
    statusLine('idle', { phase: 'running' }), statusLine('idle', { phase: 'unopened' }),
  ];
  assert.equal(new Set(lines.map((l) => l.key)).size, lines.length, 'each case its own line');
  assert.deepEqual(statusLine('needs-you', { waiting: 4 }), { key: 'ghost_stNeeds', vars: { n: 4 } });
  for (const { key } of lines) assert.ok(strings[key], key);
  for (const action of QUICK_ACTIONS) { assert.ok(strings[action.label], action.label); assert.ok(strings[action.prompt], action.prompt); }
});

test('every string is there in English, Spanish, Portuguese and French, with the same values', () => {
  for (const [key, list] of Object.entries(strings)) {
    assert.equal(list.length, 4, key);
    const vars = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
    for (const text of list) {
      assert.ok(typeof text === 'string' && text.trim(), key);
      assert.equal(vars(text), vars(list[0]), key);
    }
  }
});
