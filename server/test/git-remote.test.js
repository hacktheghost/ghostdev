'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { posixOnly } = require('./helpers/platform');
const fs = require('fs');
const http = require('http');
const { createSandbox } = require('./helpers/git-harness');

const box = createSandbox();
let api;
test.before(async () => { api = await box.boot(); });
test.after(() => box.cleanup());

const rev = (dir, ref = 'HEAD') => box.git(dir, 'rev-parse', ref).trim();
const commitFile = (dir, name, content = name) => {
  box.write(dir, name, content);
  box.commitAll(dir, `add ${name}`);
};

// A published repository and a second clone that can move the remote.
function pair(name) {
  const dir = box.repo(name);
  const bare = box.remote(dir);
  const other = box.clone(bare, `${name}-other`);
  return { dir, bare, other, ws: box.workspace(dir) };
}

test('push: nothing to push to or from', async () => {
  const lonely = box.repo('lonely');
  const noRemote = await api.post('push', { ws: box.workspace(lonely) });
  assert.deepStrictEqual([noRemote.status, noRemote.body.noRemote], [409, true]);
  assert.strictEqual((await api.post('fetch', { ws: box.workspace(lonely) })).body.noRemote, true);
  assert.strictEqual((await api.post('pull', { ws: box.workspace(lonely) })).body.noUpstream, true);

  const unborn = box.repo('unborn-push', null);
  box.git(unborn, 'remote', 'add', 'origin', lonely);
  assert.strictEqual((await api.post('push', { ws: box.workspace(unborn) })).status, 409);

  box.git(lonely, 'checkout', '-q', '--detach');
  const detached = await api.post('push', { ws: box.workspace(lonely) });
  assert.deepStrictEqual([detached.status, detached.body.detached], [409, true]);
});

test('push: publish a branch, then keep it up to date', async () => {
  const { dir, bare, ws } = pair('publish');
  box.git(dir, 'checkout', '-q', '-b', 'topic');
  commitFile(dir, 't');
  const refused = await api.post('push', { ws });
  assert.deepStrictEqual([refused.status, refused.body.noUpstream], [409, true]);
  const first = await api.send('push', { ws, setUpstream: true });
  assert.deepStrictEqual([first.ok, first.remote, first.branch, first.setUpstream], [true, 'origin', 'topic', true]);
  assert.match(first.output, /new branch/);
  assert.strictEqual(rev(bare, 'topic'), rev(dir));
  commitFile(dir, 't2');
  assert.strictEqual((await api.send('push', { ws })).setUpstream, false);
  assert.strictEqual(rev(bare, 'topic'), rev(dir));
});

test('push: a branch tracking a differently named upstream is not pushed onto it', async () => {
  const { dir, bare, ws } = pair('mismatch');
  box.git(dir, 'checkout', '-q', '--track', '-b', 'feature', 'origin/main');
  commitFile(dir, 'f');
  const main = rev(bare, 'main');
  const r = await api.post('push', { ws });
  assert.deepStrictEqual([r.status, r.body.noUpstream], [409, true]);
  await api.send('push', { ws, setUpstream: true });
  assert.deepStrictEqual([rev(bare, 'main'), rev(bare, 'feature')], [main, rev(dir)]);
  assert.strictEqual(box.git(dir, 'rev-parse', '--abbrev-ref', '@{upstream}').trim(), 'origin/feature');
});

test('push follows the configured push behaviour', async () => {
  const { dir, bare, ws } = pair('config');
  box.git(dir, 'config', 'push.default', 'upstream');
  box.git(dir, 'checkout', '-q', '--track', '-b', 'alias', 'origin/main');
  commitFile(dir, 'f');
  assert.strictEqual((await api.send('push', { ws })).branch, 'main');
  assert.strictEqual(rev(bare, 'main'), rev(dir));

  box.git(dir, 'config', 'push.autoSetupRemote', 'true');
  box.git(dir, 'checkout', '-q', '-b', 'auto');
  assert.strictEqual((await api.send('push', { ws })).setUpstream, true);

  // Triangular: pull from origin, push to a fork.
  const fork = box.path('fork.git');
  box.git(box.tmp, 'init', '-q', '--bare', fork);
  box.git(dir, 'remote', 'add', 'fork', fork);
  box.git(dir, 'config', 'remote.pushDefault', 'fork');
  box.git(dir, 'config', 'push.default', 'matching');
  box.git(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'for-fork');
  const out = await api.send('push', { ws });
  assert.deepStrictEqual([out.remote, rev(fork, 'main')], ['fork', rev(dir)]);
  assert.throws(() => rev(fork, 'auto'), 'push.default=matching must not push other branches');
});

test('push: push.default=current and triangular workflows need no upstream of the same name', async () => {
  const { dir, bare, ws } = pair('current');
  box.git(dir, 'config', 'push.default', 'current');
  box.git(dir, 'checkout', '-q', '-b', 'same-name');
  commitFile(dir, 'c');
  assert.deepStrictEqual([(await api.send('push', { ws })).setUpstream, rev(bare, 'same-name')], [false, rev(dir)]);

  // Branch from the project, push to the fork: the usual open source setup.
  box.git(dir, 'config', '--unset', 'push.default');
  const fork = box.path('current-fork.git');
  box.git(box.tmp, 'init', '-q', '--bare', fork);
  box.git(dir, 'remote', 'add', 'fork', fork);
  box.git(dir, 'config', 'remote.pushDefault', 'fork');
  box.git(dir, 'checkout', '-q', '--track', '-b', 'contribution', 'origin/main');
  commitFile(dir, 'd');
  const out = await api.send('push', { ws });
  assert.deepStrictEqual([out.remote, out.branch, rev(fork, 'contribution')], ['fork', 'contribution', rev(dir)]);
});

test('push: rejected when the remote moved; force only with lease', async () => {
  const { dir, bare, other, ws } = pair('rejected');
  commitFile(other, 'theirs');
  box.git(other, 'push', '-q');
  commitFile(dir, 'ours');
  const r = await api.post('push', { ws });
  assert.deepStrictEqual([r.status, r.body.diverged], [409, true]);
  assert.strictEqual((await api.post('push', { ws, forceWithLease: true })).body.diverged, true, 'lease is stale');
  box.git(dir, 'fetch', '-q');
  const unseen = await api.post('push', { ws, forceWithLease: true });
  assert.strictEqual(unseen.body.diverged, true, 'a fetched but never integrated commit is still protected');
  assert.strictEqual(rev(bare, 'main'), rev(other));

  box.git(dir, 'pull', '-q', '--rebase');
  await api.send('push', { ws });
  box.git(dir, 'commit', '-q', '--amend', '-m', 'reworded');
  assert.strictEqual((await api.post('push', { ws })).body.diverged, true);
  await api.send('push', { ws, forceWithLease: true });
  assert.strictEqual(rev(bare, 'main'), rev(dir));
  assert.strictEqual((await api.post('push', { ws, force: true })).status, 200, 'there is no plain force');
});

test('push: hooks on either side', async () => {
  const { dir, bare, ws } = pair('push-hooks');
  commitFile(dir, 'f');
  box.hook(dir, 'pre-push', 'echo "tests failed" >&2; exit 1');
  const local = await api.post('push', { ws });
  assert.deepStrictEqual([local.status, local.body.hookOutput.split('\n')[0]], [422, 'tests failed']);
  box.hook(dir, 'pre-push', 'echo "api test: Connection refused, returned error: 403"; exit 7');
  const noisy = await api.post('push', { ws });
  assert.deepStrictEqual([noisy.status, !!noisy.body.hookOutput], [422, true], 'a hook is not a network error');
  fs.rmSync(`${dir}/.git/hooks/pre-push`);
  fs.writeFileSync(`${bare}/hooks/pre-receive`, '#!/bin/sh\necho "protected branch"; exit 1\n', { mode: 0o755 });
  const remote = await api.post('push', { ws });
  assert.strictEqual(remote.status, 422);
  assert.match(remote.body.error, /pre-receive hook declined/);
  assert.match(remote.body.output, /remote: protected branch/);
});

test('pull: fast-forward, merge and rebase', async () => {
  const { dir, other, ws } = pair('pull');
  commitFile(other, 'one');
  box.git(other, 'push', '-q');
  await api.send('pull', { ws });
  assert.strictEqual(rev(dir), rev(other));

  commitFile(other, 'two');
  box.git(other, 'push', '-q');
  commitFile(dir, 'mine');
  await api.send('pull', { ws, rebase: true });
  assert.strictEqual(rev(dir, 'HEAD~1'), rev(other));

  commitFile(other, 'three');
  box.git(other, 'push', '-q');
  box.git(dir, 'config', 'pull.rebase', 'true'); // the request decides, not the config
  await api.send('pull', { ws });
  assert.strictEqual(box.git(dir, 'rev-list', '--merges', '--count', 'HEAD').trim(), '1');
});

test('pull: conflicts, local changes and ff-only', async () => {
  const { dir, other, ws } = pair('pull-conflict');
  commitFile(other, 'a.txt', 'theirs\n');
  box.git(other, 'push', '-q');
  box.write(dir, 'a.txt', 'uncommitted\n');
  const dirty = await api.post('pull', { ws });
  assert.deepStrictEqual([dirty.status, dirty.body.dirty], [409, true], JSON.stringify(dirty.body));
  commitFile(dir, 'a.txt', 'ours\n');
  box.git(dir, 'config', 'pull.ff', 'only');
  const ffOnly = await api.post('pull', { ws, rebase: false });
  // --no-rebase overrides pull.ff=only in current git; older versions refuse.
  assert.strictEqual(ffOnly.status, 409);
  if (ffOnly.body.conflicts) await api.send('abort', { ws });
  box.git(dir, 'config', '--unset', 'pull.ff');

  for (const rebase of [false, true]) {
    const r = await api.post('pull', { ws, rebase });
    const operation = rebase ? 'rebase' : 'merge';
    assert.deepStrictEqual([r.status, r.body.conflicts, r.body.operation, r.body.files], [409, true, operation, ['a.txt']]);
    const again = await api.post('pull', { ws });
    assert.strictEqual(again.status, 409, 'no second operation on top');
    await api.send('abort', { ws });
  }
});

test('pull: the upstream branch was deleted on the remote', async () => {
  const { dir, bare, ws } = pair('gone');
  box.git(dir, 'checkout', '-q', '-b', 'merged-pr');
  await api.send('push', { ws, setUpstream: true });
  box.git(bare, 'update-ref', '-d', 'refs/heads/merged-pr');
  const r = await api.post('pull', { ws });
  assert.deepStrictEqual([r.status, r.body.noUpstream], [409, true], JSON.stringify(r.body));
  assert.match(r.body.error, /no longer exists/);
});

test('fetch updates what status reports and ignores unrelated remotes', async () => {
  const { dir, other, ws } = pair('fetch');
  box.git(dir, 'remote', 'add', 'unrelated', box.path('does-not-exist'));
  commitFile(other, 'news');
  box.git(other, 'push', '-q');
  assert.strictEqual((await api.fetch('status', { ws })).behind, 0);
  await api.send('fetch', { ws });
  assert.strictEqual((await api.fetch('status', { ws })).behind, 1);
});

test('an unreachable remote is reported as such', async () => {
  const dir = box.repo('offline');
  box.git(dir, 'remote', 'add', 'origin', 'http://127.0.0.1:1/repo.git');
  const ws = box.workspace(dir);
  for (const [route, body] of [['fetch', {}], ['push', { setUpstream: true }]]) {
    const r = await api.post(route, { ws, ...body });
    assert.deepStrictEqual([r.status, r.body.network], [502, true], `${route}: ${JSON.stringify(r.body)}`);
  }
});

test('a password prompt fails instead of hanging or calling askpass', async () => {
  const server = http.createServer((req, res) => { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }); res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = box.repo('auth');
  const marker = box.path('askpass-ran');
  const askpass = box.path('askpass.sh');
  fs.writeFileSync(askpass, `#!/bin/sh\ntouch ${marker}\necho x\n`, { mode: 0o755 });
  box.git(dir, 'config', 'core.askPass', askpass);
  box.git(dir, 'remote', 'add', 'origin', `http://127.0.0.1:${server.address().port}/repo.git`);
  const other = await box.boot({ SSH_ASKPASS: askpass });
  const r = await other.post('push', { ws: box.workspace(dir), setUpstream: true });
  server.close();
  server.closeAllConnections();
  assert.deepStrictEqual([r.status, r.body.auth], [401, true], JSON.stringify(r.body));
  assert.match(r.body.error, /in a terminal/);
  assert.ok(!fs.existsSync(marker));
});

test('ssh runs in batch mode unless the user chose a command; a hang is cut off', { skip: posixOnly('a script named ssh first on PATH; Git for Windows starts the ssh.exe it ships before looking there') }, async () => {
  const dir = box.repo('ssh');
  box.git(dir, 'remote', 'add', 'origin', 'ssh://git@example.invalid/repo.git');
  const ws = box.workspace(dir);
  const log = box.path('ssh.args');
  const fake = (name, body) => {
    const path = box.path('bin', name);
    fs.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  fake('ssh', `echo "$@" > ${log}; echo "git@example.invalid: Permission denied (publickey)." >&2; exit 255`);
  const denied = await api.post('fetch', { ws });
  assert.deepStrictEqual([denied.status, denied.body.auth], [401, true], JSON.stringify(denied.body));
  assert.match(fs.readFileSync(log, 'utf8'), /BatchMode=yes/);

  box.git(dir, 'config', 'core.sshCommand', fake('my-ssh', `echo "mine $@" > ${log}; echo "Host key verification failed." >&2; exit 255`));
  assert.strictEqual((await api.post('fetch', { ws })).body.auth, true);
  assert.match(fs.readFileSync(log, 'utf8'), /^mine (?!.*BatchMode)/);

  const pid = box.path('ssh.pid');
  box.git(dir, 'config', 'core.sshCommand', fake('slow-ssh', `echo $$ > ${pid}; exec sleep 30`));
  const impatient = await box.boot({ GHOSTDEV_GIT_TIMEOUT_MS: '1500' });
  const started = Date.now();
  const slow = await impatient.post('fetch', { ws });
  assert.strictEqual(slow.status, 504, JSON.stringify(slow.body));
  assert.ok(Date.now() - started < 8000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.throws(() => process.kill(Number(fs.readFileSync(pid, 'utf8')), 0), 'the ssh child is gone');
  fs.rmSync(box.path('bin', 'ssh'));
});
