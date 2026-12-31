'use strict';
// The Module API, exercised by throwaway modules that use every member of `app`.
const test = require('node:test');
const assert = require('node:assert');
const { WIN } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');

const box = createHarness('gdmod-');
const dir = P.join(box.tmp, 'modules');
fs.mkdirSync(dir);

fs.writeFileSync(P.join(dir, 'probe.js'), `
exports.register = (app) => {
  const seen = [];
  app.events.on('workspace', (ws) => seen.push(ws.id));
  app.hooks.on(() => {});
  app.hooks.onStatusline(() => {});
  app.beforeComplete.add(({ task }) => { if (task.id === 'unfit') throw new app.HttpError(409, 'not yet', { unfit: true }); });
  app.route('POST', '/probe/complete', async (req) => { await app.beforeComplete.run({ task: await app.readJson(req), workspaceId: null }); return { ok: true }; });
  app.route('GET', '/probe/echo', (req, res, query) => ({ q: query.get('q'), members: Object.keys(app).sort() }));
  app.route('POST', '/probe/body', async (req) => app.readJson(req, 100));
  app.route('POST', '/probe/fail', () => { throw new app.HttpError(418, 'no coffee', { teapot: true }); });
  app.route('GET', '/probe/crash', () => { throw new Error('secret internals'); });
  app.route('GET', '/probe/raw', (req, res) => { res.writeHead(202, { 'Content-Type': 'text/plain' }); res.end('raw'); });
  app.route('GET', '/probe/state', () => {
    app.store.set('count', (app.store.get('count') || 0) + 1);
    app.store.update('log', (log) => [...(log || []), 'hit']);
    app.events.emit('probe', { n: app.store.get('count') });
    return { count: app.store.get('count'), log: app.store.get('log'), files: app.cfg.filesRoot, state: app.cfg.stateDir };
  });
  app.route('GET', '/probe/data', async () => ({
    workspaces: app.workspaces.list(), one: app.workspaces.get('nope'), projects: app.projects.list(), project: app.projects.get('nope'),
    sessions: await app.sessions.list(), path: (() => { try { return app.workspaces.path('nope'); } catch (e) { return e.status; } })(),
    seen, PATH: await app.resolvePath()
  }));
  app.route('GET', '/probe/agents', async () => (await app.agents.list()).map((a) => app.agents.get(a.id).id));
  app.route('POST', '/probe/session', async (req) => {
    const { s } = await app.readJson(req);
    await app.sessions.send({ s, text: 'echo from-module', enter: true });
    // The shell may still be starting: what was typed shows when it reads it.
    let screen;
    for (const until = Date.now() + 15000; ;) {
      screen = await app.sessions.peek(s, 20);
      if (/from-module/.test(screen.text) || Date.now() > until) return { screen };
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  app.route('POST', '/probe/ws', async (req) => {
    const { op, id, opts } = await app.readJson(req);
    if (op === 'create') return app.workspaces.create(opts);
    if (op === 'update') return app.workspaces.update(id, opts);
    return app.workspaces.archive(id);
  });
  app.route('POST', '/probe/notify', async (req) => app.notify(await app.readJson(req)));
  // Standard input, then two variables, then exit status 3.
  app.route('GET', '/probe/exec', () => app.exec(process.execPath, ['-e', 'process.stdin.pipe(process.stdout, { end: false }); ' +
    'process.stdin.on("end", () => { process.stdout.write(process.env.EXTRA + "|" + (process.env.GHOSTDEV_BASIC_AUTH || "")); process.exitCode = 3; });'],
    { input: 'in:', env: { EXTRA: 'yes' }, cwd: app.cfg.filesRoot, timeout: 5000 }));
};
`);
fs.writeFileSync(P.join(dir, 'broken.js'), 'throw new Error("boom at load");\n');
fs.writeFileSync(P.join(dir, 'clash.js'), `exports.register = (app) => app.route('GET', '/healthz', () => ({}));\n`);
fs.writeFileSync(P.join(dir, 'notes.txt'), 'not a module');

let app;
const errors = [];
test.before(async () => {
  const log = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try { app = await box.boot({}, { modulesDir: dir }); } finally { console.error = log; }
});
test.after(box.cleanup);

test('broken modules are reported and skipped, the rest load', async () => {
  assert.deepStrictEqual(app.server.app.modules, ['probe']);
  assert.ok(errors.some((e) => e.includes('broken.js') && e.includes('boom at load')));
  assert.ok(errors.some((e) => e.includes('clash.js') && e.includes('already registered')));
  assert.strictEqual((await app.api('GET', '/healthz')).json.ok, true);
});

test('routes get the same guards and error handling as the core', async () => {
  const echo = (await app.api('GET', '/probe/echo?q=a%20b')).json;
  assert.strictEqual(echo.q, 'a b');
  assert.deepStrictEqual(echo.members, ['HttpError', 'access', 'agentRoute', 'agents', 'assistantRoute', 'auth', 'beforeComplete', 'bundles', 'cfg', 'conversations', 'events', 'exec', 'front', 'hookRoute', 'hooks', 'humanWaits', 'inUse', 'inspector', 'keepAwake', 'keepStopped', 'machine', 'models', 'needsUser', 'notices', 'notify', 'projects', 'providers', 'publicRoute', 'quietFinish', 'readJson', 'resolvePath', 'reveal', 'route', 'server', 'sessions', 'store', 'succeeded', 'telegram', 'terminal', 'unattended', 'usage', 'workspaces']);
  assert.strictEqual((await app.api('POST', '/probe/body', { body: {}, headers: { 'X-Ghostdev': '0' } })).status, 403);
  assert.strictEqual((await app.api('GET', '/probe/echo', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.strictEqual((await app.api('POST', '/probe/echo', { body: {} })).status, 405);
  assert.deepStrictEqual((await app.api('POST', '/probe/body', { body: { a: 1 } })).json, { a: 1 });
  assert.strictEqual((await app.api('POST', '/probe/body', { body: { a: 'x'.repeat(200) } })).status, 413);
  assert.strictEqual((await app.api('POST', '/probe/body', { body: '[1]' })).status, 400);
  const fail = await app.api('POST', '/probe/fail', { body: {} });
  assert.strictEqual(fail.status, 418);
  assert.deepStrictEqual(fail.json, { error: 'no coffee', teapot: true });
  const log = console.error;
  console.error = () => {};
  const crash = await app.api('GET', '/probe/crash').finally(() => { console.error = log; });
  assert.strictEqual(crash.status, 500);
  assert.deepStrictEqual(crash.json, { error: 'internal error', code: 'server.internal', params: {} });
  assert.deepStrictEqual((await app.api('POST', '/probe/complete', { body: { id: 'fine' } })).json, { ok: true });
  const refused = await app.api('POST', '/probe/complete', { body: { id: 'unfit' } });
  assert.deepStrictEqual([refused.status, refused.json], [409, { error: 'not yet', unfit: true }]);
  const raw = await app.api('GET', '/probe/raw');
  assert.strictEqual(raw.status, 202);
  assert.strictEqual(raw.text, 'raw');
});

test('every agent can be read by a module, whatever its definition holds', async () => {
  const ids = await app.get('/probe/agents');
  for (const id of ['claude', 'codex', 'gemini', 'antigravity', 'qwen', 'shell']) assert.ok(ids.includes(id), id);
});

test('store is namespaced per module, events reach SSE clients', async () => {
  const stream = app.subscribe();
  await stream.wait('sessions');
  await app.api('GET', '/probe/state');
  const second = (await app.api('GET', '/probe/state')).json;
  assert.strictEqual(second.count, 2);
  assert.deepStrictEqual(second.log, ['hit', 'hit']);
  assert.strictEqual(second.files, box.root);
  await stream.wait('probe', (p) => p.n === 2);
  assert.deepStrictEqual(app.server.app.parts.store.get('mod:probe:count'), 2);
  stream.close();
});

test('workspaces, projects, sessions and exec', async () => {
  const created = (await app.post('/workspaces/create', { kind: 'dir', path: '.', name: 'here' })).json;
  await app.status(created.id, 'ready');
  const data = (await app.api('GET', '/probe/data')).json;
  assert.deepStrictEqual(data.workspaces.map((w) => w.id), [created.id]);
  assert.strictEqual(data.one, null);
  assert.strictEqual(data.project, null);
  assert.deepStrictEqual(data.projects, []);
  assert.strictEqual(data.path, 404);
  assert.ok(data.seen.includes(created.id));
  assert.ok(WIN ? /\\system32/i.test(data.PATH) : data.PATH.includes('/usr/bin'));
  assert.strictEqual(data.sessions.length, 1);

  const sent = (await app.post('/probe/session', { s: data.sessions[0].name })).json;
  assert.match(JSON.stringify(sent.screen), /from-module/);

  const run = (await app.api('GET', '/probe/exec')).json;
  assert.deepStrictEqual(run, { stdout: 'in:yes|', stderr: '', code: 3 });
});

test('modules create, update and archive workspaces with the route validation', async () => {
  const call = (body) => app.post('/probe/ws', body);
  const bad = await call({ op: 'create', opts: { projectId: 'nope', name: 'x' } });
  assert.strictEqual(bad.status, 404);
  assert.strictEqual((await call({ op: 'create', opts: { kind: 'bogus' } })).status, 400);
  assert.strictEqual((await call({ op: 'create' })).status, 400); // no options at all: not a crash
  fs.mkdirSync(P.join(box.root, 'mod'));
  const made = (await call({ op: 'create', opts: { kind: 'dir', path: 'mod', name: 'by module' } })).json;
  assert.strictEqual(made.status, 'creating');
  assert.ok(Array.isArray(made.sessions));
  assert.strictEqual(made.launch, undefined);
  await app.status(made.id, 'ready');
  const renamed = (await call({ op: 'update', id: made.id, opts: { note: 'n', id: 'other' } })).json;
  assert.strictEqual(renamed.id, made.id);
  assert.strictEqual(renamed.note, 'n');
  assert.strictEqual((await call({ op: 'update', id: 'nope', opts: {} })).status, 404);
  assert.strictEqual((await call({ op: 'archive', id: made.id })).json.status, 'archived');
  assert.strictEqual((await call({ op: 'archive', id: 'nope' })).status, 404);
});

test('notify keeps the code and params of a notice, for clients to translate', async () => {
  const stream = app.subscribe();
  await stream.wait('sessions');
  const coded = (await app.post('/probe/notify', { title: 'Nightly', body: 'Skipped.', code: 'automation.skipped', params: { name: 'Nightly', n: 2 } })).json;
  assert.deepStrictEqual([coded.code, coded.params], ['automation.skipped', { name: 'Nightly', n: 2 }]);
  await app.post('/probe/notify', { title: 'bare code', code: 'x.y' });
  await app.post('/probe/notify', { title: 'plain' });
  const live = await stream.wait('notice', (n) => n.title === 'Nightly');
  assert.deepStrictEqual([live.data.code, live.data.params, live.data.body], ['automation.skipped', { name: 'Nightly', n: 2 }, 'Skipped.']);
  stream.close();
  const stored = (await app.api('GET', '/notices')).json;
  assert.deepStrictEqual(stored.find((n) => n.title === 'Nightly').params, { name: 'Nightly', n: 2 });
  assert.deepStrictEqual(stored.find((n) => n.title === 'bare code').params, {});
  assert.ok(!('code' in stored.find((n) => n.title === 'plain')));
});

test('a server without a modules folder still starts', async () => {
  const other = await box.boot({ GHOSTDEV_STATE_DIR: `${box.tmp}/state-b` }, { modulesDir: P.join(box.tmp, 'none') });
  assert.deepStrictEqual(other.server.app.modules, []);
  await waitFor(async () => (await other.api('GET', '/healthz')).status === 200);
  await other.close();
});
