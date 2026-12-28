'use strict';
// The core's errors and notices carry a stable code and its parameters, for translation; the
// English text and the flags they always had stay as they were.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createProjectBox, waitFor, FAKE_AGENT } = require('./helpers/orch-harness');

let ctx, app;
test.before(async () => {
  ctx = await createProjectBox('gdcodes-');
  app = ctx.app();
  await ctx.ok(app.post('/agents/save', { id: 'claudish', name: 'Claudish', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks' }));
});
test.after(() => ctx.cleanup());

// The fake agent reads a line only once its prompt is up.
const prompted = (session) => waitFor(async () => String((await app.get(`/sessions/peek?s=${session}&lines=50`)).text).includes('fake>'),
  { what: 'fake prompt', timeout: 30000 });
const coded = (res, status, code, extra = {}) => {
  assert.strictEqual(res.status, status, res.text);
  assert.deepStrictEqual([res.json.code, typeof res.json.error], [code, 'string'], res.text);
  assert.strictEqual(typeof res.json.params, 'object', res.text);
  for (const [key, value] of Object.entries(extra)) assert.deepStrictEqual(res.json[key], value, res.text);
  return res.json;
};
const notice = (code, match = () => true) => waitFor(async () => (await app.get('/notices')).find((n) => n.code === code && match(n)),
  { what: `notice ${code}`, timeout: 30000 });

test('errors a user can see say what they are', async () => {
  coded(await app.post('/workspaces/delete', { id: 'nope' }), 404, 'workspace.notFound', { error: 'no such workspace' });
  coded(await app.post('/projects/add', { path: '.' }), 400, 'project.notRepo');
  coded(await app.post('/projects/add', { path: 'demo' }), 409, 'project.exists');
  coded(await app.post('/sessions/kill', { s: '../x' }), 400, 'session.badName');
  coded(await app.api('POST', '/sessions/send', { body: '{' }), 400, 'request.invalidJson');
  coded(await app.api('POST', '/sessions/send', { body: {}, headers: { 'X-Ghostdev': '0' } }), 403, 'request.header');
  coded(await app.api('GET', '/nowhere'), 404, 'request.notFound');
  coded(await app.api('GET', '/fs/read?path=nope.txt'), 404, 'fs.notFound');
  fs.symlinkSync('/', P.join(ctx.box.root, 'way-out'));
  coded(await app.api('GET', '/fs/list?path=way-out'), 403, 'fs.outsideRoot');
  const ws = await ctx.make('flags');
  coded(await app.post('/workspaces/create', { projectId: ctx.project.id, name: 'again', branch: ws.branch, agent: 'fake' }),
    409, 'workspace.branchExists', { branch: true });
  fs.writeFileSync(P.join((await app.workspace(ws.id)).path, 'dirty.txt'), 'x');
  const dirty = coded(await app.post('/workspaces/delete', { id: ws.id, deleteBranch: true }), 409, 'workspace.unsaved', { dirty: true });
  assert.deepStrictEqual(dirty.params, { dirty: true, commits: 0, branch: ws.branch });
  coded(await app.post('/projects/remove', { id: ctx.project.id }), 409, 'project.hasWorkspaces', { workspaces: 1 });
});

test('a failed creation and the core\'s notices are coded too', async () => {
  await ctx.ok(app.post('/projects/update', { id: ctx.project.id, setup: 'exit 3' }));
  const res = await ctx.ok(app.post('/workspaces/create', { projectId: ctx.project.id, name: 'broken', agent: 'fake' }));
  const failed = await app.status(res.id, 'error', { timeout: 30000 });
  assert.deepStrictEqual([failed.errorCode, failed.errorParams], ['workspace.setupFailed', { status: 3 }]);
  const created = await notice('workspace.createFailed', (n) => n.workspaceId === res.id);
  assert.deepStrictEqual(created.params, {
    workspace: 'broken', message: failed.error, reason: 'workspace.setupFailed', reasonParams: { status: 3 }
  });
  assert.strictEqual(created.body, `Could not create the workspace: ${failed.error}`);
  await ctx.ok(app.post('/projects/update', { id: ctx.project.id, setup: '' }));
  await ctx.ok(app.post('/workspaces/retry', { id: res.id }));
  assert.strictEqual((await app.status(res.id, 'ready', { timeout: 30000 })).errorCode, undefined);

  const ws = await ctx.make('asking', { agent: 'claudish' });
  await app.session(ws.session, (s) => s.state === 'input' && s.source === 'hooks', { timeout: 30000 });
  await prompted(ws.session);
  await ctx.ok(app.post('/sessions/send', { s: ws.session, text: 'permission please', enter: true }));
  const approval = await notice('session.approval', (n) => n.session === ws.session);
  assert.deepStrictEqual(approval.params, { session: ws.session, workspace: 'asking', detail: 'Bash: npm test' });
  assert.strictEqual(approval.body, 'Needs your approval: Bash: npm test');
  await ctx.ok(app.post('/sessions/send', { s: ws.session, text: 'y', enter: true }));
  const finished = await notice('session.finished', (n) => n.session === ws.session);
  assert.deepStrictEqual(finished.params, { session: ws.session, workspace: 'asking', detail: 'All tests pass.' });
});
