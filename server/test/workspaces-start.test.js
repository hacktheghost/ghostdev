'use strict';
// Workspaces on the branch of a pull request: a start point apart from the base, a fetch of the
// head (from the repository and from a fork), and taking over a local branch. Local repositories
// stand in for the remote; nothing leaves the box.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness } = require('./helpers/server-harness');

const box = createHarness('gdstart-');
let app, repo, project, upstream, fork, head, forkHead;

// A commit made in a scratch clone of `remote` and pushed to `ref` there; returns its id.
function pushCommit(remote, name, ref, file) {
  const dir = P.join(box.root, '..', name);
  box.git(P.dirname(dir), 'clone', '-q', remote, dir);
  fs.writeFileSync(P.join(dir, file), `${file}\n`);
  box.git(dir, 'add', '-A');
  box.git(dir, 'commit', '-q', '-m', `add ${file}`);
  box.git(dir, 'push', '-q', 'origin', `HEAD:${ref}`);
  return box.git(dir, 'rev-parse', 'HEAD').trim();
}

test.before(async () => {
  app = await box.boot();
  repo = box.repo('demo');
  // "upstream" plays the forge: it has main, a branch of a pull request and, as GitHub does,
  // refs/pull/N/head for a pull request from the repository (7) and one from a fork (8).
  upstream = P.join(box.root, '..', 'upstream.git');
  fork = P.join(box.root, '..', 'fork.git');
  box.git(repo, 'clone', '-q', '--bare', repo, upstream);
  box.git(repo, 'clone', '-q', '--bare', repo, fork);
  box.git(repo, 'remote', 'add', 'origin', upstream);
  box.git(repo, 'fetch', '-q', 'origin');
  head = pushCommit(upstream, 'c1', 'refs/heads/topic', 'topic.txt');
  box.git(upstream, 'update-ref', 'refs/pull/7/head', head);
  forkHead = pushCommit(fork, 'c2', 'refs/heads/main', 'fork.txt');
  box.git(upstream, 'fetch', '-q', fork, `+refs/heads/main:refs/pull/8/head`);
  project = (await app.post('/projects/add', { path: 'demo' })).json;
});
test.after(box.cleanup);

const create = (fields) => app.post('/workspaces/create', Object.assign({ projectId: project.id, name: 'pr' }, fields));
const ready = async (fields) => {
  const r = await create(fields);
  assert.strictEqual(r.status, 200, r.text);
  return app.status(r.json.id, 'ready');
};
const has = (sha) => { try { box.git(repo, 'cat-file', '-e', `${sha}^{commit}`); return true; } catch (e) { return false; } };

test('a pull request of the repository: fetched, started at its head, base kept, upstream set', async () => {
  assert.ok(!has(head), 'the commits are not here before');
  const ws = await ready({ branch: 'topic', base: 'origin/main', start: head, fetch: { remote: 'origin', ref: 'refs/pull/7/head' }, upstream: 'origin/topic' });
  assert.deepStrictEqual([ws.branch, ws.base, ws.start], ['topic', 'origin/main', head]);
  assert.strictEqual(box.git(ws.path, 'rev-parse', 'HEAD').trim(), head);
  assert.strictEqual(box.git(ws.path, 'symbolic-ref', '--short', 'HEAD').trim(), 'topic');
  assert.strictEqual(box.git(ws.path, 'rev-parse', '--abbrev-ref', 'topic@{upstream}').trim(), 'origin/topic');
  assert.strictEqual(box.git(repo, 'for-each-ref', 'refs/ghostdev/fetch').trim(), '', 'the temporary ref is gone');
  // The changes panel compares with the base, so the pull request's commit shows.
  assert.strictEqual(box.git(ws.path, 'rev-list', '--count', 'origin/main..HEAD').trim(), '1');
});

test('a pull request from a fork: only refs/pull/N/head has it', async () => {
  assert.ok(!has(forkHead));
  const ws = await ready({ branch: 'pr-8-main', base: 'origin/main', fetch: { remote: 'origin', ref: 'refs/pull/8/head' } });
  assert.strictEqual(box.git(ws.path, 'rev-parse', 'HEAD').trim(), forkHead);
  assert.strictEqual(box.git(repo, 'rev-parse', 'main').trim(), box.git(repo, 'rev-parse', 'origin/main').trim(), 'our main did not move');
  assert.throws(() => box.git(ws.path, 'rev-parse', '--abbrev-ref', 'pr-8-main@{upstream}'), 'no upstream was asked for');
});

test('a start point without a fetch: a ref or commit that is already here', async () => {
  const ws = await ready({ name: 'from tracking', base: 'origin/main', start: 'origin/topic' });
  assert.strictEqual(box.git(ws.path, 'rev-parse', 'HEAD').trim(), head);
  assert.strictEqual(ws.base, 'origin/main');
  const missing = await create({ start: 'a'.repeat(40) });
  assert.deepStrictEqual([missing.status, missing.json.code], [400, 'workspace.noStart']);
});

test('offline: the fetch fails, a head that is already here is used, one that is not is an error', async () => {
  box.git(repo, 'remote', 'add', 'gone', P.join(box.root, '..', 'no-such.git'));
  const ws = await ready({ name: 'offline', branch: 'offline', start: head, fetch: { remote: 'gone', ref: 'refs/pull/7/head' } });
  assert.strictEqual(box.git(ws.path, 'rev-parse', 'HEAD').trim(), head);

  const r = await create({ name: 'lost', branch: 'lost', start: 'b'.repeat(40), fetch: { remote: 'gone', ref: 'refs/pull/9/head' } });
  assert.strictEqual(r.status, 200);
  const failed = await app.status(r.json.id, 'error');
  assert.strictEqual(failed.errorCode, 'workspace.fetchFailed');
  assert.deepStrictEqual([failed.errorParams.remote, failed.errorParams.ref], ['gone', 'refs/pull/9/head']);
  assert.ok(!fs.existsSync(failed.path));
});

test('an existing branch is reused only when asked, and only when nothing else has it', async () => {
  box.git(repo, 'branch', 'mine', head);
  const refused = await create({ branch: 'mine' });
  assert.deepStrictEqual([refused.status, refused.json.code], [409, 'workspace.branchExists'], 'the default has not changed');

  // The branch stays where it is, whatever the start point says.
  const ws = await ready({ branch: 'mine', reuseBranch: true, start: 'origin/main' });
  assert.strictEqual(box.git(ws.path, 'rev-parse', 'HEAD').trim(), head);
  assert.strictEqual(box.git(ws.path, 'symbolic-ref', '--short', 'HEAD').trim(), 'mine');

  const again = await create({ branch: 'mine', reuseBranch: true });
  assert.deepStrictEqual([again.status, again.json.code, again.json.params], [409, 'workspace.branchInUse', { branch: 'mine' }]);
  const main = await create({ branch: 'main', reuseBranch: true });
  assert.deepStrictEqual([main.status, main.json.code], [409, 'workspace.branchInUse'], 'checked out in the project folder');
  // Archived workspaces keep their branch.
  await app.post('/workspaces/archive', { id: ws.id });
  assert.strictEqual((await create({ branch: 'mine', reuseBranch: true })).json.code, 'workspace.branchInUse');

  const fresh = await ready({ branch: 'not-there-yet', reuseBranch: true });
  assert.strictEqual(fresh.branch, 'not-there-yet', 'nothing to reuse: created as usual');
});

test('remote, ref, start and upstream are validated before anything runs', async () => {
  const before = box.git(repo, 'for-each-ref').trim();
  const cases = [
    [{ fetch: 'origin' }, 'workspace.badFetch'],
    [{ fetch: { remote: 'nope', ref: 'refs/pull/7/head' } }, 'workspace.badFetch'],
    [{ fetch: { remote: upstream, ref: 'refs/pull/7/head' } }, 'workspace.badFetch'], // a URL is not a configured remote
    [{ fetch: { remote: '--upload-pack=touch x', ref: 'refs/pull/7/head' } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: '--upload-pack=touch x' } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: 'refs/heads/*' } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: 'refs/heads/a:refs/heads/main' } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: '+refs/heads/topic' } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: 'refs/tags/v1' } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: 'refs/pull/7/merge' } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: 'refs/heads/a..b' } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: 7 } }, 'workspace.badFetch'],
    [{ fetch: { remote: 'origin', ref: 'refs/pull/7/head' }, start: 'origin/topic' }, 'workspace.noStart'],
    [{ start: '--output=x' }, 'workspace.noStart'],
    [{ start: 'no-such-ref' }, 'workspace.noStart'],
    [{ start: 5 }, 'workspace.noStart'],
    [{ upstream: 'nope/topic' }, 'workspace.badUpstream'],
    [{ upstream: 'origin/-x' }, 'workspace.badUpstream'],
    [{ upstream: 'origin' }, 'workspace.badUpstream'],
    [{ reuseBranch: 'yes', branch: 'x' }, 'workspace.badReuse'],
    [{ reuseBranch: true }, 'workspace.badReuse']
  ];
  for (const [fields, code] of cases) {
    const r = await create(fields);
    assert.deepStrictEqual([r.status, r.json.code], [400, code], JSON.stringify(fields));
  }
  assert.strictEqual(box.git(repo, 'for-each-ref').trim(), before);
  assert.ok(!fs.existsSync(P.join(repo, 'x')));
});
