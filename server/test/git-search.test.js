'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { assertMode } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');
const { compile, scan, rewrite } = require('../modules/git/search-core');
const { pathspecs } = require('../modules/git/search');

const box = createSandbox();
let api;
test.before(async () => { api = await box.boot(); });
test.after(() => box.cleanup());

const paths = (result) => result.files.map((f) => f.path).sort();
const spots = (file) => file.matches.map((m) => `${m.line}:${m.col}`);

test('matching: plain text, case, whole words and regular expressions', () => {
  const run = (text, spec, options) => scan(text, compile(spec), spec, options);
  assert.deepStrictEqual(run('a.b\naxb\n', { query: 'a.b' }).matches.map((m) => [m.line, m.col, m.len]), [[1, 1, 3]]);
  assert.strictEqual(run('Foo foo FOO', { query: 'foo' }).count, 3);
  assert.strictEqual(run('Foo foo FOO', { query: 'foo', matchCase: true }).count, 1);
  assert.strictEqual(run('cat concat cat.', { query: 'cat', word: true }).count, 2);
  assert.deepStrictEqual(run('x1 y22\r\nz333\r\n', { query: '\\d+$', regex: true }).matches.map((m) => [m.line, m.col]), [[1, 5], [2, 2]]);
  assert.strictEqual(run('aaa', { query: 'a*?', regex: true }).count, 0); // empty matches are not matches
  const long = run('x'.repeat(500) + 'needle' + 'y'.repeat(500), { query: 'needle' }).matches[0];
  assert.strictEqual(long.text.substr(long.at, long.len), 'needle');
  assert.ok(long.text.length <= 240);
  assert.deepStrictEqual(run('a a a a', { query: 'a' }, { limit: 2 }).matches.length, 2);
  assert.strictEqual(run('a a a a', { query: 'a' }, { limit: 2 }).count, 4);
  for (const query of ['', 'a\nb', '(', 'x'.repeat(1001)]) {
    assert.throws(() => compile({ query, regex: true }), (e) => e.invalid === true, JSON.stringify(query));
  }
});

test('replacing keeps line endings, expands groups only for expressions and honours exceptions', () => {
  const run = (text, spec, to, except) => rewrite(text, compile(spec), spec, to, new Set(except));
  assert.deepStrictEqual(run('one\r\ntwo one\r\n', { query: 'one' }, '1'), { text: '1\r\ntwo 1\r\n', count: 2 });
  assert.strictEqual(run('a b', { query: 'a' }, '$&$1').text, '$&$1 b'); // literal in a plain search
  assert.strictEqual(run('john smith', { query: '(\\w+) (\\w+)', regex: true }, '$2, $1 [$&] $$ $3').text, 'smith, john [john smith] $ $3');
  assert.strictEqual(run('2026-12', { query: '(?<y>\\d+)-(?<m>\\d+)', regex: true }, '$<m>/$<y>').text, '12/2026');
  assert.strictEqual(run('ab', { query: '(a)', regex: true }, '$12').text, 'a2b');
  assert.deepStrictEqual(run('x x\nx', { query: 'x' }, 'y', [1]), { text: 'y x\ny', count: 2 });
  const spec = { query: '(a)(b)?', regex: true };
  assert.strictEqual(scan('a', compile(spec), spec, { replacement: '[$2]' }).matches[0].to, '[]');
});

test('include patterns become pathspecs', () => {
  const repo = { fail: (status, message) => Object.assign(new Error(message), { status }) };
  assert.deepStrictEqual(pathspecs(repo, ''), []);
  assert.deepStrictEqual(pathspecs(repo, '*.js, src/lib/'), [':(glob)**/*.js', ':(glob)**/*.js/**', ':(glob)src/lib', ':(glob)src/lib/**']);
  assert.deepStrictEqual(pathspecs(repo, '!dist'), [':(glob)**', ':(exclude,glob)**/dist', ':(exclude,glob)**/dist/**']);
  for (const bad of ['../x', 'a/../../b', '!', 7]) assert.throws(() => pathspecs(repo, bad), { status: 400 }, String(bad));
});

test('search finds tracked and untracked files, and leaves ignored and binary ones out', async () => {
  const dir = box.repo('find', {
    '.gitignore': 'ignored/\n*.log\n', 'src/a.js': 'const needle = 1;\nneedle();\n', 'src/b.js': 'nothing\n',
    'docs/readme.md': 'A Needle here\n', 'bin.dat': Buffer.from([0, 1, 2, 110, 101, 101, 100, 108, 101])
  });
  box.write(dir, 'ignored/x.js', 'needle\n');
  box.write(dir, 'debug.log', 'needle\n');
  box.write(dir, 'new.txt', 'a needle\n');
  fs.symlinkSync(P.join(box.tmp, 'outside.txt'), P.join(dir, 'link.txt'));
  fs.writeFileSync(P.join(box.tmp, 'outside.txt'), 'needle outside\n');
  const ws = box.workspace(dir);

  const all = await api.send('search', { ws, query: 'needle' });
  assert.deepStrictEqual(paths(all), ['docs/readme.md', 'new.txt', 'src/a.js']);
  assert.strictEqual(all.matches, 4);
  assert.strictEqual(all.truncated, false);
  const a = all.files.find((f) => f.path === 'src/a.js');
  assert.deepStrictEqual(spots(a), ['1:7', '2:1']);
  assert.strictEqual(a.count, 2);
  assert.match(a.rev, /^[0-9a-f]{16}$/);
  assert.ok(!('to' in a.matches[0]));

  assert.deepStrictEqual(paths(await api.send('search', { ws, query: 'needle', matchCase: true })), ['new.txt', 'src/a.js']);
  assert.deepStrictEqual(paths(await api.send('search', { ws, query: 'n[e]+dle\\(', regex: true })), ['src/a.js']);
  assert.deepStrictEqual(paths(await api.send('search', { ws, query: 'needle', include: '*.md, src' })), ['docs/readme.md', 'src/a.js']);
  assert.deepStrictEqual(paths(await api.send('search', { ws, query: 'needle', include: '!src' })), ['docs/readme.md', 'new.txt']);
  assert.deepStrictEqual(paths(await api.send('search', { ws, query: 'no such thing' })), []);
  // Not ASCII: every file is read, with JavaScript's idea of case.
  box.write(dir, 'uni.txt', 'ÑANDÚ\n');
  assert.deepStrictEqual(paths(await api.send('search', { ws, query: 'ñandú' })), ['uni.txt']);

  const preview = await api.send('search', { ws, query: '(need)le', regex: true, replace: '$1ed', include: 'new.txt' });
  assert.strictEqual(preview.files[0].matches[0].to, 'needed');

  const bad = await api.post('search', { ws, query: '(', regex: true });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.invalidPattern, true);
  assert.strictEqual((await api.post('search', { ws, query: '' })).status, 400);
  assert.strictEqual((await api.post('search', { ws, query: 'x', include: '../..' })).status, 400);
  assert.strictEqual((await api.request('POST', '/git/search', { body: { ws, query: 'x' }, headers: { 'X-Ghostdev': '0' } })).status, 403);
});

test('search stops at its limits and says so', async () => {
  const files = {};
  for (let i = 0; i < 30; i += 1) files[`f${String(i).padStart(2, '0')}.txt`] = 'hit\n'.repeat(100);
  const dir = box.repo('many', files);
  const result = await api.send('search', { ws: box.workspace(dir), query: 'hit' });
  assert.strictEqual(result.truncated, true);
  assert.strictEqual(result.files.reduce((n, f) => n + f.matches.length, 0), 2000);
  assert.strictEqual(result.files.length, 20);
  assert.ok(result.files.every((f) => f.count === 100));
});

test('a pattern that never finishes is stopped', { timeout: 60000 }, async () => {
  const dir = box.repo('slow', { 'a.txt': `${'a'.repeat(40)}!\n`, 'b.txt': 'b\n' });
  const ws = box.workspace(dir);
  const started = Date.now();
  const result = await api.send('search', { ws, query: '^(a+)+$', regex: true });
  assert.strictEqual(result.timedOut, true);
  assert.strictEqual(result.truncated, true);
  assert.ok(Date.now() - started < 25000);
  // The server still answers meanwhile and afterwards.
  assert.deepStrictEqual(paths(await api.send('search', { ws, query: 'b' })), ['b.txt']);
});

test('replace rewrites the chosen files and matches only', async () => {
  const dir = box.repo('swap', { 'a.txt': 'old old\r\nkeep old\r\n', 'b.txt': 'old\n', 'c.txt': 'old\n', 'run.sh': '#!/bin/sh\necho old\n' });
  fs.chmodSync(P.join(dir, 'run.sh'), 0o755);
  const ws = box.workspace(dir);
  const found = await api.send('search', { ws, query: 'old', replace: 'new' });
  const rev = (path) => found.files.find((f) => f.path === path).rev;
  box.write(dir, 'c.txt', 'old and changed since\n');

  const missingHeader = await api.request('POST', '/git/replace', { body: { ws, query: 'old', replace: 'new', files: [{ path: 'b.txt', rev: rev('b.txt') }] }, headers: { 'X-Ghostdev': '' } });
  assert.strictEqual(missingHeader.status, 403);
  assert.strictEqual(box.read(dir, 'b.txt'), 'old\n');

  const result = await api.send('replace', {
    ws, query: 'old', replace: 'new',
    files: [{ path: 'a.txt', rev: rev('a.txt'), except: [1] }, { path: 'c.txt', rev: rev('c.txt') }, { path: 'run.sh', rev: rev('run.sh') }, { path: 'gone.txt', rev: 'x' }]
  });
  assert.deepStrictEqual(result.files, [{ path: 'a.txt', replaced: 2 }, { path: 'run.sh', replaced: 1 }]);
  assert.strictEqual(result.replaced, 3);
  assert.deepStrictEqual(result.skipped, [{ path: 'c.txt', reason: 'changed' }, { path: 'gone.txt', reason: 'missing' }]);
  assert.strictEqual(box.read(dir, 'a.txt'), 'new old\r\nkeep new\r\n');
  assert.strictEqual(box.read(dir, 'b.txt'), 'old\n'); // not asked for
  assert.strictEqual(box.read(dir, 'c.txt'), 'old and changed since\n');
  assert.strictEqual(box.read(dir, 'run.sh'), '#!/bin/sh\necho new\n');
  assertMode(P.join(dir, 'run.sh'), 0o755);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.ghostdev')), []);
  await new Promise((resolve) => setTimeout(resolve, 200)); // the change event is sent after a burst
  assert.ok(api.app.emitted.some((e) => e.type === 'git' && e.payload.ws === ws));
});

test('replace refuses what it should not touch', async () => {
  const dir = box.repo('guard', { 'a.txt': 'old\n' });
  fs.writeFileSync(P.join(box.tmp, 'secret.txt'), 'old\n');
  fs.symlinkSync(P.join(box.tmp, 'secret.txt'), P.join(dir, 'link.txt'));
  fs.symlinkSync(box.tmp, P.join(dir, 'up'));
  const ws = box.workspace(dir);
  const body = (files, extra = {}) => ({ ws, query: 'old', replace: 'new', files, ...extra });
  for (const path of ['../secret.txt', '/etc/passwd', '.git/config', 'up/secret.txt']) {
    assert.strictEqual((await api.post('replace', body([{ path, rev: 'x' }]))).status, 403, path);
  }
  const link = await api.send('replace', body([{ path: 'link.txt', rev: 'x' }]));
  assert.deepStrictEqual(link.skipped, [{ path: 'link.txt', reason: 'notFile' }]);
  assert.strictEqual(fs.readFileSync(P.join(box.tmp, 'secret.txt'), 'utf8'), 'old\n');
  assert.strictEqual((await api.post('replace', body([]))).status, 400);
  assert.strictEqual((await api.post('replace', body([{ path: 'a.txt' }]))).status, 400);
  assert.strictEqual((await api.post('replace', body([{ path: 'a.txt', rev: 'x', except: [-1] }]))).status, 400);
  assert.strictEqual((await api.post('replace', { ws, query: 'old', files: [{ path: 'a.txt', rev: 'x' }] })).status, 400);
  assert.strictEqual((await api.post('replace', body([{ path: 'a.txt', rev: 'x' }], { replace: 'a\nb' }))).status, 400);
  assert.strictEqual(box.read(dir, 'a.txt'), 'old\n');

  // Read-only mode of the file explorer also stops replacements.
  const readOnly = await box.boot();
  readOnly.app.cfg.filesRw = false;
  const refused = await readOnly.post('replace', body([{ path: 'a.txt', rev: 'x' }]));
  assert.strictEqual(refused.status, 403);
  assert.strictEqual(refused.body.code, 'files.readOnly');
});
