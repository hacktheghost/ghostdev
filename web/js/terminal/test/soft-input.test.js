// What phone keyboards do to a text field, and what the terminal must get of it: the text the
// field ends up with, once. The sequences are those Gboard and iOS are documented to produce
// (Input Events, UI Events; xterm.js issues on Android input); a device may differ.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const js = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (path) => import('data:text/javascript,' + encodeURIComponent(readFileSync(join(js, path), 'utf8')));
const { createSoftInput, edit } = await load('terminal/soft-input.js');
const { createModifiers, encode, DOUBLE_TAP_MS } = await load('terminal/modifiers.js');

// A field and a program's line that takes text and Backspace.
function rig(mods = null) {
  let value = '';
  const sent = [], pasted = [];
  const soft = createSoftInput({ type: (data) => sent.push(mods?.held() ? mods.apply(data) : data), paste: (text) => pasted.push(text) });
  // One edit of the field: [inputType, its new value].
  const put = (inputType, next) => { soft.beforeInput({ inputType, value }); if (next !== value) { value = next; soft.input({ inputType, value }); } };
  const line = () => sent.join('').split('').reduce((text, ch) => (ch === '\x7f' ? [...text].slice(0, -1).join('') : text + ch), '');
  return { put, sent, pasted, line, soft, value: () => value, clear: () => { value = ''; } };
}
const compose = (r, ...values) => { for (const v of values) r.put('insertCompositionText', v); };

test('Gboard composing a word: each letter goes out as it is typed, once', () => {
  const r = rig();
  compose(r, 'g', 'gi', 'git');
  assert.deepEqual(r.sent, ['g', 'i', 't']);
  compose(r, 'git'); // the composition is committed as it stands
  r.put('insertText', 'git ');
  compose(r, 'git s', 'git st');
  assert.equal(r.line(), 'git st');
  assert.equal(r.sent.join(''), 'git st');
});

test('a prediction replaces the word being composed', () => {
  const r = rig();
  compose(r, 't', 'te', 'teh', 'the');
  r.put('insertText', 'the ');
  assert.equal(r.line(), 'the ');
  assert.equal(r.sent.join(''), 'teh\x7f\x7fhe ');
});

test('swiping: whole words, with the space the keyboard adds, and a rejected guess', () => {
  const r = rig();
  compose(r, 'commit');
  compose(r, 'commit', 'commit');
  r.put('insertText', 'commit ');
  compose(r, 'commit changed');
  compose(r, 'commit changes');
  assert.equal(r.line(), 'commit changes');
});

test('Gboard takes a finished word up again after a Backspace', () => {
  const r = rig();
  compose(r, 'hola');
  r.put('insertText', 'hola ');
  r.put('deleteContentBackward', 'hola');
  compose(r, 'hol', 'hole', 'holes');
  assert.equal(r.line(), 'holes');
});

test('iOS: letters, autocorrection on space, double space, a swiped word', () => {
  const r = rig();
  for (const v of ['h', 'hl', 'hla']) r.put('insertText', v);
  r.put('insertReplacementText', 'hola');
  r.put('insertText', 'hola ');
  r.put('insertText', 'hola. ');
  r.put('insertText', 'hola. mundo');
  assert.equal(r.line(), 'hola. mundo');
});

test('the caret moved inside the field (sliding on the space bar)', () => {
  const r = rig();
  r.put('insertText', 'helo');
  r.put('insertText', 'hello');
  assert.equal(r.line(), 'hello');
});

test('accents, emoji and deleting them are whole characters', () => {
  const r = rig();
  compose(r, 'a', 'á');
  r.put('insertText', 'á👻');
  r.put('insertText', 'á👻👽');
  r.put('deleteContentBackward', 'á👻');
  assert.equal(r.line(), 'á👻');
  assert.deepEqual(edit('👻', '👽'), { del: 1, text: '👽' });
});

test('Backspace with nothing left in the field still reaches the program', () => {
  const r = rig();
  r.put('deleteContentBackward', '');
  assert.deepEqual(r.sent, ['\x7f']);
});

test('after another key, a correction does not delete across it; a Backspace does', () => {
  const r = rig();
  compose(r, 'teh');
  r.soft.barrier(r.value()); // an arrow from the bar
  r.sent.length = 0;
  compose(r, 'the ');
  assert.deepEqual(r.sent, [' '], 'only what is new');
  r.put('deleteContentBackward', 'the');
  r.put('deleteContentBackward', 'th');
  assert.deepEqual(r.sent, [' ', '\x7f', '\x7f']);
});

test('xterm empties the field on Enter: the next line starts clean', () => {
  const r = rig();
  compose(r, 'ls');
  r.soft.barrier(r.value());
  r.clear();
  r.sent.length = 0;
  compose(r, 'p', 'pw', 'pwd');
  assert.deepEqual(r.sent, ['p', 'w', 'd']);
});

test('line breaks: Enter as an edit is Enter; text with breaks is pasted; a paste is xterm\'s', () => {
  const r = rig();
  r.put('insertLineBreak', '\n');
  r.put('insertText', '\na\nb');
  assert.deepEqual(r.sent, ['\r']);
  assert.deepEqual(r.pasted, ['a\nb']);
  r.put('insertFromPaste', '\na\nbzzz');
  assert.deepEqual(r.sent, ['\r']);
  r.put('insertText', '\na\nbzzz!');
  assert.deepEqual(r.sent, ['\r', '!']);
});

test('a held Ctrl takes the first letter of a composition, once, whatever the keyboard does next', () => {
  let t = 0;
  const mods = createModifiers({ now: () => t });
  const r = rig(mods);
  mods.tap('ctrl');
  compose(r, 'c');
  assert.deepEqual(r.sent, ['\x03']);
  r.soft.barrier(r.value());
  compose(r, 'cl', 'cls');
  assert.deepEqual(r.sent, ['\x03', 'l', 's']);
});

test('one tap holds for a key, a double tap locks, a tap lets go', () => {
  let t = 1000;
  const seen = [];
  const mods = createModifiers({ now: () => t, onChange: (name, state) => seen.push(`${name} ${state}`) });
  mods.tap('ctrl');
  assert.equal(mods.apply('a'), '\x01');
  assert.equal(mods.apply('a'), 'a');
  t += 1000; mods.tap('ctrl'); t += DOUBLE_TAP_MS - 1; mods.tap('ctrl');
  assert.equal(mods.apply('a') + mods.apply('b'), '\x01\x02');
  mods.tap('ctrl');
  assert.equal(mods.held(), false);
  mods.tap('ctrl'); t += DOUBLE_TAP_MS; mods.tap('ctrl');
  assert.equal(mods.held(), false, 'a slow second tap undoes the first');
  mods.tap('alt'); mods.tap('ctrl');
  assert.equal(mods.apply('x'), '\x1b\x18');
  assert.deepEqual(seen.slice(0, 2), ['ctrl once', 'ctrl off']);
});

test('modifiers on the other keys, as xterm encodes them; a word is not touched', () => {
  assert.equal(encode('\x1b[A', { alt: true }), '\x1b[1;3A');
  assert.equal(encode('\x1bOC', { ctrl: true }), '\x1b[1;5C');
  assert.equal(encode('\x1b[5~', { ctrl: true, alt: true }), '\x1b[5;7~');
  assert.equal(encode('\r', { alt: true }), '\x1b\r');
  assert.equal(encode('\x7f', { ctrl: true }), '\b');
  assert.equal(encode(' ', { ctrl: true }), '\0');
  assert.equal(encode('ñ', { ctrl: true }), 'ñ');
  assert.equal(encode('hello', { ctrl: true }), 'hello');
});
