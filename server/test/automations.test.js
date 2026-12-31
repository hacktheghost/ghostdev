'use strict';
// The automations module over the real Module API, router, store and event bus, with a stand-in
// for the core's workspaces, projects and sessions and a clock the test moves.
process.env.TZ = 'UTC'; // messages and names use the server's clock
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { createRouter, sendError } = require('../lib/http');
const { createStore } = require('../lib/store');
const { createEvents } = require('../lib/events');
const { moduleApi } = require('../lib/modules');
const { createNotices } = require('../lib/notices');
const { HttpError } = require('../lib/http');
const automations = require('../modules/automations');

const HOUR = 3600000;
const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdauto-'));
let states = 0;
const open = new Set();

// A port the kernel picks: a fixed range shared with the other test files, which run at the same
// time, had them take each other's ports (docs/qa/flaky-tests.md).
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address().port); });
  });
}

// One "server process": `state` survives between two of them, the rest does not.
// No keep-alive: a later app may listen on the port an earlier one had.
// The core parts that the Module API's notify() and agents.check() reach.
function coreParts(events) {
  const unread = [];
  return {
    unread,
    notices: createNotices({ log: { append() {}, since: () => [] }, events }),
    agents: {
      async prepare(id, { permission, model }) {
        if (id !== 'fake') throw new HttpError(400, id === 'claude' ? 'Claude Code is not installed' : 'unknown agent');
        if (model === 'none') throw new HttpError(400, 'Fake agent does not take a model');
        if (permission === 'yolo') throw new HttpError(400, 'Fake agent has no yolo permission mode');
      }
    }
  };
}

async function boot({ state = P.join(tmp, `s${++states}`), at = Date.parse('2026-12-28T10:00:00Z'), env = {}, workspaces = [], core = {}, providers = null } = {}) {
  const clock = { at };
  const router = createRouter();
  const store = createStore(state);
  const events = createEvents();
  const emitted = [];
  for (const type of ['automation', 'automation-removed', 'automation-run', 'notice']) {
    events.on(type, (data) => emitted.push({ type, data: structuredClone(data) }));
  }
  const all = new Map(workspaces.map((w) => [w.id, w]));
  const sessions = [];
  const requests = [];
  let n = 0;
  const emit = (ws) => events.emit('workspace', Object.assign({}, ws));
  const fake = Object.assign({
    get: (id) => all.get(id) || null,
    list: () => [...all.values()],
    path: () => '/',
    async create(body) {
      requests.push(body);
      const ws = { id: `ws${String(++n + states * 100).padStart(6, '0')}`, projectId: body.projectId, name: body.name,
        agent: body.agent, parentId: body.parentId || null, status: 'creating' };
      all.set(ws.id, ws);
      emit(ws);
      return Object.assign({}, ws);
    }
  }, core);
  const projects = new Map([['proj0001', { id: 'proj0001', name: 'demo' }], ['proj0002', { id: 'proj0002', name: 'other' }]]);
  const parts = coreParts(events);
  const deps = {
    router, cfg: { env }, store, events, workspaces: fake, resolvePath: async () => '', notices: parts.notices, agents: parts.agents, providers,
    projects: { get: (id) => projects.get(id) || null, list: () => [...projects.values()] },
    sessions: { list: async () => sessions, send() {}, peek() {} }
  };
  const api = moduleApi('automations', deps);
  const notified = [];
  const notify = api.notify;
  api.notify = (notice) => { notified.push(structuredClone(notice)); return notify(notice); };
  const { engine } = automations.register(api, { now: () => clock.at, tickMs: HOUR, startDelayMs: HOUR });

  const server = http.createServer((req, res) => router.dispatch(req, res).catch((e) => sendError(req, res, e)));
  const port = await listen(server);
  const call = async (method, path, body, headers) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: Object.assign({ Connection: 'close' }, method === 'GET' ? {} : { 'X-Ghostdev': '1' }, headers)
    });
    return { status: res.status, json: await res.json() };
  };

  const self = {
    clock, engine, store, state, events, emitted, notified, requests, workspaces: all, sessions, projects, call,
    async ok(method, path, body) {
      const r = await call(method, path, body);
      assert.strictEqual(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
      return r.json;
    },
    save: (fields) => self.ok('POST', '/automations/save', Object.assign(
      { name: 'Nightly', project: 'proj0001', agent: 'fake', prompt: 'do it', trigger: { type: 'manual' } }, fields)),
    run: (a) => self.ok('POST', '/automations/run', { id: a.id }),
    runs: (a) => self.ok('GET', `/automations/runs?id=${a.id}`),
    get: async (a) => (await self.ok('GET', '/automations')).find((x) => x.id === a.id),
    set(id, fields) {
      const ws = Object.assign(all.get(id), fields);
      emit(ws);
    },
    remove(id) {
      all.delete(id);
      events.emit('workspace-removed', { id });
    },
    add(ws) {
      all.set(ws.id, ws);
      emit(ws);
    },
    // Move the clock, let the timer's work happen and wait for the runs it started.
    async advance(ms) {
      clock.at += ms;
      engine.tick();
      await engine.idle();
    },
    settle: async () => { await engine.idle(); await new Promise((r) => setImmediate(r)); await engine.idle(); },
    events_: (type) => emitted.filter((e) => e.type === type).map((e) => e.data),
    async close() {
      open.delete(self);
      engine.close();
      await store.flush();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  };
  open.add(self);
  return self;
}

test.after(async () => {
  for (const app of [...open]) await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('save: defaults, partial update, enable, disable, delete', async () => {
  const app = await boot();
  assert.deepStrictEqual(await app.ok('GET', '/automations'), []);
  const a = await app.save({ name: '  Nightly   deps ', trigger: { type: 'schedule', cron: ' 0  3 * * * ', tz: 'UTC' } });
  assert.match(a.id, /^[a-z0-9]{8}$/);
  assert.deepStrictEqual(a, {
    id: a.id, name: 'Nightly deps', enabled: true, project: 'proj0001', agent: 'fake', prompt: 'do it',
    model: null, base: null, permission: null, trigger: { type: 'schedule', cron: '0 3 * * *', tz: 'UTC' },
    limits: { maxConcurrent: 1, maxPerDay: 10 }, lastRun: null, nextRun: Date.parse('2026-12-29T03:00:00Z'),
    createdAt: app.clock.at, updatedAt: app.clock.at
  });
  assert.deepStrictEqual(app.events_('automation'), [a]);

  app.clock.at += 1000;
  const renamed = await app.ok('POST', '/automations/save', { id: a.id, name: 'Deps', model: 'sonnet', base: 'main', permission: 'auto', limits: { maxPerDay: 3 } });
  assert.strictEqual(renamed.name, 'Deps');
  assert.strictEqual(renamed.prompt, 'do it');
  assert.strictEqual(renamed.nextRun, a.nextRun);
  assert.deepStrictEqual(renamed.limits, { maxConcurrent: 1, maxPerDay: 3 });
  assert.deepStrictEqual([renamed.model, renamed.base, renamed.permission], ['sonnet', 'main', 'auto']);
  assert.strictEqual(renamed.createdAt, a.createdAt);
  const cleared = await app.ok('POST', '/automations/save', { id: a.id, model: null, base: '', permission: null });
  assert.deepStrictEqual([cleared.model, cleared.base, cleared.permission], [null, null, null]);

  const off = await app.ok('POST', '/automations/disable', { id: a.id });
  assert.deepStrictEqual([off.enabled, off.nextRun], [false, null]);
  const on = await app.ok('POST', '/automations/enable', { id: a.id });
  assert.deepStrictEqual([on.enabled, on.nextRun], [true, a.nextRun]);
  assert.strictEqual((await app.ok('POST', '/automations/enable', { id: a.id })).updatedAt, on.updatedAt);

  assert.deepStrictEqual(await app.ok('POST', '/automations/delete', { id: a.id }), { ok: true });
  assert.deepStrictEqual(await app.ok('GET', '/automations'), []);
  assert.deepStrictEqual(app.events_('automation-removed'), [{ id: a.id }]);
  await app.close();
});

test('every route validates its input', async () => {
  const app = await boot();
  const good = { name: 'n', project: 'proj0001', agent: 'fake', prompt: 'p', trigger: { type: 'manual' } };
  const cases = [
    [{ name: '' }, 'name'], [{ name: 'x'.repeat(61) }, 'name'], [{ name: 'a\u0007' }, 'name'], [{ name: 5 }, 'name'],
    [{ project: undefined }, 'project'], [{ project: 'nope' }, 'project'], [{ agent: undefined }, 'agent'],
    [{ agent: 'shell' }, 'agent'], [{ agent: '../x' }, 'agent'], [{ prompt: '  ' }, 'prompt'], [{ prompt: 'a\0' }, 'prompt'],
    [{ prompt: 'é'.repeat(33000) }, 'prompt'], [{ model: '--evil' }, 'model'], [{ base: '--upload-pack=x' }, 'base'],
    [{ permission: 'root' }, 'permission'], [{ permission: 'yolo' }, 'permission'], [{ model: 'none' }, 'model'],
    [{ agent: 'claude' }, 'agent'], [{ agent: 'nope' }, 'agent'], [{ enabled: 'yes' }, 'enabled'], [{ limits: 3 }, 'limits'],
    [{ limits: { maxConcurrent: 0 } }, 'limits.maxConcurrent'], [{ limits: { maxPerDay: 101 } }, 'limits.maxPerDay'],
    [{ trigger: undefined }, 'trigger'], [{ trigger: { type: 'cron' } }, 'trigger.type'],
    [{ trigger: { type: 'interval', minutes: 4 } }, 'trigger.minutes'], [{ trigger: { type: 'interval', minutes: 5.5 } }, 'trigger.minutes'],
    [{ trigger: { type: 'schedule' } }, 'trigger.cron'], [{ trigger: { type: 'schedule', cron: '61 * * * *' } }, 'trigger.cron'],
    [{ trigger: { type: 'schedule', cron: '* * * * *', tz: 'No/Where' } }, 'trigger.tz'],
    [{ trigger: { type: 'event', on: 'push' } }, 'trigger.on'], [{ trigger: { type: 'event', on: 'notice', filter: 'x' } }, 'trigger.filter'],
    [{ trigger: { type: 'event', on: 'notice', filter: { regex: 'a' } } }, 'trigger.filter'],
    [{ trigger: { type: 'event', on: 'notice', filter: { level: 'bad' } } }, 'trigger.filter'],
    [{ trigger: { type: 'event', on: 'workspace-ready', filter: { level: 'error' } } }, 'trigger.filter']
  ];
  for (const [change, field] of cases) {
    const r = await app.call('POST', '/automations/save', Object.assign({}, good, change));
    assert.strictEqual(r.status, 400, JSON.stringify(change).slice(0, 80));
    assert.strictEqual(r.json.field, field, `${JSON.stringify(change).slice(0, 80)} -> ${r.json.error}`);
    assert.ok(r.json.error);
    // Messages passed on from the core's agent check carry no code; ours always do.
    const fromCore = change.agent === 'claude' || change.agent === 'nope' || change.permission === 'yolo' || change.model === 'none';
    assert.strictEqual(typeof r.json.code, fromCore ? 'undefined' : 'string', `${field}: ${r.json.error}`);
    if (!fromCore) assert.strictEqual(typeof r.json.params, 'object');
  }
  const coded = async (change) => {
    const { code, params } = (await app.call('POST', '/automations/save', Object.assign({}, good, change))).json;
    return [code, params];
  };
  assert.deepStrictEqual(await coded({ trigger: { type: 'interval', minutes: 1 } }), ['interval.range', { min: 5, max: 527040 }]);
  assert.deepStrictEqual(await coded({ limits: { maxPerDay: 0 } }), ['number.range', { min: 1, max: 100 }]);
  assert.deepStrictEqual(await coded({ project: 'nope' }), ['project.unknown', {}]);
  for (const path of ['save', 'delete', 'enable', 'disable', 'run']) {
    const r = await app.call('POST', `/automations/${path}`, { id: 'missing0' });
    assert.deepStrictEqual([r.status, r.json.code], [404, 'automation.notFound'], path);
    assert.strictEqual((await app.call('POST', `/automations/${path}`, { id: 'missing0' }, { 'X-Ghostdev': '0' })).status, 403);
  }
  assert.strictEqual((await app.call('GET', '/automations/runs')).status, 404);
  assert.strictEqual((await app.call('GET', '/automations/runs?id=missing0')).status, 404);
  assert.deepStrictEqual(await app.ok('GET', '/automations'), []);

  for (let i = 0; i < 100; i++) await app.save({ name: `a${i}` });
  const full = await app.call('POST', '/automations/save', good);
  assert.deepStrictEqual([full.status, full.json.limit, full.json.code, full.json.params], [409, true, 'automation.limit', { max: 100 }]);
  await app.close();
});

test('preview-schedule lists the next five times', async () => {
  const app = await boot();
  const preview = (trigger) => app.call('POST', '/automations/preview-schedule', { trigger });
  const cron = await preview({ type: 'schedule', cron: '0 9 * * mon-fri', tz: 'UTC' });
  assert.deepStrictEqual(cron.json, {
    tz: 'UTC', next: ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-04'].map((d) => Date.parse(`${d}T09:00:00Z`))
  });
  const interval = await preview({ type: 'interval', minutes: 30 });
  assert.deepStrictEqual(interval.json.next, [1, 2, 3, 4, 5].map((i) => app.clock.at + i * 30 * 60000));
  assert.deepStrictEqual((await preview({ type: 'manual' })).json.next, []);
  assert.deepStrictEqual((await preview({ type: 'event', on: 'notice' })).json.next, []);
  const bad = await preview({ type: 'schedule', cron: 'every day' });
  assert.deepStrictEqual([bad.status, bad.json.field], [400, 'trigger.cron']);
  assert.match(bad.json.error, /expected 5 fields/);
  assert.deepStrictEqual([bad.json.code, bad.json.params], ['cron.fields', { count: 2 }]);
  assert.strictEqual((await preview(undefined)).status, 400);
  await app.close();
});

test('a manual run creates a workspace with the automation options', async () => {
  const app = await boot();
  const a = await app.save({ model: 'haiku', base: 'main', permission: 'manual', enabled: false, trigger: { type: 'schedule', cron: '0 0 * * *', tz: 'UTC' } });
  const run = await app.run(a);
  const [request] = app.requests;
  assert.deepStrictEqual(request, {
    projectId: 'proj0001', name: 'Nightly 2026-12-28 10:00', agent: 'fake', prompt: 'do it', model: 'haiku', base: 'main', permission: 'manual'
  });
  assert.deepStrictEqual(run, {
    id: run.id, automation: a.id, startedAt: app.clock.at, workspace: [...app.workspaces.keys()][0], status: 'started',
    reason: null, reasonCode: null, reasonParams: null, trigger: 'manual'
  });
  assert.deepStrictEqual(await app.runs(a), [run]);
  const { automation, ...last } = run;
  assert.deepStrictEqual((await app.get(a)).lastRun, last);
  assert.deepStrictEqual(app.events_('automation-run'), [run]);
  assert.deepStrictEqual(app.events_('notice'), []);
  await app.close();
});

test('failures are recorded and announced, without repeating the notice', async () => {
  let message = 'base "nope" does not exist';
  const app = await boot({ core: { create: async () => { throw new Error(message); } } });
  const a = await app.save({ prompt: 'the secret prompt' });
  const run = await app.run(a);
  assert.deepStrictEqual([run.status, run.reason, run.workspace], ['failed', message, null]);
  await app.run(a);
  const notices = app.events_('notice');
  assert.strictEqual(notices.length, 1);
  assert.deepStrictEqual([notices[0].level, notices[0].title, notices[0].body], ['error', 'Nightly', `Automation run failed: ${message}`]);
  assert.deepStrictEqual([notices[0].workspaceId, notices[0].session], [null, null]);
  assert.deepStrictEqual([run.reasonCode, run.reasonParams], ['create.failed', { message }]);
  assert.deepStrictEqual([app.notified[0].code, app.notified[0].params],
    ['automation.failed', { automationId: a.id, name: 'Nightly', runId: run.id, reasonCode: 'create.failed', reasonParams: { message } }]);
  assert.ok(!JSON.stringify([app.events_('notice'), app.notified]).includes('secret prompt'));
  assert.strictEqual((await app.runs(a)).length, 2, 'manual runs are always recorded');

  app.projects.delete('proj0001');
  const orphan = await app.run(a);
  assert.deepStrictEqual([orphan.reason, orphan.reasonCode, orphan.reasonParams], ['the project no longer exists', 'project.gone', {}]);
  assert.strictEqual((await app.call('POST', '/automations/save', { id: a.id, enabled: false })).status, 200, 'still editable');
  await app.close();
});

test('a workspace that cannot be set up turns its run into a failure', async () => {
  const app = await boot();
  const a = await app.save({});
  const run = await app.run(a);
  app.set(run.workspace, { status: 'error', error: 'the setup command failed (exit status 1)' });
  const [updated] = await app.runs(a);
  assert.deepStrictEqual([updated.id, updated.status, updated.reason], [run.id, 'failed', 'the setup command failed (exit status 1)']);
  assert.deepStrictEqual([updated.reasonCode, updated.reasonParams], ['workspace.failed', { message: updated.reason }]);
  assert.strictEqual((await app.get(a)).lastRun.status, 'failed');
  assert.strictEqual(app.events_('automation-run').length, 2);
  await app.close();
});

test('concurrency counts workspaces that are still working', async () => {
  const app = await boot();
  const a = await app.save({ limits: { maxConcurrent: 1 } });
  const first = await app.run(a);
  const skipped = await app.run(a);
  assert.deepStrictEqual([skipped.status, skipped.reason], ['skipped', 'concurrency limit reached (1 still working)']);
  assert.deepStrictEqual([skipped.reasonCode, skipped.reasonParams], ['limit.concurrent', { max: 1 }]);
  assert.deepStrictEqual([app.notified[0].code, app.notified[0].params.reasonCode], ['automation.skipped', 'limit.concurrent']);
  assert.deepStrictEqual(app.events_('notice').map((n) => [n.level, n.body]),
    [['info', 'Automation run skipped: concurrency limit reached (1 still working)']]);

  app.set(first.workspace, { status: 'ready' });
  assert.strictEqual((await app.run(a)).status, 'skipped', 'the agent is still starting');
  app.clock.at += 61000;
  app.sessions.push({ workspaceId: first.workspace, state: 'busy' });
  assert.strictEqual((await app.run(a)).status, 'skipped');
  app.sessions[0].state = 'perms';
  assert.strictEqual((await app.run(a)).status, 'skipped', 'waiting for approval still holds the slot');
  app.sessions[0].state = 'input';
  const second = await app.run(a);
  assert.strictEqual(second.status, 'started');
  app.set(second.workspace, { status: 'archived' });
  assert.strictEqual((await app.run(a)).status, 'started');
  await app.close();
});

test('two runs asked at once cannot both pass the limit', async () => {
  const app = await boot();
  const a = await app.save({});
  const results = await Promise.all([app.run(a), app.run(a), app.run(a)]);
  assert.deepStrictEqual(results.map((r) => r.status).sort(), ['skipped', 'skipped', 'started']);
  assert.strictEqual(app.requests.length, 1);
  await app.close();
});

test('the global limit and the daily limit', async () => {
  const app = await boot({ env: { GHOSTDEV_AUTO_MAX: '2' } });
  const [a, b, c] = [await app.save({ name: 'a' }), await app.save({ name: 'b' }), await app.save({ name: 'c', limits: { maxPerDay: 2, maxConcurrent: 10 } })];
  await app.run(a);
  await app.run(b);
  const third = await app.run(c);
  assert.deepStrictEqual([third.status, third.reason], ['skipped', 'global limit of 2 working automation workspaces reached']);
  assert.deepStrictEqual([third.reasonCode, third.reasonParams], ['limit.global', { max: 2 }]);

  for (const id of [...app.workspaces.keys()]) app.remove(id);
  for (let i = 0; i < 2; i++) {
    const run = await app.run(c);
    assert.strictEqual(run.status, 'started');
    app.remove(run.workspace);
  }
  const daily = await app.run(c);
  assert.deepStrictEqual([daily.reason, daily.reasonCode, daily.reasonParams],
    ['daily limit reached (2 in 24 hours)', 'limit.daily', { max: 2, hours: 24 }]);
  app.clock.at += 24 * HOUR;
  assert.strictEqual((await app.run(c)).status, 'started');
  await app.close();
});

test('the default global limit is four', async () => {
  const app = await boot({ env: { GHOSTDEV_AUTO_MAX: 'lots' } });
  const a = await app.save({ limits: { maxConcurrent: 10 } });
  const results = [];
  for (let i = 0; i < 5; i++) results.push((await app.run(a)).status);
  assert.deepStrictEqual(results, ['started', 'started', 'started', 'started', 'skipped']);
  await app.close();
});

test('interval and schedule triggers run from the one timer', async () => {
  const app = await boot();
  const every = await app.save({ name: 'every', trigger: { type: 'interval', minutes: 15 }, limits: { maxConcurrent: 10 } });
  const daily = await app.save({ name: 'daily', trigger: { type: 'schedule', cron: '30 10 * * *', tz: 'UTC' } });
  const start = app.clock.at;
  await app.advance(14 * 60000);
  assert.strictEqual(app.requests.length, 0);
  await app.advance(60000);
  assert.strictEqual(app.requests.length, 1);
  assert.strictEqual((await app.get(every)).nextRun, start + 30 * 60000);
  await app.advance(1000);
  assert.strictEqual(app.requests.length, 1, 'once per slot');
  await app.advance(15 * 60000);
  assert.deepStrictEqual((await app.runs(daily)).map((r) => [r.status, r.trigger]), [['started', 'schedule']]);
  assert.strictEqual((await app.get(daily)).nextRun, Date.parse('2026-12-29T10:30:00Z'));
  assert.strictEqual((await app.runs(every)).length, 2);

  await app.ok('POST', '/automations/disable', { id: every.id });
  await app.advance(HOUR);
  assert.strictEqual((await app.runs(every)).length, 2);
  await app.close();
});

test('the real timer fires on its own', async () => {
  const app = await boot();
  app.engine.close();
  // A second engine on the same state, with the real clock and a short tick.
  await app.save({ trigger: { type: 'manual' } });
  const events = createEvents();
  const store = createStore(P.join(tmp, `s${++states}`));
  const at = Date.now();
  store.set('mod:automations:automations', {
    timed: {
      id: 'timed', name: 't', enabled: true, project: 'p', agent: 'fake', prompt: 'x', trigger: { type: 'interval', minutes: 5 },
      limits: { maxConcurrent: 1, maxPerDay: 1 }, lastRun: null, nextRun: at + 300, createdAt: at, updatedAt: at
    }
  });
  const made = [];
  const { engine } = automations.register(moduleApi('automations', Object.assign(coreParts(events), {
    router: createRouter(), cfg: { env: {} }, store, events, resolvePath: async () => '',
    workspaces: { get: () => null, list: () => [], create: async (body) => { made.push(body); return { id: 'abcd0000' }; } },
    projects: { get: () => ({ id: 'p' }) }, sessions: { list: async () => [] }
  })), { tickMs: 100, startDelayMs: 10 });
  for (let i = 0; i < 100 && !made.length; i++) await new Promise((r) => setTimeout(r, 50));
  events.emit('shutdown', {});
  assert.strictEqual(made.length, 1);
  assert.ok(Date.now() - at < 5000);
  await app.close();
});

test('state survives a restart; a recent miss runs once, an old one is skipped with the reason', async () => {
  const first = await boot();
  const cron = (name, expr) => first.save({ name, trigger: { type: 'schedule', cron: expr, tz: 'UTC' }, limits: { maxConcurrent: 10 } });
  const recent = await cron('recent', '*/10 * * * *');  // misses many, the last one minutes ago
  const late = await cron('late', '0 11 * * *');        // missed 3.5 h before the restart
  const slow = await first.save({ name: 'slow', trigger: { type: 'interval', minutes: 180 } }); // due 1.5 h before
  const manual = await first.save({ name: 'manual' });
  const made = await first.run(manual);
  await first.close();

  const second = await boot({ state: first.state, at: Date.parse('2026-12-28T14:35:00Z'), workspaces: [...first.workspaces.values()] });
  assert.strictEqual((await second.ok('GET', '/automations')).length, 4);
  assert.deepStrictEqual(await second.runs(manual), [made]);
  await second.advance(0);
  assert.strictEqual(second.requests.length, 1);
  assert.strictEqual(second.requests[0].name, 'recent 2026-12-28 14:35');
  assert.strictEqual((await second.get(recent)).nextRun, Date.parse('2026-12-28T14:40:00Z'));
  const [missedLate] = await second.runs(late);
  assert.deepStrictEqual([missedLate.status, missedLate.workspace], ['skipped', null]);
  assert.match(missedLate.reason, /^missed: due 2026-12-28 11:00, more than 1 hour ago/);
  assert.deepStrictEqual([missedLate.reasonCode, missedLate.reasonParams],
    ['missed', { due: Date.parse('2026-12-28T11:00:00Z'), tz: 'UTC', graceMinutes: 60 }]);
  assert.strictEqual((await second.get(late)).nextRun, Date.parse('2026-12-29T11:00:00Z'));
  const [missedSlow] = await second.runs(slow);
  assert.match(missedSlow.reason, /^missed: due 2026-12-28 13:00/);
  assert.strictEqual((await second.get(slow)).nextRun, Date.parse('2026-12-28T17:35:00Z'));
  assert.deepStrictEqual(second.events_('notice'), [], 'a miss is not a limit');
  await second.advance(1000);
  assert.strictEqual(second.requests.length, 1, 'at most once');
  await second.close();
});

test('clock jumps: forward runs once, backward does not run a slot again', async () => {
  const app = await boot({ at: Date.parse('2026-12-28T10:00:00Z') });
  const a = await app.save({ trigger: { type: 'schedule', cron: '0 * * * *', tz: 'UTC' }, limits: { maxConcurrent: 10 } });
  await app.advance(5 * HOUR + 60000); // forward: 15:01, the 15:00 slot is recent
  assert.strictEqual(app.requests.length, 1);
  await app.advance(-30 * 60000); // back to 14:31
  assert.strictEqual(app.requests.length, 1);
  assert.strictEqual((await app.get(a)).nextRun, Date.parse('2026-12-28T16:00:00Z'));
  await app.advance(30 * 60000); // 15:01 again
  assert.strictEqual(app.requests.length, 1);
  await app.advance(HOUR); // 16:01
  assert.strictEqual(app.requests.length, 2);
  await app.close();
});

test('event triggers: transitions only, filters, and never from automation workspaces', async () => {
  const old = { id: 'old00000', projectId: 'proj0001', name: 'already ready', status: 'ready' };
  const app = await boot({ workspaces: [old] });
  const event = (name, on, filter, project = 'proj0001') => app.save({
    name, project, limits: { maxConcurrent: 10, maxPerDay: 100 }, trigger: { type: 'event', on, filter }
  });
  const ready = await event('review', 'workspace-ready', { project: 'proj0001', contains: 'FIX' });
  const archived = await event('cleanup', 'workspace-archived');
  const count = () => app.requests.length;

  app.set('old00000', { name: 'fix old' }); // still ready: not a transition
  await app.settle();
  assert.strictEqual(count(), 0);

  app.add({ id: 'user0001', projectId: 'proj0001', name: 'fix login', agent: 'claude', status: 'creating' });
  app.set('user0001', { status: 'ready' });
  app.set('user0001', { unread: true });
  await app.settle();
  assert.strictEqual(count(), 1, 'once per transition');
  assert.strictEqual((await app.runs(ready))[0].trigger, 'event');

  app.add({ id: 'user0002', projectId: 'proj0002', name: 'fix other', status: 'creating' }); // wrong project
  app.set('user0002', { status: 'ready' });
  app.add({ id: 'user0003', projectId: 'proj0001', name: 'feature', status: 'creating' }); // name filter
  app.set('user0003', { status: 'ready' });
  await app.settle();
  assert.strictEqual(count(), 1);

  // The workspace the automation created becomes ready and is archived: no chain.
  const own = (await app.runs(ready))[0].workspace;
  app.set(own, { name: 'fix again', status: 'ready' });
  app.set(own, { status: 'archived' });
  await app.settle();
  assert.strictEqual(count(), 1);
  assert.deepStrictEqual(await app.runs(archived), []);
  // Nor from a child that its agent created.
  app.add({ id: 'child001', parentId: own, projectId: 'proj0001', name: 'fix child', status: 'creating' });
  app.set('child001', { status: 'ready' });
  await app.settle();
  assert.strictEqual(count(), 1);

  app.set('user0001', { status: 'archived' });
  await app.settle();
  assert.strictEqual(count(), 2);
  assert.strictEqual((await app.runs(archived)).length, 1);

  // Disabled automations hear nothing.
  await app.ok('POST', '/automations/disable', { id: archived.id });
  app.set('user0002', { status: 'archived' });
  await app.settle();
  assert.strictEqual(count(), 2);
  await app.close();
});

test('event triggers on notices ignore the module notices and automation workspaces', async () => {
  const app = await boot({ workspaces: [{ id: 'user0001', projectId: 'proj0001', name: 'api', status: 'ready' }] });
  const a = await app.save({ trigger: { type: 'event', on: 'notice', filter: { level: 'error' } }, limits: { maxConcurrent: 1 } });
  const notice = (fields) => app.events.emit('notice', Object.assign({ id: 'n', ts: 1, level: 'error', workspaceId: null, title: 'x', body: 'y' }, fields));
  notice({ level: 'attention' });
  await app.settle();
  assert.strictEqual(app.requests.length, 0);
  notice({ workspaceId: 'user0001' });
  await app.settle();
  assert.strictEqual(app.requests.length, 1);
  const own = (await app.runs(a))[0].workspace;
  notice({ workspaceId: own });
  notice({ workspaceId: 'gone0000' });
  await app.settle();
  assert.strictEqual((await app.runs(a)).length, 1);

  // Over the limit: one skip and one notice, which must not feed the trigger again.
  await app.ok('POST', '/automations/save', { id: a.id, trigger: { type: 'event', on: 'notice' } });
  for (let i = 0; i < 5; i++) {
    notice({ id: `n${i}` });
    await app.settle();
  }
  assert.deepStrictEqual((await app.runs(a)).map((r) => r.status), ['skipped', 'started']);
  assert.strictEqual(app.events_('notice').filter((n) => n.title === 'Nightly').length, 1);
  await app.close();
});

test('the workspace that triggered a run is still refused after a restart', async () => {
  const first = await boot();
  const a = await first.save({ trigger: { type: 'event', on: 'workspace-archived' } });
  const run = await first.run(a);
  await first.close();
  const second = await boot({ state: first.state, at: first.clock.at + HOUR, workspaces: [...first.workspaces.values()] });
  second.set(run.workspace, { status: 'archived' });
  await second.settle();
  assert.strictEqual(second.requests.length, 0);
  await second.close();
});

test('only the last 50 runs are kept', async () => {
  const app = await boot();
  const a = await app.save({ limits: { maxPerDay: 100, maxConcurrent: 10 } });
  for (let i = 0; i < 55; i++) {
    app.clock.at += 1000;
    const run = await app.run(a);
    if (run.workspace) app.remove(run.workspace);
  }
  const runs = await app.runs(a);
  assert.strictEqual(runs.length, 50);
  assert.strictEqual(runs[0].startedAt, app.clock.at, 'newest first');
  await app.close();
});

test('an agent of a model provider: a scheduled run waits for the lower price, and none starts at its cap', async () => {
  const low = Date.parse('2026-12-28T12:00:00Z');
  let budget = { name: 'DeepSeek', state: 'ok', by: null };
  const providers = { deferUntil: (id, at) => (at < low ? low : null), budget: () => budget };
  const app = await boot({ providers });
  const a = await app.save({ trigger: { type: 'interval', minutes: 60 } });
  await app.advance(61 * 60000);
  assert.strictEqual(app.requests.length, 0);
  assert.strictEqual((await app.get(a)).nextRun, low, 'the list says when');
  assert.strictEqual((await app.runs(a)).length, 0, 'waiting is not a missed run');
  await app.run(a);
  await app.settle();
  assert.strictEqual(app.requests.length, 1, 'a run asked for by hand does not wait');
  for (const id of app.workspaces.keys()) app.remove(id); // that one is over
  await app.advance(61 * 60000);
  assert.strictEqual(app.requests.length, 2);
  assert.strictEqual((await app.get(a)).deferred, undefined);
  for (const id of app.workspaces.keys()) app.remove(id);
  budget = { name: 'DeepSeek', state: 'reached', by: 'day', day: { spent: 2.1, cap: 2, resetsAt: low } };
  await app.run(a);
  await app.settle();
  const [last] = await app.runs(a);
  assert.deepStrictEqual([last.status, last.reasonCode, last.reasonParams.cap, app.requests.length], ['skipped', 'provider.capDay', 2, 2]);
  await app.close();
});
