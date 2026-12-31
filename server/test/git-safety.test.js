'use strict';
// Hostile input: paths that try to leave the worktree, values that try to become git options.
const test = require('node:test');
const assert = require('node:assert');
const { gitPath, needsSymlinks, WIN, canSymlink } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');

const box = createSandbox();
let api, dir, ws, outside, canary;

test.before(async () => {
  api = await box.boot();
  outside = box.path('outside');
  box.write(outside, 'secret', 'TOP SECRET\n');
  canary = box.path('canary');
  dir = box.repo('victim', { 'a.txt': 'a\n', 'sub/b.txt': 'b\n' });
  if (canSymlink()) {
    fs.symlinkSync(outside, P.join(dir, 'out-dir'));
    fs.symlinkSync(P.join(outside, 'secret'), P.join(dir, 'out-file'));
    fs.symlinkSync('loop', P.join(dir, 'loop'));
  }
  box.write(dir, 'a.txt', 'changed\n');
  ws = box.workspace(dir, { base: 'main' });
});
test.after(() => box.cleanup());

const ESCAPES = ['..', '../outside/secret', 'sub/../../outside/secret', '/etc/passwd', `${P.sep}etc`, './a.txt', 'a//b', 'sub/./b.txt',
  '.git/config', '.GIT/HEAD', 'sub/.git/x', '.git', ...(canSymlink() ? ['out-dir/secret', 'loop/x'] : []), 'nul\0byte', '', 'x'.repeat(5000),
  // What only Windows reads as a way out: its other separator, a drive, a stream.
  ...(WIN ? ['..\\outside\\secret', 'sub\\..\\..\\outside\\secret', 'C:\\Windows\\win.ini', 'C:a.txt', 'a.txt::$DATA'] : [])];

const ROUTES = {
  diff: (path) => api.get('diff', { ws, path }),
  'diff staged': (path) => api.get('diff', { ws, path, staged: 1 }),
  'diff base': (path) => api.get('diff', { ws, path, base: 'main' }),
  'diff forced': (path) => api.get('diff', { ws, path, force: 1 }),
  file: (path) => api.get('file', { ws, path }),
  'file at HEAD': (path) => api.get('file', { ws, path, ref: 'HEAD' }),
  stage: (path) => api.post('stage', { ws, paths: [path] }),
  'stage with a good path': (path) => api.post('stage', { ws, paths: ['a.txt', path] }),
  unstage: (path) => api.post('unstage', { ws, paths: [path] }),
  discard: (path) => api.post('discard', { ws, paths: ['a.txt', path] }),
  'stage-hunk': (path) => api.post('stage-hunk', { ws, path, hunk: '@@ -1 +1 @@' }),
  'unstage-hunk': (path) => api.post('unstage-hunk', { ws, path, hunk: '@@ -1 +1 @@' }),
  'discard-hunk': (path) => api.post('discard-hunk', { ws, path, hunk: '@@ -1 +1 @@', id: '000000000000' })
};

for (const [name, call] of Object.entries(ROUTES)) {
  test(`${name}: paths cannot leave the worktree`, async () => {
    for (const path of ESCAPES) {
      const r = await call(path);
      assert.ok(r.status === 400 || r.status === 403, `${JSON.stringify(path.slice(0, 40))} -> ${r.status} ${JSON.stringify(r.body)}`);
      assert.ok(!r.buffer.includes('TOP SECRET'), path);
    }
    assert.strictEqual(box.read(outside, 'secret'), 'TOP SECRET\n');
    assert.strictEqual(box.read(dir, 'a.txt'), 'changed\n', 'one bad path rejects the whole request');
  });
}

test('a symlink that points outside is treated as a link, never followed', { skip: needsSymlinks() }, async () => {
  // The target of a link the way git stores it: with "/" on Windows too.
  assert.strictEqual(String(await api.fetch('file', { ws, path: 'out-file' })), gitPath(P.join(outside, 'secret')));
  const d = await api.fetch('diff', { ws, path: 'out-file' });
  assert.deepStrictEqual([d.newMode, d.hunks[0].lines[0].text], ['120000', gitPath(P.join(outside, 'secret'))]);
  await api.send('discard', { ws, paths: ['out-file', 'out-dir'] });
  assert.ok(!fs.existsSync(P.join(dir, 'out-file')) && !fs.existsSync(P.join(dir, 'out-dir')));
  assert.strictEqual(box.read(outside, 'secret'), 'TOP SECRET\n');
});

test('a tracked directory replaced by a link to outside', async () => {
  const repo = box.repo('swapped', { 'd/f': 'x\n' });
  fs.rmSync(P.join(repo, 'd'), { recursive: true });
  box.write(box.path('elsewhere'), 'f', 'outside content\n');
  fs.symlinkSync(box.path('elsewhere'), P.join(repo, 'd'));
  const id = box.workspace(repo);
  for (const r of [await api.get('file', { ws: id, path: 'd/f' }), await api.post('discard', { ws: id, paths: ['d/f'] })]) {
    assert.strictEqual(r.status, 403);
  }
  // Discarding the link brings the directory back without touching the link's target.
  await api.send('discard', { ws: id, paths: ['d'] });
  assert.strictEqual(box.read(repo, 'd/f'), 'x\n');
  assert.strictEqual(box.read(box.path('elsewhere'), 'f'), 'outside content\n');
});

test('refs and branch names cannot become options', async () => {
  const injections = [`--output=${canary}`, `--upload-pack=touch ${canary}`, '-o', '--all', '-f', `--exec=touch ${canary}`, 'HEAD:../x', 'main --x', 'a\nb', ''];
  for (const value of injections) {
    const statuses = [
      (await api.post('checkout', { ws, branch: value })).status,
      (await api.post('checkout', { ws, branch: value, create: true })).status,
      (await api.get('file', { ws, path: 'a.txt', ref: value || 'nothing' })).status,
      (await api.get('commit', { ws, sha: value })).status,
      (await api.get('diff', { ws, path: 'a.txt', commit: value || 'x' })).status
    ];
    if (value) statuses.push((await api.get('diff', { ws, path: 'a.txt', base: value })).status, (await api.get('diff', { ws, base: value })).status);
    for (const status of statuses) assert.ok(status === 400 || status === 404, `${JSON.stringify(value)} -> ${statuses}`);
  }
  for (const branch of ['a..b', 'x.lock', 'trailing/', 'sp ace', 'HEAD', '@{-1}', 'q?', 42, null]) {
    assert.strictEqual((await api.post('checkout', { ws, branch })).status, 400, String(branch));
  }
  assert.ok(!fs.existsSync(canary), 'nothing was executed or written');
  assert.strictEqual((await api.fetch('status', { ws })).branch, 'main');

  const hostile = await api.fetch('status', { ws: box.workspace(dir, { base: `--output=${canary}` }) });
  assert.deepStrictEqual([hostile.mergeBase, fs.existsSync(canary)], [null, false]);
  assert.strictEqual((await api.fetch('log', { ws, limit: `--output=${canary}`, skip: '--all' })).length, 1);
});

test('a branch whose name looks like an option is still pushed as a branch', async () => {
  const repo = box.repo('dash-branch');
  const bare = box.remote(repo);
  box.git(repo, 'update-ref', 'refs/heads/--mirror', 'HEAD');
  box.git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/--mirror');
  const id = box.workspace(repo);
  const result = await api.send('push', { ws: id, setUpstream: true });
  assert.strictEqual(result.branch, '--mirror');
  assert.ok(box.git(bare, 'for-each-ref', '--format=%(refname)').includes('refs/heads/--mirror'));
});

test('request guards', async () => {
  const noHeader = await api.request('POST', '/git/stage', { body: { ws, all: true }, headers: { 'X-Ghostdev': '0' } });
  assert.strictEqual(noHeader.status, 403);
  assert.strictEqual((await api.request('POST', '/git/stage', { raw: '[1]' })).status, 400);
  assert.strictEqual((await api.request('POST', '/git/stage', { raw: '{' })).status, 400);
  assert.strictEqual((await api.request('POST', '/git/stage', { raw: `{"ws":"${'x'.repeat(2 << 20)}"}` })).status, 413);
  assert.strictEqual((await api.post('stage', { ws: { toString: 'no' }, all: true })).status, 400);
  assert.strictEqual((await api.post('stage', { ws, paths: Array(10001).fill('a.txt') })).status, 400);
});
