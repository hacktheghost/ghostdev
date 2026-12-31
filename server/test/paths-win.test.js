'use strict';
// The Windows rules of lib/paths.js and renameRetry, with made-up inputs: none of this ran on Windows.
const test = require('node:test');
const assert = require('node:assert');
const P = require('path');
const { cleanRel, inside, safeName } = require('../lib/paths');
const { renameRetry, renameRetrySync } = require('../lib/util');

const WIN = { platform: 'win32' };
const LINUX = { platform: 'linux' };
const badPath = (e) => e.status === 400 && e.extra.code === 'fs.badPath';
const badName = (e) => e.status === 400 && e.extra.code === 'fs.badName';

test('cleanRel on win32 refuses separators, drives, streams, devices and trailing dots', () => {
  const refused = ['..\\..\\x', 'a/..\\b', 'C:x', 'C:\\Windows', 'file.txt:stream', 'file.txt::$DATA', 'nul', 'NUL.txt', 'a/Com1/b',
    'docs/LPT9.log', 'aux', 'x/PRN', 'CONIN$', 'conout$', 'CON .txt', 'NUL   .log', 'COM1 .json', 'COM\u00b9', 'LPT\u00b2.txt',
    'dir/foo*bar', 'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a\x01b', 'a\tb', 'a\x1fb',
    'dir./x', 'x/name ', 'x/name.', '\\\\server\\share', 'a\0b'];
  for (const rel of refused) assert.throws(() => cleanRel(rel, WIN), badPath, JSON.stringify(rel));
});

test('cleanRel on win32 accepts ordinary paths and still normalises them', () => {
  const same = [['', ''], ['/', ''], ['a/b', 'a/b'], ['/a//b/', 'a/b'], ['a/./b', 'a/b'], ['a/../b', 'b'], ['../../x', 'x'],
    ['.git/config', '.git/config'], ['src/console.js', 'src/console.js'], ['nulls/com10/lpt0', 'nulls/com10/lpt0'],
    ['a b/c.d.e', 'a b/c.d.e'], ['.env', '.env'], [null, ''], [undefined, '']];
  for (const [rel, want] of same) {
    assert.strictEqual(cleanRel(rel, WIN), want, JSON.stringify(rel));
    assert.strictEqual(cleanRel(rel, LINUX), want, JSON.stringify(rel));
  }
});

test('cleanRel on posix keeps taking what is an ordinary name there', () => {
  for (const rel of ['a\\b', 'C:x', 'file.txt:stream', 'nul', 'NUL.txt', 'CON .txt', 'COM\u00b9', 'dir/foo*bar', 'a"b', 'a?b', 'dir./x', 'name ']) {
    assert.strictEqual(cleanRel(rel, LINUX), rel);
  }
  assert.strictEqual(cleanRel('a/..\\b', LINUX), 'a/..\\b');
  assert.throws(() => cleanRel('a\0b', LINUX), badPath);
});

test('inside on win32 ignores case, the drive letter\'s case and the slash', () => {
  const yes = [['C:\\Users\\x', 'c:\\Users\\X'], ['C:\\Users\\x', 'c:\\users\\x\\Docs\\a.txt'], ['C:\\root\\', 'c:\\Root\\Sub'],
    ['C:\\root', 'C:/Root/Sub'], ['C:\\', 'c:\\anything'], ['\\\\Server\\Share', '\\\\server\\share\\dir'],
    ['C:\\Users\\x', '\\\\?\\C:\\Users\\x\\a.txt'], ['\\\\?\\C:\\Users\\x', 'C:\\Users\\x\\a.txt'],
    ['\\\\server\\share', '\\\\?\\UNC\\server\\share\\a.txt'], ['\\\\server\\share\\', '\\\\server\\share'],
    ['C:\\Users\\x\\', 'C:\\Users\\x'], ['C:\\Users\\\\x', 'C:\\Users\\x\\a.txt']];
  const no = [['C:\\Users\\x', 'C:\\Users\\xy'], ['C:\\Users\\x', 'D:\\Users\\x'], ['C:\\Users\\x', 'C:\\Users'],
    ['C:\\root\\', 'C:\\rootkit\\a'], ['C:\\Users\\x', 'C:\\Users\\x\\..\\y'], ['\\\\?\\C:\\Users\\x', 'C:\\Users\\xy']];
  for (const [root, abs] of yes) assert.strictEqual(inside(root, abs, WIN), true, `${abs} in ${root}`);
  for (const [root, abs] of no) assert.strictEqual(inside(root, abs, WIN), false, `${abs} in ${root}`);
  // What Node's own win32 path functions say about the same pairs (without \\?\ prefixes, which path.win32 leaves literal).
  const plain = ([r, a]) => !r.startsWith('\\\\?\\') && !a.startsWith('\\\\?\\');
  for (const [root, abs] of yes.concat(no).filter(plain)) {
    const rel = P.win32.relative(root, abs);
    assert.strictEqual(inside(root, abs, WIN), !rel.startsWith('..') && !P.win32.isAbsolute(rel), `${abs} in ${root} (path.win32)`);
  }
});

test('inside on posix is exact', () => {
  assert.strictEqual(inside('/home/x', '/home/x', LINUX), true);
  assert.strictEqual(inside('/home/x/', '/home/x', LINUX), true);
  assert.strictEqual(inside('/home/x', '/home/x/a', LINUX), true);
  assert.strictEqual(inside('/', '/etc', LINUX), true);
  assert.strictEqual(inside('/home/x', '/home/X/a', LINUX), false);
  assert.strictEqual(inside('/home/x', '/home/xy', LINUX), false);
  assert.strictEqual(inside('/home/x', '/home/x/../y', LINUX), false);
});

test('safeName on win32 has the rules of one path segment', () => {
  for (const name of ['nul', 'NUL.txt', 'com1', 'CON .txt', 'NUL   .log', 'COM1 .json', 'COM\u00b9', 'LPT\u00b2.txt', 'LPT\u00b3 .txt',
    'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a*b', 'a\x01b', 'a\tb', 'a\x1fb', 'a:b', 'C:', 'name.', 'a\\b', 'a/b', '..', '.', '', '   ', 'x\0']) {
    assert.throws(() => safeName(name, WIN), badName, JSON.stringify(name));
  }
  for (const name of ['notes.txt', '.env', 'console.log', 'com10', 'a b', '  padded  ']) assert.strictEqual(safeName(name, WIN), name.trim());
  for (const name of ['nul', 'NUL.txt', 'CON .txt', 'COM\u00b9', 'a"b', 'a*b', 'a:b', 'name.']) assert.strictEqual(safeName(name, LINUX), name);
  assert.throws(() => safeName('a\\b', LINUX), badName);
});

const failing = (codes) => {
  const calls = [];
  const rename = (from, to) => {
    calls.push([from, to]);
    const code = codes[calls.length - 1];
    if (code) throw Object.assign(new Error(code), { code });
  };
  return { calls, rename, asyncRename: async (from, to) => rename(from, to) };
};

test('renameRetry tries again on win32 while the file is busy, for about a second', async () => {
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };
  const busy = failing(['EPERM', 'EBUSY', 'EACCES']);
  await renameRetry('a', 'b', { platform: 'win32', rename: busy.asyncRename, wait });
  assert.deepStrictEqual(busy.calls, [['a', 'b'], ['a', 'b'], ['a', 'b'], ['a', 'b']]);
  assert.strictEqual(waits.length, 3);

  const stuck = failing(new Array(20).fill('EBUSY'));
  waits.length = 0;
  await assert.rejects(renameRetry('a', 'b', { platform: 'win32', rename: stuck.asyncRename, wait }), { code: 'EBUSY' });
  assert.strictEqual(stuck.calls.length, 11, 'the first attempt and ten more');
  const total = waits.reduce((a, b) => a + b, 0);
  assert.ok(total >= 800 && total <= 1200, `waited ${total} ms`);

  const other = failing(['ENOENT']);
  await assert.rejects(renameRetry('a', 'b', { platform: 'win32', rename: other.asyncRename, wait }), { code: 'ENOENT' });
  assert.strictEqual(other.calls.length, 1, 'other errors are not retried');
});

test('renameRetry makes a single attempt elsewhere', async () => {
  const busy = failing(['EPERM']);
  await assert.rejects(renameRetry('a', 'b', { platform: 'linux', rename: busy.asyncRename }), { code: 'EPERM' });
  assert.strictEqual(busy.calls.length, 1);
  const sync = failing(['EBUSY']);
  assert.throws(() => renameRetrySync('a', 'b', { platform: 'linux', rename: sync.rename }), { code: 'EBUSY' });
  assert.strictEqual(sync.calls.length, 1);
});

test('renameRetrySync retries on win32 too', () => {
  const busy = failing(['EPERM', 'EBUSY']);
  renameRetrySync('a', 'b', { platform: 'win32', rename: busy.rename });
  assert.strictEqual(busy.calls.length, 3);
});
