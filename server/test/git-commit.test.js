'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { WIN } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { once } = require('events');
const { createSandbox } = require('./helpers/git-harness');

const box = createSandbox();
let api;
test.before(async () => { api = await box.boot(); });
test.after(() => box.cleanup());

const lastMessage = (dir) => box.git(dir, 'log', '-1', '--format=%B').replace(/\n+$/, '');
const subjects = (dir) => box.git(dir, 'log', '--format=%s').trim().split('\n');

// A repository with a staged change, ready to commit.
function staged(name, extra) {
  const dir = box.repo(name);
  box.write(dir, 'a.txt', 'changed\n');
  box.git(dir, 'add', '-A');
  return { dir, ws: box.workspace(dir, extra) };
}

test('commit keeps the message as written and reports what it did', async () => {
  const { dir, ws } = staged('commit');
  const message = 'fix: ünïcode "quoted" subject\n\n# not a comment\n- body\n\nTrailer: yes';
  const event = once(api.app.bus, 'git');
  const result = await api.send('commit', { ws, message: `\n${message}\n\n\n` });
  assert.deepStrictEqual(await event, [{ ws }]);
  assert.strictEqual(lastMessage(dir), message);
  assert.strictEqual(result.commit, box.git(dir, 'rev-parse', 'HEAD').trim());
  assert.deepStrictEqual([result.summary, result.files, result.insertions, result.deletions], ['fix: ünïcode "quoted" subject', 1, 1, 3]);
});

test('commit needs a message and something staged', async () => {
  const dir = box.repo('empty');
  const ws = box.workspace(dir);
  for (const message of [undefined, '', '  \n ', 5, 'x'.repeat(70000), 'nul\0']) {
    assert.strictEqual((await api.post('commit', { ws, message })).status, 400);
  }
  box.write(dir, 'untracked', 'u');
  const nothing = await api.post('commit', { ws, message: 'm' });
  assert.deepStrictEqual([nothing.status, nothing.body.nothingStaged], [409, true]);
});

test('amend rewrites the last commit, with or without new changes', async () => {
  const { dir, ws } = staged('amend');
  await api.send('commit', { ws, message: 'second' });
  await api.send('commit', { ws, message: 'second, reworded', amend: true });
  assert.deepStrictEqual(subjects(dir), ['second, reworded', 'initial']);
  const unborn = box.workspace(box.repo('unborn', null));
  const r = await api.post('commit', { ws: unborn, message: 'm', amend: true });
  assert.strictEqual(r.status, 409);
});

test('the first commit of a repository', async () => {
  const dir = box.repo('first', null);
  box.write(dir, 'f', '1\n2\n');
  box.git(dir, 'add', 'f');
  const result = await api.send('commit', { ws: box.workspace(dir), message: 'root' });
  assert.deepStrictEqual([result.files, result.insertions], [1, 2]);
});

test('hooks: output is returned, noVerify skips them', async () => {
  const { dir, ws } = staged('hooks');
  box.hook(dir, 'pre-commit', 'echo "lint: 2 problems"; printf "\\033[31mred\\033[0m\\n" >&2; exit 1');
  const r = await api.post('commit', { ws, message: 'm' });
  assert.strictEqual(r.status, 422);
  assert.strictEqual(r.body.hookOutput, 'lint: 2 problems\nred');
  assert.match(r.body.error, /hook/);
  await api.send('commit', { ws, message: 'skipped', noVerify: true });
  assert.deepStrictEqual(subjects(dir), ['skipped', 'initial']);

  fs.rmSync(P.join(dir, '.git/hooks/pre-commit'));
  box.hook(dir, 'commit-msg', 'echo "missing ticket number"; exit 3');
  box.write(dir, 'a.txt', 'again\n');
  box.git(dir, 'add', '-A');
  assert.strictEqual((await api.post('commit', { ws, message: 'm' })).body.hookOutput, 'missing ticket number');
});

test('hooks do not see the server secrets and may leave processes behind', async () => {
  const other = await box.boot({ GHOSTDEV_BASIC_AUTH: 'u:secret', GHOSTDEV_TELEGRAM_TOKEN: 't', GHOSTDEV_PROXMOX_TOKEN_SECRET: 's' });
  const { dir, ws } = staged('hook-env');
  box.hook(dir, 'pre-commit', 'env | grep -c -E "^GHOSTDEV_(BASIC_AUTH|TELEGRAM_TOKEN|PROXMOX_TOKEN_SECRET)=" > secrets.count\n' +
    'sleep 30 &\necho $! > sleeper.pid');
  const started = Date.now();
  await other.send('commit', { ws, message: 'm' });
  const elapsed = Date.now() - started;
  // The number a hook prints under Git Bash is that shell's own, not a Windows process id: the
  // sleeper is left to end by itself there.
  if (!WIN) process.kill(Number(box.read(dir, 'sleeper.pid')));
  assert.ok(elapsed < 10000, 'a background child of a hook must not hang the request');
  assert.strictEqual(box.read(dir, 'secrets.count').trim(), '0');
});

test('hooks, gh and claude are looked up on the login PATH when the server provides it', async () => {
  const tools = box.path('login-tools');
  fs.mkdirSync(tools);
  fs.writeFileSync(P.join(tools, 'project-linter'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { dir, ws } = staged('login-path');
  box.hook(dir, 'pre-commit', 'exec project-linter');
  assert.strictEqual((await api.post('commit', { ws, message: 'm' })).status, 422);
  const other = await box.boot({}, { resolvePath: async () => `${tools}${P.delimiter}${process.env.PATH}` });
  await other.send('commit', { ws, message: 'm' });
});

test('missing author identity says what to configure', async () => {
  const bare = box.path('no-identity-config');
  fs.writeFileSync(bare, '[user]\nuseConfigOnly = true\n');
  const other = await box.boot({ GIT_CONFIG_GLOBAL: bare });
  const { ws } = staged('identity');
  const r = await other.post('commit', { ws, message: 'm' });
  assert.deepStrictEqual([r.status, r.body.identity], [422, true]);
  assert.match(r.body.error, /git config --global user\.name/);
});

test('commit signing is honoured and a failing signer is reported', async () => {
  const { dir, ws } = staged('signing');
  const signer = P.join(box.bin, 'fake-gpg');
  fs.writeFileSync(signer, '#!/bin/sh\ncat >/dev/null\nif [ -f "$0.broken" ]; then echo "gpg: signing failed: No agent" >&2; exit 2; fi\n' +
    'echo "[GNUPG:] SIG_CREATED " >&2\nprintf -- "-----BEGIN PGP SIGNATURE-----\\nfake\\n-----END PGP SIGNATURE-----\\n"\n', { mode: 0o755 });
  box.git(dir, 'config', 'commit.gpgsign', 'true');
  box.git(dir, 'config', 'gpg.program', signer);
  fs.writeFileSync(`${signer}.broken`, '');
  const r = await api.post('commit', { ws, message: 'm' });
  assert.deepStrictEqual([r.status, r.body.signing], [422, true]);
  fs.rmSync(`${signer}.broken`);
  await api.send('commit', { ws, message: 'signed' });
  assert.match(box.git(dir, 'cat-file', 'commit', 'HEAD'), /gpgsig -----BEGIN PGP SIGNATURE-----/);
});

test('a leftover index.lock is reported and left alone', async () => {
  const { dir, ws } = staged('locked');
  const lock = P.join(dir, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  box.write(dir, 'b', 'b');
  for (const [route, body] of [['commit', { message: 'm' }], ['stage', { paths: ['b'] }], ['unstage', { all: true }]]) {
    const r = await api.post(route, { ws, ...body });
    assert.deepStrictEqual([r.status, r.body.locked], [409, true], `${route}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, /index\.lock/);
  }
  assert.strictEqual((await api.get('status', { ws })).status, 200, 'reading still works');
  assert.ok(fs.existsSync(lock));
});

test('mutations on one worktree are serialised', async () => {
  const dir = box.repo('busy');
  const paths = Array.from({ length: 25 }, (_, i) => `file${i}`);
  for (const path of paths) box.write(dir, path, path);
  const ws = box.workspace(dir);
  const results = await Promise.all(paths.map((path) => api.post('stage', { ws, paths: [path] })));
  assert.deepStrictEqual(results.map((r) => r.status), paths.map(() => 200));
  assert.strictEqual((await api.fetch('status', { ws })).files.filter((f) => f.staged).length, 25);
});

test('checkout: create, switch, remote branches and branches list', async () => {
  const dir = box.repo('co');
  const bare = box.remote(dir);
  const other = box.clone(bare, 'co-other');
  box.git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/theirs');
  box.git(dir, 'fetch', '-q');
  const wt = box.path('co-worktree');
  box.git(dir, 'worktree', 'add', '-q', '-b', 'taken', wt);
  const ws = box.workspace(dir, { base: 'origin/main' });

  assert.strictEqual((await api.send('checkout', { ws, branch: 'topic', create: true })).branch, 'topic');
  assert.strictEqual((await api.send('checkout', { ws, branch: 'main' })).branch, 'main');
  assert.strictEqual((await api.send('checkout', { ws, branch: 'origin/theirs' })).branch, 'theirs');
  assert.strictEqual(box.git(dir, 'rev-parse', '--abbrev-ref', 'theirs@{upstream}').trim(), 'origin/theirs');
  await api.send('checkout', { ws, branch: 'main' });
  assert.strictEqual((await api.send('checkout', { ws, branch: 'origin/theirs' })).branch, 'theirs', 'reuses the local branch');

  const list = await api.fetch('branches', { ws });
  assert.deepStrictEqual([list.current, list.base], ['theirs', 'origin/main']);
  assert.deepStrictEqual([...list.branches].sort(), ['main', 'taken', 'theirs', 'topic']);
  assert.deepStrictEqual([...list.remotes].sort(), ['origin/main', 'origin/theirs']);
  assert.deepStrictEqual(list.upstreams, { main: 'origin/main', theirs: 'origin/theirs' });
  assert.deepStrictEqual(list.checkedOut, { taken: wt });

  const taken = await api.post('checkout', { ws, branch: 'taken' });
  assert.deepStrictEqual([taken.status, taken.body.checkedOutAt], [409, wt]);
  assert.strictEqual((await api.post('checkout', { ws, branch: 'nope' })).status, 404);
  assert.strictEqual((await api.post('checkout', { ws, branch: 'main', create: true })).status, 409);
});

test('checkout refuses to overwrite local changes', async () => {
  const dir = box.repo('co-dirty');
  box.git(dir, 'checkout', '-q', '-b', 'other');
  box.write(dir, 'a.txt', 'other\n');
  box.commitAll(dir, 'other');
  box.git(dir, 'checkout', '-q', 'main');
  box.write(dir, 'a.txt', 'local edit\n');
  const ws = box.workspace(dir);
  const r = await api.post('checkout', { ws, branch: 'other' });
  assert.deepStrictEqual([r.status, r.body.dirty], [409, true]);
  assert.strictEqual(box.read(dir, 'a.txt'), 'local edit\n');
});

// main and feature both change f (conflicting) unless `clean`.
function diverged(name, { clean = false } = {}) {
  const dir = box.repo(name, { f: 'base\n' });
  box.git(dir, 'checkout', '-q', '-b', 'feature');
  box.write(dir, clean ? 'mine' : 'f', 'feature\n');
  box.commitAll(dir, 'feature work');
  box.git(dir, 'checkout', '-q', 'main');
  box.write(dir, 'f', 'main\n');
  box.commitAll(dir, 'main work');
  box.git(dir, 'checkout', '-q', 'feature');
  return { dir, ws: box.workspace(dir, { base: 'main' }) };
}

test('update from base: merge and rebase', async () => {
  const merge = diverged('upd-merge', { clean: true });
  const merged = await api.send('merge-base-update', { ws: merge.ws, mode: 'merge' });
  assert.deepStrictEqual([merged.upToDate, merged.fetched], [false, false]);
  assert.strictEqual(subjects(merge.dir)[0], "Merge branch 'main' into feature");
  assert.strictEqual((await api.send('merge-base-update', { ws: merge.ws, mode: 'merge' })).upToDate, true);

  const rebase = diverged('upd-rebase', { clean: true });
  await api.send('merge-base-update', { ws: rebase.ws, mode: 'rebase' });
  assert.deepStrictEqual(subjects(rebase.dir), ['feature work', 'main work', 'initial']);

  assert.strictEqual((await api.post('merge-base-update', { ws: rebase.ws, mode: 'squash' })).status, 400);
  const noBase = await api.post('merge-base-update', { ws: box.workspace(rebase.dir), mode: 'merge' });
  assert.deepStrictEqual([noBase.status, noBase.body.noBase], [409, true]);
  const gone = await api.post('merge-base-update', { ws: box.workspace(rebase.dir, { base: '--upload-pack=x' }), mode: 'merge' });
  assert.strictEqual(gone.status, 409);
});

test('update from base fetches a remote base first', async () => {
  const dir = box.repo('upd-remote');
  const bare = box.remote(dir);
  box.git(dir, 'checkout', '-q', '--no-track', '-b', 'feature', 'origin/main');
  const other = box.clone(bare, 'upd-remote-other');
  box.write(other, 'news', 'n');
  box.commitAll(other, 'landed upstream');
  box.git(other, 'push', '-q');
  const result = await api.send('merge-base-update', { ws: box.workspace(dir, { base: 'origin/main' }), mode: 'rebase' });
  assert.deepStrictEqual([result.fetched, result.upToDate], [true, false]);
  assert.strictEqual(subjects(dir)[0], 'landed upstream');
});

test('merge conflicts: report, refuse to continue, resolve and continue', async () => {
  const { dir, ws } = diverged('merge-conflict');
  const r = await api.post('merge-base-update', { ws, mode: 'merge' });
  assert.deepStrictEqual([r.status, r.body.conflicts, r.body.operation, r.body.files], [409, true, 'merge', ['f']]);
  assert.strictEqual((await api.post('continue', { ws })).status, 409);
  assert.strictEqual((await api.post('commit', { ws, message: 'm' })).status, 409);
  assert.strictEqual((await api.post('commit', { ws, message: 'm', amend: true })).status, 409);
  assert.strictEqual((await api.post('checkout', { ws, branch: 'main' })).body.operation, 'merge');
  box.write(dir, 'f', 'resolved\n');
  await api.send('stage', { ws, paths: ['f'] });
  assert.strictEqual((await api.send('continue', { ws })).operation, null);
  assert.strictEqual(lastMessage(dir), "Merge branch 'main' into feature", 'conflict comments are stripped');
});

test('a merge resolved to the current content can still be committed', async () => {
  const { dir, ws } = diverged('merge-ours');
  await api.post('merge-base-update', { ws, mode: 'merge' });
  box.write(dir, 'f', 'feature\n');
  await api.send('stage', { ws, paths: ['f'] });
  assert.strictEqual((await api.post('commit', { ws, message: 'm', amend: true })).body.operation, 'merge');
  await api.send('commit', { ws, message: 'merge, keeping ours' });
  assert.strictEqual((await api.fetch('status', { ws })).operation, null);
});

test('rebase conflicts: abort, or resolve and continue', async () => {
  const { dir, ws } = diverged('rebase-conflict');
  const before = box.git(dir, 'rev-parse', 'HEAD');
  const r = await api.post('merge-base-update', { ws, mode: 'rebase' });
  assert.deepStrictEqual([r.status, r.body.operation], [409, 'rebase']);
  assert.strictEqual((await api.send('abort', { ws })).operation, null);
  assert.strictEqual(box.git(dir, 'rev-parse', 'HEAD'), before);
  assert.strictEqual((await api.post('abort', { ws })).status, 409);
  assert.strictEqual((await api.post('continue', { ws })).status, 409);

  await api.post('merge-base-update', { ws, mode: 'rebase' });
  box.write(dir, 'f', 'resolved\n');
  await api.send('stage', { ws, paths: ['f'] });
  assert.strictEqual((await api.send('continue', { ws })).operation, null);
  assert.deepStrictEqual(subjects(dir), ['feature work', 'main work', 'initial']);
});

test('a cherry-pick that resolves to nothing says so', async () => {
  const { dir, ws } = diverged('empty-pick');
  box.git(dir, 'checkout', '-q', 'main');
  assert.throws(() => box.git(dir, 'cherry-pick', 'feature'));
  box.write(dir, 'f', 'main\n');
  await api.send('stage', { ws, paths: ['f'] });
  const r = await api.post('continue', { ws });
  assert.deepStrictEqual([r.status, r.body.empty], [409, true], JSON.stringify(r.body));
  await api.send('abort', { ws });
});

test('update from base with local changes in the way', async () => {
  const { dir, ws } = diverged('upd-dirty');
  box.write(dir, 'f', 'uncommitted\n');
  for (const mode of ['merge', 'rebase']) {
    const r = await api.post('merge-base-update', { ws, mode });
    assert.deepStrictEqual([r.status, r.body.dirty], [409, true], `${mode}: ${JSON.stringify(r.body)}`);
  }
  assert.strictEqual(box.read(dir, 'f'), 'uncommitted\n');
});
