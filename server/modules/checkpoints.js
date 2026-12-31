'use strict';
// Rewind: a checkpoint of the work tree at the start of every turn and on demand, what changed
// since, and putting files back. Routes under /checkpoints; SSE `checkpoint`.
const fsp = require('fs').promises;
const P = require('path');
const { createStore } = require('./checkpoints/store');
const { listFiles, fileDiff, restoreFiles, cleanPaths } = require('./checkpoints/changes');
const { leftOut } = require('./shared/snapshot');
const { summaryLine } = require('./shared/redact');

const BODY = 256 * 1024;
const WS_RE = /^[a-z0-9]{8}$/;
const MAX_REPORTED = 500;

// A merge or the like in progress, which restoring would get mixed up with.
async function operationIn(gitDir) {
  for (const [name, operation] of [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']]) {
    if (await fsp.stat(P.join(gitDir, name)).then(() => true, () => false)) return operation;
  }
  return null;
}

exports.register = (app, options = {}) => {
  const env = app.cfg.env;
  const positive = (key, fallback) => (Number(env[key]) > 0 ? Number(env[key]) : fallback);
  const tmpDir = P.join(app.cfg.stateDir, 'tmp');
  const settings = () => app.store.get('projects') || {};
  const includeSecrets = (project) => !!(project && (settings()[project] || {}).includeSecrets);
  const store = createStore({
    app, dir: P.join(app.cfg.stateDir, 'checkpoints'), tmpDir,
    // What a snapshot of this workspace leaves out.
    options(ws) {
      const found = app.workspaces.get(ws);
      const project = found && found.projectId && app.projects.get(found.projectId);
      return {
        secrets: includeSecrets(found && found.projectId),
        include: project && project.path ? P.join(project.path, '.worktreeinclude') : null
      };
    },
    keep: options.keep || positive('GHOSTDEV_CHECKPOINTS_KEEP', 50),
    maxAgeMs: positive('GHOSTDEV_CHECKPOINTS_DAYS', 14) * 86400000
  });
  const busy = new Set(); // sessions without hooks seen working
  let closed = false;

  const fail = (status, message, code, extra = {}, params = {}) => new app.HttpError(status, message, Object.assign({ code, params }, extra));
  function workspace(id, { anyStatus = false } = {}) {
    if (!id) throw fail(400, 'ws is required', 'checkpoint.wsRequired');
    const ws = WS_RE.test(id) ? app.workspaces.get(id) : null;
    if (!ws) throw fail(404, 'no such workspace', 'workspace.notFound');
    if (!anyStatus && ws.status !== 'ready' && ws.status !== 'error') {
      throw fail(409, 'the workspace is not ready', 'checkpoint.notReady', {}, { status: ws.status });
    }
    return ws;
  }

  // Automatic checkpoints: never in the way of anything, and silent where they cannot be taken.
  function automatic(ws, fields) {
    const found = app.workspaces.get(ws);
    if (closed || !found || found.status !== 'ready') return undefined;
    return store.take(ws, fields).catch((e) => {
      if (!(e instanceof app.HttpError)) console.error(`[checkpoints] ${ws}: ${e.message}`);
    });
  }

  app.hooks.on((session, event) => {
    if (!session.workspaceId || event.agent_id || event.hook_event_name !== 'UserPromptSubmit') return undefined;
    // Returned, so the agent waits a moment for the snapshot before it changes anything.
    return automatic(session.workspaceId, { trigger: 'turn', prompt: summaryLine(String(event.prompt || ''), 200), session: session.session });
  });
  // Agents without hooks report no turn start: what they leave when they go quiet is kept.
  app.events.on('sessions', (list) => {
    for (const s of list) {
      if (!s.workspaceId || (s.source !== 'activity' && s.source !== 'log')) continue;
      if (s.state === 'busy') busy.add(s.name);
      else if (busy.delete(s.name)) automatic(s.workspaceId, { trigger: 'quiet', session: s.name });
    }
  });

  async function diff(query) {
    const ws = workspace(query.get('ws')).id;
    const from = await store.get(ws, query.get('id'));
    const against = query.get('to') || 'current';
    const to = against === 'current' ? null : await store.get(ws, against);
    const path = query.get('path');
    const work = await store.open(ws);
    const sides = { from: from.id, to: to ? to.id : 'current' };
    if (path !== null) cleanPaths(fail, [path]);
    const compare = async ({ tree, git }) => Object.assign(sides, path === null
      ? await listFiles(git, from.tree, tree)
      : await fileDiff(git, from.tree, tree, path, query.get('context')));
    // This is a GET, which must change nothing: the present state is not written to the repository.
    return to ? compare({ tree: to.tree, git: work.git }) : store.peek(work, compare);
  }

  async function restore(body) {
    const ws = workspace(body.ws).id;
    const paths = cleanPaths(fail, body.paths);
    const force = body.force === true;
    await store.get(ws, body.id);
    if (!force && (await app.sessions.list()).some((s) => s.workspaceId === ws && (s.state === 'busy' || s.state === 'perms'))) {
      throw fail(409, 'the agent is working in this workspace', 'checkpoint.busy', { busy: true });
    }
    return store.lock(ws, async () => {
      const item = await store.get(ws, body.id);
      const work = await store.open(ws);
      const operation = await operationIn(work.gitDir);
      if (operation && !force) throw fail(409, `a ${operation} is in progress`, 'checkpoint.inProgress', { inProgress: operation }, { operation });
      // The present state first, so a restore can always be undone.
      const undo = await store.takeLocked(ws, { trigger: 'restore', target: item.id });
      // A checkpoint that left secret files out says nothing about them: with "include secrets"
      // switched on since, the present state holds them, and they must not be deleted as "new".
      const keep = new Set(item.skipped
        ? (await leftOut(work.git, work.root, { secrets: false, include: work.include })).filter((s) => s.reason === 'secret').map((s) => s.path)
        : []);
      const result = await restoreFiles({ git: work.git, root: work.root, tmpDir, current: undo.tree, target: item.tree, paths, keep });
      app.events.emit('git', { ws });
      const cut = (list) => list.slice(0, MAX_REPORTED);
      return {
        ok: true, id: item.id, undo: undo.checkpoint.id,
        restored: cut(result.restored), deleted: cut(result.deleted), skipped: cut(result.skipped),
        totals: { restored: result.restored.length, deleted: result.deleted.length, skipped: result.skipped.length }
      };
    });
  }

  const get = (path, handler) => app.route('GET', path, (req, res, query) => handler(query));
  const post = (path, handler) => app.route('POST', path, async (req) => handler(await app.readJson(req, BODY)));
  // The list can be read whatever the workspace is doing; the folder is only needed beyond that.
  get('/checkpoints', (query) => store.list(workspace(query.get('ws'), { anyStatus: true }).id));
  get('/checkpoints/diff', diff);
  post('/checkpoints/create', async (body) => {
    const ws = workspace(body.ws).id;
    if (body.label !== undefined && typeof body.label !== 'string') throw fail(400, 'label must be text', 'checkpoint.label');
    const taken = await store.take(ws, { trigger: 'manual', label: summaryLine(body.label || '', 80) });
    return { checkpoint: taken.checkpoint, created: taken.created };
  });
  post('/checkpoints/restore', restore);

  // Per project: whether untracked files that look like secrets are saved too.
  function project(id) {
    const found = typeof id === 'string' ? app.projects.get(id) : null;
    if (!found) throw fail(404, 'no such project', 'project.notFound');
    return found.id;
  }
  const settingsOf = (id) => ({ project: id, includeSecrets: includeSecrets(id) });
  get('/checkpoints/settings', (query) => settingsOf(project(query.get('project'))));
  post('/checkpoints/settings', (body) => {
    const id = project(body.project);
    if (typeof body.includeSecrets !== 'boolean') throw fail(400, 'includeSecrets must be true or false', 'checkpoint.settings');
    app.store.update('projects', (map = {}) => Object.assign(map, { [id]: { includeSecrets: body.includeSecrets } }));
    return settingsOf(id);
  });
  app.events.on('project-removed', ({ id }) => app.store.update('projects', (map = {}) => { delete map[id]; return map; }));

  app.events.on('workspace-removed', ({ id }) => store.drop(id));
  app.events.on('shutdown', ({ waitUntil }) => {
    closed = true;
    waitUntil(store.idle());
  });
  // Checkpoints of workspaces that went away while the server was not running.
  store.known().then((ids) => Promise.all(ids.filter((id) => !app.workspaces.get(id)).map((id) => store.drop(id))))
    .catch((e) => console.error(`[checkpoints] ${e.message}`));

  return { store };
};
