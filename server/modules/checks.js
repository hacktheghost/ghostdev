'use strict';
// Verification loops: a project's checks, run in a workspace by hand, after an agent's turn, or
// before a task counts as done. Routes under /checks and /agent/checks; SSE `check-run`, `checks`.
const P = require('path');
const { createJournal } = require('./shared/journal');
const { createConfig } = require('./checks/config');
const { createRunner } = require('./checks/runner');
const { createFingerprints } = require('./checks/fingerprint');
const { createAuto } = require('./checks/auto');

const BODY = 64 * 1024;
const WS_RE = /^[a-z0-9]{8}$/;
const KEEP = 200;       // runs per workspace
const PER_CHECK = 20;
const DAYS = 14;
const OUTPUT_KB = 16;
const PARALLEL = 4;

// A run still waiting or running in the file belongs to a server that stopped meanwhile.
const repair = (runs) => {
  for (const r of runs) {
    if (r.status !== 'running' && r.status !== 'queued') continue;
    Object.assign(r, { status: 'error', error: 'interrupted by a server restart', endedAt: r.endedAt || r.startedAt || r.at });
  }
};
const publicRun = (run) => {
  const { tree, endTree, timeoutSec, at, ...rest } = run;
  return Object.assign(rest, { queuedAt: at });
};
const matches = (run, tree) => run.tree === tree || run.endTree === tree;
const finished = (r) => r.status !== 'running' && r.status !== 'queued' && !r.canceled;
// The latest run of a check that says something about the code.
const lastOf = (log, check) => {
  for (let i = log.items.length - 1; i >= 0; i--) if (log.items[i].check === check && finished(log.items[i])) return log.items[i];
  return null;
};

exports.register = (app, options = {}) => {
  const env = app.cfg.env;
  const positive = (key, fallback) => (Number(env[key]) > 0 ? Number(env[key]) : fallback);
  const dir = P.join(app.cfg.stateDir, 'checks');
  const config = createConfig(app);
  const history = createJournal(dir, { keep: KEEP, maxAgeMs: DAYS * 86400000, group: { field: 'check', max: PER_CHECK }, repair });
  const prints = createFingerprints({ app, tmpDir: P.join(app.cfg.stateDir, 'tmp') });

  let closed = false;
  function save(run) {
    if (closed || !app.workspaces.get(run.ws)) return;
    history.open(run.ws).then((log) => log.put(run)).catch((e) => console.error(`[checks] ${e.message}`));
    app.events.emit('check-run', publicRun(run));
  }
  async function prepare(run) {
    const cwd = app.workspaces.path(run.ws);
    run.tree = await prints.of(run.ws, { fresh: true });
    const environment = Object.assign({}, env, { PATH: await app.resolvePath(), GHOSTDEV_WORKSPACE: run.ws, GHOSTDEV_CHECK: run.name });
    return { cwd, env: environment };
  }
  // A check may write files itself: what it left behind counts as checked too.
  async function seal(run) {
    run.endTree = app.workspaces.get(run.ws) ? await prints.of(run.ws, { fresh: true }).catch(() => null) : null;
  }
  const runner = createRunner({
    save, prepare, seal, done: async (run) => { if (app.workspaces.get(run.ws)) auto.report(run); },
    outputBytes: positive('GHOSTDEV_CHECK_OUTPUT_KB', OUTPUT_KB) * 1024,
    parallel: positive('GHOSTDEV_CHECKS_MAX', PARALLEL)
  });
  const auto = createAuto({ app, config, runner, history, prints, lastOf, matches, debounceMs: options.debounceMs });

  const fail = (status, message, code, params = {}) => new app.HttpError(status, message, { code, params });
  function projectOf(id) {
    const project = typeof id === 'string' ? app.projects.get(id) : null;
    if (!project) throw fail(404, 'no such project', 'project.notFound');
    return project.id;
  }
  function workspace(id) {
    if (!id) throw fail(400, 'ws is required', 'check.wsRequired');
    const ws = WS_RE.test(id) ? app.workspaces.get(id) : null;
    if (!ws) throw fail(404, 'no such workspace', 'workspace.notFound');
    if (!ws.projectId) throw fail(409, 'this workspace belongs to no project, so it has no checks', 'check.noProject');
    return ws;
  }
  function runnable(id) {
    const ws = workspace(id);
    if (ws.status !== 'ready' && ws.status !== 'error') throw fail(409, 'the workspace is not ready', 'check.notReady', { status: ws.status });
    return ws;
  }

  // Run the named check, or all. `reuse`: a check that passed on the same code is not run again.
  async function runChecks(ws, { id, name }, trigger, { session = null, reuse = false } = {}) {
    const all = config.of(ws.projectId).checks;
    const checks = id || name ? [config.find(ws.projectId, { id, name })] : all;
    if (!checks.length) throw fail(409, 'this project has no checks yet', 'check.none');
    const log = await history.open(ws.id);
    const tree = reuse ? await prints.of(ws.id, { fresh: true }) : null;
    return checks.map((check) => {
      const last = reuse && !runner.pendingOf(ws.id, check.id) ? lastOf(log, check.id) : null;
      if (last && last.status === 'passed' && matches(last, tree)) return Object.assign(publicRun(last), { reused: true });
      return publicRun(runner.start({ ws: ws.id, check, trigger, session }));
    });
  }

  async function status(ws) {
    const { checks, feedback } = config.of(ws.projectId);
    const log = await history.open(ws.id);
    const tree = checks.length ? await prints.of(ws.id).catch(() => null) : null;
    return {
      ws: ws.id,
      project: ws.projectId,
      feedback,
      checks: checks.map((check) => {
        const last = lastOf(log, check.id);
        const pending = runner.pendingOf(ws.id, check.id);
        return Object.assign({}, check, {
          last: last && publicRun(last),
          fresh: last && tree ? matches(last, tree) : null,
          pending: pending && publicRun(runner.live(pending))
        });
      })
    };
  }

  // A run of this workspace by id, or the latest one of the check called `name`.
  async function findRun(ws, id, name) {
    const log = await history.open(ws.id);
    const check = name ? config.find(ws.projectId, { name }).id : null;
    const run = id ? log.get(id) : runner.pendingOf(ws.id, check) || lastOf(log, check);
    if (!run) throw fail(404, id ? 'no such run' : 'this check has not run here yet', 'check.noRun', { id: id || null, name: name || null });
    return publicRun(runner.live(run));
  }

  const get = (path, handler) => app.route('GET', path, (req, res, query) => handler(query));
  const post = (path, handler) => app.route('POST', path, async (req) => handler(await app.readJson(req, BODY)));

  const projectView = (id) => Object.assign({ project: id }, config.of(id));
  get('/checks', (query) => projectView(projectOf(query.get('project'))));
  post('/checks/save', (body) => config.save(projectOf(body.project), body));
  post('/checks/delete', (body) => {
    config.remove(projectOf(body.project), body.id);
    return { ok: true };
  });
  post('/checks/settings', (body) => {
    const project = projectOf(body.project);
    config.settings(project, body);
    return projectView(project);
  });
  get('/checks/status', (query) => status(workspace(query.get('ws'))));
  post('/checks/run', async (body) => ({ runs: await runChecks(runnable(body.ws), body, 'manual') }));
  post('/checks/cancel', (body) => {
    const run = runner.cancel(workspace(body.ws).id, body.run);
    if (!run) throw fail(409, 'this run is not waiting or running', 'check.notActive', { id: body.run || null });
    return publicRun(run);
  });
  get('/checks/runs', async (query) => {
    const ws = workspace(query.get('ws'));
    const check = query.get('check');
    const limit = Math.min(Math.max(parseInt(query.get('limit'), 10) || 20, 1), KEEP);
    const log = await history.open(ws.id);
    log.prune();
    return log.items.filter((r) => !check || r.check === check).slice(-limit).reverse().map((r) => publicRun(runner.live(r)));
  });
  get('/checks/run', (query) => findRun(workspace(query.get('ws')), query.get('id'), query.get('name')));

  // For the `ghostdev` CLI: agents run the user's checks, they cannot define them.
  app.agentRoute('GET', '/agent/checks', async (req, res, query, agent) => {
    const view = await status(workspace(agent.workspaceId));
    for (const check of view.checks) {
      if (check.last) delete check.last.outputTail;
      if (check.pending) delete check.pending.outputTail;
    }
    return view;
  });
  app.agentRoute('GET', '/agent/checks/run', (req, res, query, agent) => findRun(workspace(agent.workspaceId), query.get('id'), query.get('name')));
  app.agentRoute('POST', '/agent/checks/run', async (req, res, query, agent) => {
    const { name } = await app.readJson(req, BODY);
    return { runs: await runChecks(runnable(agent.workspaceId), { name }, 'agent', { session: agent.session, reuse: true }) };
  });

  app.inUse.add((ws) => runner.working(ws) || auto.waiting(ws));
  app.events.on('git', (event) => { if (event && event.ws) prints.invalidate(event.ws); });
  app.events.on('workspace', (ws) => { if (ws.status === 'archived') runner.cancelWorkspace(ws.id); });
  app.events.on('workspace-removed', ({ id }) => {
    runner.cancelWorkspace(id);
    prints.invalidate(id);
    auto.forget(id);
    return history.drop(id);
  });
  app.events.on('project-removed', ({ id }) => config.dropProject(id));
  app.events.on('shutdown', ({ waitUntil }) => {
    auto.stop();
    runner.stop();
    closed = true;
    waitUntil(history.flush());
  });
  history.keys().then((keys) => Promise.all(keys.filter((id) => !app.workspaces.get(id)).map((id) => history.drop(id))))
    .catch((e) => console.error(`[checks] ${e.message}`));

  return { runner, config };
};
