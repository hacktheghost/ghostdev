'use strict';
// What happens to a workspace after creation: git state, archive, restore, delete, restarts.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');

const box = createHarness('gdlife-');
let app, repo, project;

test.before(async () => {
  app = await box.boot();
  repo = box.repo('demo', { 'README.md': '# demo\n' });
  project = (await app.post('/projects/add', { path: 'demo' })).json;
});
test.after(box.cleanup);

async function ready(fields, server = app) {
  const r = await server.post('/workspaces/create', Object.assign({ projectId: project.id, name: 'task' }, fields));
  assert.strictEqual(r.status, 200, r.text);
  return server.status(r.json.id, 'ready');
}
const branches = () => box.git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').trim().split('\n');
const remove = (body) => app.post('/workspaces/delete', body);

test('archive stops the sessions and keeps the folder; restore brings the folder back', async () => {
  const ws = await ready({ name: 'keep me', agent: 'fake' });
  assert.strictEqual(ws.sessions.length, 1);
  const archived = (await app.post('/workspaces/archive', { id: ws.id })).json;
  assert.strictEqual(archived.status, 'archived');
  assert.deepStrictEqual(archived.sessions, []);
  assert.strictEqual(archived.git, null);
  assert.ok(fs.existsSync(ws.path));
  assert.strictEqual(await box.terminal.has(ws.sessions[0]), false);
  assert.strictEqual((await app.post('/workspaces/terminal', { id: ws.id })).status, 409);

  box.git(repo, 'worktree', 'remove', '--force', ws.path);
  const restored = await app.post('/workspaces/restore', { id: ws.id });
  assert.strictEqual(restored.json.status, 'ready');
  assert.strictEqual(box.git(ws.path, 'symbolic-ref', '--short', 'HEAD').trim(), 'keep-me');
  assert.strictEqual((await app.post('/workspaces/restore', { id: ws.id })).status, 409);
});

test('delete refuses to lose work unless forced', async () => {
  const ws = await ready({ name: 'risky' });
  fs.writeFileSync(P.join(ws.path, 'new.txt'), 'not committed\n');
  let r = await remove({ id: ws.id, deleteBranch: true });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.json.dirty, true);

  box.git(ws.path, 'add', '.');
  box.git(ws.path, 'commit', '-qm', 'only here');
  r = await remove({ id: ws.id, deleteBranch: true });
  assert.strictEqual(r.status, 409);
  assert.deepStrictEqual([r.json.unmerged, r.json.commits], [true, 1]);
  assert.ok(fs.existsSync(ws.path), 'nothing was removed by a refused delete');
  assert.ok((await app.workspace(ws.id)).sessions.length, 'and nothing was stopped');

  // Discarding changes does not accept losing commits, and the other way round.
  r = await remove({ id: ws.id, deleteBranch: true, force: true });
  assert.deepStrictEqual([r.status, r.json.unmerged, r.json.commits, r.json.dirty], [409, true, 1, undefined]);
  fs.writeFileSync(P.join(ws.path, 'more.txt'), 'uncommitted\n');
  r = await remove({ id: ws.id, deleteBranch: true });
  assert.deepStrictEqual([r.status, r.json.dirty, r.json.unmerged, r.json.commits], [409, true, true, 1], 'both are reported at once');
  r = await remove({ id: ws.id, deleteBranch: true, forceUnmerged: true });
  assert.deepStrictEqual([r.status, r.json.dirty, r.json.unmerged], [409, true, undefined]);
  r = await remove({ id: ws.id, forceUnmerged: true });
  assert.deepStrictEqual([r.status, r.json.dirty], [409, true]);
  assert.ok(fs.existsSync(ws.path) && branches().includes('risky'), 'still nothing removed');

  r = await remove({ id: ws.id, deleteBranch: true, force: true, forceUnmerged: true });
  assert.deepStrictEqual(r.json, { ok: true });
  assert.ok(!fs.existsSync(ws.path));
  assert.ok(!branches().includes('risky'));
  assert.strictEqual(await app.workspace(ws.id), undefined);
});

test('delete keeps the branch unless asked, and never touches a base branch', async () => {
  const kept = await ready({ name: 'kept' });
  box.git(kept.path, 'commit', '-qm', 'work', '--allow-empty');
  assert.strictEqual((await remove({ id: kept.id })).status, 200);
  assert.ok(branches().includes('kept'));

  box.git(repo, 'switch', '-qc', 'elsewhere');
  const onMain = await ready({ name: 'on main' });
  box.git(onMain.path, 'switch', '-q', 'main');
  const moved = await waitFor(async () => (await app.workspace(onMain.id)).branch === 'main' && app.workspace(onMain.id), { what: 'branch' });
  const r = await remove({ id: moved.id, deleteBranch: true, force: true });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.json.protected, true);
  assert.strictEqual((await remove({ id: moved.id })).status, 200);
  assert.ok(branches().includes('main'));
  box.git(repo, 'switch', '-q', 'main');
});

test('plain folders and the project checkout are only forgotten, never deleted', async () => {
  const main = await ready({ kind: 'main', projectId: project.id });
  assert.deepStrictEqual((await remove({ id: main.id, force: true, deleteBranch: true })).json, { ok: true });
  assert.ok(fs.existsSync(P.join(repo, '.git')));
  assert.ok(branches().includes('main'));
});

test('children move up when their parent is deleted', async () => {
  const parent = await ready({ name: 'parent' });
  const child = await ready({ name: 'child', parentId: parent.id });
  const grandchild = await ready({ name: 'grandchild', parentId: child.id });
  assert.strictEqual((await app.post('/workspaces/update', { id: parent.id, parentId: grandchild.id })).status, 400);
  const stream = app.subscribe();
  await stream.wait('sessions');
  await remove({ id: child.id });
  await stream.wait('workspace-removed', (e) => e.id === child.id);
  assert.strictEqual((await app.workspace(grandchild.id)).parentId, parent.id);
  const updated = (await app.post('/workspaces/update', { id: grandchild.id, name: 'renamed', note: 'n', unread: true, parentId: null })).json;
  assert.deepStrictEqual([updated.name, updated.note, updated.unread, updated.parentId], ['renamed', 'n', true, null]);
  stream.close();
});

test('counters follow commits made right after a listing, and the branch follows a checkout', async () => {
  const ws = await ready({ name: 'counted' });
  fs.writeFileSync(P.join(ws.path, 'a.txt'), 'one\ntwo\n');
  const stream = app.subscribe();
  await stream.wait('sessions');
  const counted = await waitFor(async () => {
    const w = await app.workspace(ws.id);
    return w.git && w.git.changed === 1 && w;
  }, { what: 'counters' });
  assert.deepStrictEqual(counted.git, { ahead: 0, behind: 0, changed: 1, insertions: 0, deletions: 0 });

  // Committing within moments of the computation above must still refresh the numbers.
  assert.strictEqual((await app.post('/git/stage', { ws: ws.id, all: true })).status, 200);
  assert.strictEqual((await app.post('/git/commit', { ws: ws.id, message: 'add a' })).status, 200);
  const done = await stream.wait('workspace', (w) => w.id === ws.id && w.git && w.git.ahead === 1 && w.git.changed === 0, { timeout: 5000 });
  assert.strictEqual(done.data.git.insertions, 2);

  assert.strictEqual((await app.post('/git/checkout', { ws: ws.id, branch: 'counted-renamed', create: true })).status, 200);
  await stream.wait('workspace', (w) => w.id === ws.id && w.branch === 'counted-renamed', { timeout: 5000 });
  box.git(ws.path, 'checkout', '-q', '--detach');
  await app.post('/git/fetch', { ws: ws.id });
  await new Promise((r) => setTimeout(r, 600));
  assert.strictEqual((await app.workspace(ws.id)).branch, 'counted-renamed', 'a detached HEAD keeps the last branch');
  stream.close();
});

test('a restart during setup resumes it; if the session is gone, the creation fails and can be retried', async () => {
  const flag = P.join(box.tmp, 'go');
  // The setup text runs in the user's shell: bash, and on Windows PowerShell (desktop/host/README.md).
  const waitForFlag = process.platform === 'win32'
    ? `while (-not (Test-Path -LiteralPath '${flag}')) { Start-Sleep -Milliseconds 100 }`
    : `while [ ! -f '${flag}' ]; do sleep 0.1; done`;
  await app.post('/projects/update', { id: project.id, setup: waitForFlag });
  const create = async (name) => {
    const r = await app.post('/workspaces/create', { projectId: project.id, name, agent: 'fake', prompt: 'later' });
    return waitFor(async () => {
      const ws = await app.workspace(r.json.id);
      return ws.step === 'setup' && ws.sessions.length === 1 && ws;
    }, { what: 'setup step' });
  };
  const resumed = await create('resumed');
  const lost = await create('lost');
  await app.close();
  await box.terminal.kill(lost.sessions[0]);

  app = await box.boot();
  const failed = await app.status(lost.id, 'error');
  assert.match(failed.error, /interrupted by a server restart/);
  assert.strictEqual((await app.workspace(resumed.id)).status, 'creating');
  fs.writeFileSync(flag, '');
  await app.status(resumed.id, 'ready');

  assert.strictEqual((await app.post('/workspaces/retry', { id: lost.id })).status, 200);
  await app.status(lost.id, 'ready');
  assert.strictEqual((await box.fakeReport((await app.workspace(lost.id)).sessions.at(-1))).prompt, 'later');
  await app.post('/projects/update', { id: project.id, setup: null });
});

test('removing a project needs force while it has workspaces, and leaves files alone', async () => {
  const ws = await ready({ name: 'orphan' });
  const refused = await app.post('/projects/remove', { id: project.id });
  assert.strictEqual(refused.status, 409);
  assert.ok(refused.json.workspaces >= 1);
  assert.strictEqual((await app.post('/projects/remove', { id: project.id, force: true })).status, 200);
  assert.deepStrictEqual(await app.get('/workspaces'), []);
  assert.deepStrictEqual(await app.get('/projects'), []);
  assert.ok(fs.existsSync(ws.path) && fs.existsSync(repo));
});
