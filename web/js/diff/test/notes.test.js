import test from 'node:test';
import assert from 'node:assert/strict';
import { anchorNote, formatNotes, location, sanitize } from '../notes.js';
import { highlight, langOf } from '../highlight.js';

const labels = { intro: 'Review notes on your changes:', removed: 'removed lines', commit: 'in commit {sha}' };

test('sanitize removes characters a terminal would act on', () => {
  assert.equal(sanitize('a\r\nb\rc\td\x1b[31me\x03\x7f'), 'a\nb\nc  d[31me');
});

test('formatNotes writes one block per note, sorted by file and line', () => {
  const notes = [
    { path: 'src/db.ts', side: 'old', start: 7, end: 7, lines: [{ t: 'del', text: 'db.connect()' }], text: 'Why was this removed?', created: 1 },
    { path: 'src/auth/login.ts', side: 'new', start: 42, end: 43, lines: [{ t: 'add', text: 'const user = await find(email)\r' }, { t: 'ctx', text: 'if (!user) return null' }], text: '  Handle unverified accounts.  ', created: 2 },
  ];
  assert.equal(formatNotes(notes, labels), [
    'Review notes on your changes:',
    '',
    'src/auth/login.ts:42-43',
    '> +const user = await find(email)',
    '>  if (!user) return null',
    'Handle unverified accounts.',
    '',
    'src/db.ts:7 (removed lines)',
    '> -db.connect()',
    'Why was this removed?',
  ].join('\n'));
});

test('long quotes are shortened', () => {
  const lines = Array.from({ length: 9 }, (_, i) => ({ t: 'add', text: String(i) + 'x'.repeat(200) }));
  const out = formatNotes([{ path: 'a', side: 'new', start: 1, end: 9, lines, text: 'n', created: 0 }], labels).split('\n');
  assert.equal(out.filter((l) => l.startsWith('> ')).length, 5);
  assert.ok(out[3].endsWith('…'));
  assert.ok(out[3].length < 130);
  assert.equal(out[7], '> …');
});

test('location names the commit for notes on history', () => {
  assert.equal(location({ path: 'a', start: 3, end: 3, side: 'new', commit: '0123456789' }, labels), 'a:3 (in commit 0123456)');
});

const diff = (from, texts, t = 'add') => texts.map((text, i) => ({ t, new: from + i, old: t === 'ctx' ? from + i : null, text }));

test('anchorNote follows lines that moved', () => {
  const note = { side: 'new', start: 10, end: 11, lines: [{ t: 'add', text: 'alpha' }, { t: 'add', text: 'beta  ' }] };
  assert.deepEqual(anchorNote(note, diff(10, ['alpha', 'beta'])), { start: 10, end: 11, state: 'ok' });
  assert.deepEqual(anchorNote(note, diff(20, ['alpha', 'beta'])), { start: 20, end: 21, state: 'moved' });
  assert.equal(anchorNote(note, diff(10, ['alpha', 'gamma'])).state, 'outdated');
  assert.equal(anchorNote(note, diff(200, ['other'])).state, 'away');
});

test('anchorNote on removed lines uses old numbers', () => {
  const note = { side: 'old', start: 5, end: 5, lines: [{ t: 'del', text: 'gone' }] };
  assert.equal(anchorNote(note, [{ t: 'del', old: 5, new: null, text: 'gone' }]).state, 'ok');
  assert.equal(anchorNote(note, [{ t: 'add', old: null, new: 5, text: 'gone' }]).state, 'away');
});

test('highlight colours comments, strings, numbers and keywords', () => {
  const classes = (text, lang, inBlock) => highlight(text, lang, inBlock).spans.map(([a, b, c]) => c + ':' + text.slice(a, b));
  assert.deepEqual(classes('const a = "x"; // note', 'js'), ['k:const', 's:"x"', 'c:// note']);
  assert.deepEqual(classes('if (x === null) return 0x1F;', 'js'), ['k:if', 'n:null', 'k:return', 'n:0x1F']);
  assert.deepEqual(classes('obj.default = { type: 1 }', 'js'), ['n:1']);
  assert.deepEqual(classes("it's a // comment", 'js'), ['c:// comment']);
  assert.deepEqual(classes('url = "http://x" # why', 'py'), ['s:"http://x"', 'c:# why']);
  assert.deepEqual(classes('echo ${#arr[@]} # count', 'sh'), ['c:# count']);
  assert.deepEqual(classes('color: #3de3a0; margin: 4px;', 'css'), ['n:#3de3a0', 'n:4px']);
  assert.deepEqual(classes('* { box-sizing: border-box; }', 'css'), []);
  assert.deepEqual(classes('  * factor;', 'js'), []);
  assert.deepEqual(classes('"name": "ghost", "n": 2', 'json'), ['p:"name"', 's:"ghost"', 'p:"n"', 'n:2']);
  assert.deepEqual(classes('fn f<\'a>(x: &\'a str) {}', 'rust'), ['k:fn']);
  assert.deepEqual(classes('key: value # c', 'yaml'), ['p:key', 'c:# c']);
});

test('highlight carries block comments between lines', () => {
  const first = highlight('let a; /* start', 'js');
  assert.equal(first.block, true);
  const second = highlight('still here */ let b', 'js', true);
  assert.deepEqual(second.spans.map((s) => s[2]), ['c', 'k']);
  assert.equal(second.block, false);
});

test('langOf maps file names', () => {
  assert.equal(langOf('a/b/c.tsx'), 'js');
  assert.equal(langOf('Dockerfile'), 'sh');
  assert.equal(langOf('.env.local'), 'sh');
  assert.equal(langOf('x.unknownext'), null);
  assert.equal(langOf('noext'), null);
});
