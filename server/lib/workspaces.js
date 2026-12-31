'use strict';
// Workspaces: a folder (git worktree, project checkout or plain directory) with its sessions.
const P = require('path');
const fsp = require('fs').promises;
const { HttpError } = require('./http');
const { OPEN } = require('./guard');
const { createMutex, newId, truncate, exists } = require('./util');
const { inside, resolveIn, relIn } = require('./paths');
const { allows, confineFolder, rootOf } = require('./roots');
const { cleanName, slug, firstFree } = require('./names');
const { createWorktrees } = require('./worktree');
const { createProvisioner, Cancelled } = require('./provision');
const { assertCanLaunch } = require('./launch');

const KINDS = ['worktree', 'main', 'dir'];
const MAX_NOTE = 4000;
const LOOSE_MS = 5000; // a loose workspace may stand without a session this long

function createWorkspaces({ cfg, store, events, git, projects, agents, launcher, launches, tmux, notices, guard = OPEN }) {
  const items = new Map(Object.entries(store.get('workspaces') || {}));
  const jobs = new Map(); // id -> { cancelled, done }
  const lock = createMutex();
  const worktrees = createWorktrees({ git, lock });
  let stats = { get: () => null, invalidate() {}, forget() {} }; // set by attachStats()

  const persist = () => store.set('workspaces', Object.fromEntries(items));
  const has = (id) => items.has(id);
  const find = (id) => {
    const ws = typeof id === 'string' ? items.get(id) : null;
    if (!ws) throw new HttpError(404, 'no such workspace', { code: 'workspace.notFound', params: {} });
    return ws;
  };
  const view = (ws) => {
    const { launch, setupSession, ...rest } = ws;
    return Object.assign(rest, { sessions: launches.ofWorkspace(ws.id).map((r) => r.session), git: stats.get(ws.id) });
  };
  // A workspace with a role is ghostdev's own (the assistant's home): it is never listed or
  // announced to the interface, and no route can give a workspace a role.
  const emit = (ws) => { if (!ws.role) events.emit('workspace', view(ws)); };
  const patch = (id, fields) => {
    const ws = items.get(id);
    if (!ws) return null;
    Object.assign(ws, fields);
    persist();
    emit(ws);
    return ws;
  };
  const provisioner = createProvisioner({ git, worktrees, projects, agents, launcher, launches, tmux, lock, patch });
  if (launcher && launcher.setHomeCheck) launcher.setHomeCheck((id, cwd) => api.isHome(id, cwd));
  if (launcher && launcher.setWorktreeCheck) {
    launcher.setWorktreeCheck((id, cwd) => {
      const ws = items.get(id);
      return !!ws && ws.kind === 'worktree' && ws.path === cwd && !!(projects && projects.get(ws.projectId));
    });
  }

  function fail(id, error) {
    const ws = items.get(id);
    if (!ws) return;
    const message = truncate((error && error.message) || String(error), 500);
    const { code = null, params = {} } = (error && error.extra) || {};
    patch(id, { status: 'error', error: message, errorCode: code, errorParams: code ? params : undefined, unread: true });
    notices.add({ level: 'error', workspaceId: id, title: ws.name, body: `Could not create the workspace: ${message}`, state: 'error',
      code: 'workspace.createFailed', params: { workspace: ws.name, message, reason: code, reasonParams: params } });
  }

  // Run `work(job)` in the background as the one job of workspace `id`.
  function start(id, work) {
    const job = { cancelled: false, done: null };
    jobs.set(id, job);
    job.done = work(job)
      .then(() => {
        patch(id, { status: 'ready', step: null, error: null, errorCode: undefined, errorParams: undefined, launch: undefined, setupSession: undefined });
        stats.invalidate(id);
      })
      .catch((e) => { if (!(e instanceof Cancelled)) fail(id, e); })
      .finally(() => { if (jobs.get(id) === job) jobs.delete(id); });
  }
  const provision = (ws) => start(ws.id, (job) => provisioner.provision(ws, job));

  async function cancel(id) {
    const job = jobs.get(id);
    if (!job) return;
    job.cancelled = true;
    await job.done;
  }

  async function killSessions(id) {
    const names = new Set(launches.ofWorkspace(id).map((r) => r.session));
    for (const s of await tmux.list()) if (s.name.startsWith(`gw-${id}-`)) names.add(s.name);
    for (const name of names) {
      try { await tmux.kill(name); } catch (e) { if (e.status !== 404) throw e; }
      await launches.remove(name);
    }
  }

  // ---- creation ------------------------------------------------------------

  // Choose a free branch and folder; callers hold the project lock.
  // `reuse`: an existing local branch may be taken over, when nothing else has it.
  async function reserveWorktree(project, name, requested, id, reuse = false) {
    const used = (key, value) => [...items.values()].some((w) => w[key] === value && w.projectId === project.id);
    const taken = async (branch) => used('branch', branch) || worktrees.branchConflict(project, branch);
    let branch = requested;
    if (branch && reuse && await git.hasRef(project.path, `refs/heads/${branch}`)) {
      if (used('branch', branch) || (await git.worktrees(project.path)).some((w) => w.branch === branch)) {
        throw new HttpError(409, `branch "${branch}" is checked out in another folder or belongs to a workspace`, { branch: true, code: 'workspace.branchInUse', params: { branch } });
      }
    } else if (branch) {
      if (await taken(branch)) throw new HttpError(409, `branch "${branch}" already exists; choose another name`, { branch: true, code: 'workspace.branchExists', params: { branch } });
    } else {
      let base = slug(name);
      if (!base || !await git.isBranchName(project.path, base)) base = `task-${id}`;
      branch = await firstFree(base, taken);
    }
    const parent = P.join(cfg.worktreesDir, slug(project.name) || project.id);
    const root = rootOf(cfg, parent);
    if (!root) throw new HttpError(400, 'GHOSTDEV_WORKTREES_DIR must be inside GHOSTDEV_FILES_ROOT or another allowed folder', { code: 'workspace.worktreesOutside', params: {} });
    const resolveParent = () => resolveIn(root.path, relIn(root.path, parent), { allowed: (real) => allows(cfg, real) });
    await resolveParent(); // no symlink out of the allowed folders
    await fsp.mkdir(parent, { recursive: true });
    const real = await resolveParent();
    const folder = await firstFree(slug(branch.replace(/\//g, '-')) || id, async (dir) => {
      const path = P.join(real, dir);
      return [...items.values()].some((w) => w.path === path) || exists(path);
    });
    return { branch, path: P.join(real, folder) };
  }

  // Where the branch of a new worktree comes from, when not simply from the base: `start` (a
  // commit the branch starts at), `fetch` ({ remote, ref } to bring it in first), `upstream`
  // ("remote/branch" to track) and `reuseBranch`. Validated here, used by worktrees.add().
  async function startOptions(project, body) {
    const bad = (message, code) => new HttpError(400, message, { code, params: {} });
    const out = {};
    if (body.reuseBranch !== undefined && typeof body.reuseBranch !== 'boolean') throw bad('reuseBranch must be true or false', 'workspace.badReuse');
    if (body.reuseBranch === true && !body.branch) throw bad('reuseBranch needs a branch', 'workspace.badReuse');
    if (body.fetch !== undefined && body.fetch !== null) {
      out.fetch = await worktrees.fetchSource(project, body.fetch);
      if (!out.fetch) throw bad('fetch must name a remote of the project and a branch or pull request ref', 'workspace.badFetch');
    }
    if (body.start !== undefined && body.start !== null) {
      // Before the fetch the commit may not be here yet, so only its form can be checked.
      const ok = out.fetch ? typeof body.start === 'string' && /^[0-9a-f]{40,64}$/.test(body.start) : await git.isCommit(project.path, body.start);
      if (!ok) throw new HttpError(400, out.fetch ? 'with fetch, start must be a full commit id' : `start "${String(body.start).slice(0, 80)}" does not exist`, { code: 'workspace.noStart', params: {} });
      out.start = body.start;
    }
    if (body.upstream !== undefined && body.upstream !== null) {
      out.upstream = await worktrees.upstreamRef(project, body.upstream);
      if (!out.upstream) throw bad('upstream must be a branch of a remote of the project, as in origin/topic', 'workspace.badUpstream');
    }
    return out;
  }

  const activeAt = (kind, path) => [...items.values()].find((w) => w.kind === kind && w.path === path && w.status !== 'archived' && !w.loose);

  // ---- agent sessions without a workspace ------------------------------------
  // To the user a session of an agent in a folder, under Sessions; here a folder workspace marked
  // `loose`, so that its state, its key, its conversation and the way back after a restart are those
  // of any other. It takes no folder from anybody, and is gone with its last session.
  let stopped = () => []; // the names of its sessions that can be started again (restore.js)
  const bare = new Map(); // loose workspace without a session -> since when
  const looseName = (name) => {
    const taken = new Set([...items.values()].filter((w) => w.loose).map((w) => w.name));
    for (let n = 1; ; n++) if (!taken.has(n > 1 ? `${name} ${n}` : name)) return n > 1 ? `${name} ${n}` : name;
  };
  const over = (ws) => !!ws && !!ws.loose && ws.status === 'ready' && !jobs.has(ws.id) && !launches.ofWorkspace(ws.id).length && !stopped(ws.id).length;
  // A session of it is gone for good, or put away to be started again.
  function changed(id) {
    const ws = items.get(id);
    if (over(ws)) drop(id);
    else if (ws) emit(ws);
  }
  // What ended while nobody was looking; not at first sight, for one session may be giving way to another.
  function sweep(now) {
    for (const id of bare.keys()) if (!over(items.get(id))) bare.delete(id);
    for (const ws of [...items.values()].filter(over)) {
      if (!bare.has(ws.id)) bare.set(ws.id, now);
      else if (now - bare.get(ws.id) > LOOSE_MS) { bare.delete(ws.id); drop(ws.id); }
    }
  }
  // For a terminal that is open already and takes an agent (start-here.js).
  async function loose({ path, agent, name }) {
    const id = newId();
    const ws = {
      id, projectId: null, name: looseName(cleanName(name)), kind: 'dir', path: await confineFolder(cfg, path), branch: null, base: null, parentId: null, groupId: null,
      agent, status: 'ready', step: null, error: null, created: Date.now(), lastActive: Date.now(), unread: false, note: '', loose: true
    };
    items.set(id, ws);
    persist();
    emit(ws);
    return view(ws);
  }

  // `internal` is for modules and not part of the request body: groupId (fan-out), origin (who
  // made it, when that is not the user; see setOrigin).
  async function create(body, internal = {}) {
    assertCanLaunch(cfg);
    const kind = body.kind || (body.projectId ? 'worktree' : 'dir');
    if (!KINDS.includes(kind)) throw new HttpError(400, 'kind must be worktree, main or dir', { code: 'workspace.kind', params: { values: KINDS } });
    const project = kind === 'dir' ? null : projects.require(body.projectId);
    const isLoose = body.loose === true;
    if (isLoose && (kind !== 'dir' || !body.agent || body.agent === 'shell')) throw new HttpError(400, 'a session without a workspace needs an agent, and no project', { code: 'workspace.badLoose', params: {} });
    const launch = { prompt: body.prompt, permission: body.permission, model: body.model };
    const { agent } = await agents.prepare(body.agent || 'shell', launch); // fail now, not in the background
    guard.require({ kind: 'workspace', agent: body.agent || 'shell' }); // whether the machine has room (lib/guard)
    if (body.parentId && !has(body.parentId)) throw new HttpError(400, 'no such parent workspace', { code: 'workspace.noParent', params: {} });

    const id = newId();
    const ws = {
      id, projectId: project && project.id, name: '', kind, path: null, branch: null, base: null,
      parentId: body.parentId || null, groupId: internal.groupId || null, agent: body.agent || null, status: 'creating', step: 'queued',
      error: null, created: Date.now(), lastActive: Date.now(), unread: false, note: '', launch
    };
    if (isLoose) ws.loose = true;
    if (internal.origin) ws.origin = structuredClone(internal.origin);
    const save = () => { items.set(id, ws); persist(); };

    if (kind === 'worktree') {
      ws.name = cleanName(body.name);
      ws.base = body.base || project.defaultBase || await git.currentBranch(project.path);
      // The branch of a new repository has a name before it has a commit.
      const empty = !ws.base || (!await git.isCommit(project.path, ws.base) && await git.query(project.path, ['for-each-ref', '--count=1']) === '');
      if (empty) throw new HttpError(400, 'the repository has no commits yet', { code: 'workspace.noCommits', params: {} });
      if (!await git.isCommit(project.path, ws.base)) throw new HttpError(400, `base "${ws.base}" does not exist`, { code: 'workspace.noBase', params: { base: ws.base } });
      const requested = body.branch || null;
      if (requested && !await git.isBranchName(project.path, requested)) throw new HttpError(400, 'not a valid branch name', { code: 'workspace.badBranch', params: {} });
      const origin = await startOptions(project, body);
      await lock(project.id, async () => {
        Object.assign(ws, await reserveWorktree(project, ws.name, requested, id, body.reuseBranch === true), origin);
        save();
      });
    } else {
      ws.path = kind === 'main' ? project.path : await confineFolder(cfg, isLoose && !body.path ? cfg.filesRoot : body.path);
      ws.name = isLoose ? looseName(cleanName(body.name, agent.name)) : cleanName(body.name, kind === 'main' ? project.name : P.basename(ws.path));
      // A folder inside some other repository has no branch of its own.
      ws.branch = await exists(P.join(ws.path, '.git')) ? await git.currentBranch(ws.path).catch(() => null) : null;
      ws.base = kind === 'main' ? project.defaultBase : null;
      const other = !isLoose && activeAt(kind, ws.path);
      if (other) throw new HttpError(409, kind === 'main' ? 'this project checkout already has a workspace' : 'this folder already has a workspace', { id: other.id, code: 'workspace.inUse', params: { kind } });
      save();
    }
    emit(ws);
    provision(ws);
    return view(ws);
  }

  // A folder of ghostdev's own, below the state directory, as the one workspace with `role`:
  // made on first use, found again afterwards. For modules only (lib/modules.js).
  async function home({ role, name, path, agent = null }) {
    assertCanLaunch(cfg);
    if (typeof role !== 'string' || !/^[a-z]{1,20}$/.test(role)) throw new Error('home: role must be a short word');
    const dir = P.resolve(String(path));
    if (!inside(cfg.stateDir, dir) || dir === P.resolve(cfg.stateDir)) throw new Error('home: the folder must be inside the state directory');
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    let ws = [...items.values()].find((w) => w.role === role);
    if (ws) {
      Object.assign(ws, { name: cleanName(name, role), path: dir, agent: agent || ws.agent, error: null });
      if (ws.status !== 'ready') ws.status = 'ready';
    } else {
      const id = newId();
      ws = {
        id, projectId: null, name: cleanName(name, role), kind: 'dir', path: dir, branch: null, base: null, parentId: null, groupId: null,
        agent, status: 'ready', step: null, error: null, created: Date.now(), lastActive: Date.now(), unread: false, note: '', role
      };
      items.set(id, ws);
    }
    persist();
    return view(ws);
  }

  // ---- other operations ----------------------------------------------------

  async function retry({ id }) {
    const ws = find(id);
    if (ws.status !== 'error' || jobs.has(id)) throw new HttpError(409, 'only a failed workspace can be retried', { code: 'workspace.notFailed', params: {} });
    await killSessions(id);
    patch(id, { status: 'creating', step: 'queued', error: null, errorCode: undefined, errorParams: undefined, unread: false });
    provision(ws);
    return view(ws);
  }

  function update({ id, name, note, unread, parentId, adopted }) {
    const ws = find(id);
    const changes = {};
    // The user keeps a workspace that agents made as one of their own, or gives it back.
    if (adopted !== undefined && ws.origin) changes.adopted = adopted === true || undefined;
    if (name !== undefined) changes.name = cleanName(name);
    if (note !== undefined) {
      if (typeof note !== 'string' || note.length > MAX_NOTE) throw new HttpError(400, `note must be text of at most ${MAX_NOTE} characters`, { code: 'workspace.noteTooLong', params: { max: MAX_NOTE } });
      changes.note = note;
    }
    if (unread !== undefined) changes.unread = unread === true;
    if (parentId !== undefined) {
      for (let p = parentId; p; p = (items.get(p) || {}).parentId) {
        if (p === id) throw new HttpError(400, 'a workspace cannot be its own parent', { code: 'workspace.ownParent', params: {} });
        if (!has(p)) throw new HttpError(400, 'no such parent workspace', { code: 'workspace.noParent', params: {} });
      }
      changes.parentId = parentId || null;
    }
    patch(ws.id, changes);
    return view(ws);
  }

  // Tag or untag a workspace with a fan-out group.
  function setGroup(id, groupId) {
    find(id);
    patch(id, { groupId: groupId || null });
  }

  // A workspace that a mission made says so for good (docs/design/scopes.md): { mission, title, crew,
  // crewName, name, role: lead|member|helper|chief, company: { id, name, cycle, n } or null }. For those
  // made before this was written down; one that has an origin keeps it.
  function setOrigin(id, origin) {
    const ws = items.get(id);
    if (ws && !ws.role && !ws.origin) patch(id, { origin: structuredClone(origin) });
  }

  async function isDirectory(path) {
    try { return (await fsp.stat(path)).isDirectory(); } catch (e) { return false; }
  }

  // `conversation`: which conversation to resume, for the agents that can be told.
  // `internal` is for restore.js and not part of a request: { was: the names this session had
  // before, cwd: the folder a shell was in }.
  async function terminal({ id, agent, prompt, permission, model, resume, conversation, account }, internal = {}) {
    const ws = find(id);
    if (ws.status === 'archived') throw new HttpError(409, 'restore the workspace first', { archived: true, code: 'workspace.restoreFirst', params: {} });
    if (ws.status === 'creating') throw new HttpError(409, 'the workspace is still being created', { creating: true, code: 'workspace.creating', params: {} });
    if (!await isDirectory(ws.path)) throw new HttpError(409, 'the workspace folder is missing', { missing: true, code: 'workspace.folderMissing', params: {} });
    const prepared = await agents.prepare(agent || (resume ? ws.agent : null) || 'shell', { prompt, permission, model, resume, conversation });
    guard.require({ kind: internal.was ? 'restore' : 'agent', agent: prepared.agent.id });
    const record = await launcher.start({
      workspaceId: id, agent: prepared.agent, cwd: internal.cwd && await isDirectory(internal.cwd) ? internal.cwd : ws.path,
      command: prepared.command, prompted: prepared.prompted,
      options: { permission, model, account, conversation: resume ? conversation : null, resumed: !!resume, was: internal.was }
    });
    patch(id, { lastActive: Date.now() });
    return { session: record.session };
  }

  // Stop everything but keep the folder and the branch.
  async function archive({ id }) {
    const ws = find(id);
    if (ws.loose) throw new HttpError(409, 'a session is not archived: end it, its files stay', { code: 'workspace.looseArchive', params: {} });
    await cancel(id);
    await killSessions(id);
    stats.forget(id);
    patch(id, { status: 'archived', step: null, error: null, errorCode: undefined, errorParams: undefined, unread: false, launch: undefined });
    return view(ws);
  }

  async function restore({ id }) {
    const ws = find(id);
    if (ws.status !== 'archived') throw new HttpError(409, 'the workspace is not archived', { code: 'workspace.notArchived', params: {} });
    if (ws.kind === 'worktree') await worktrees.restore(projects.require(ws.projectId), ws);
    else if (!await isDirectory(ws.path)) throw new HttpError(409, 'the workspace folder is missing', { missing: true, code: 'workspace.folderMissing', params: {} });
    const other = ws.kind !== 'worktree' && !ws.loose && activeAt(ws.kind, ws.path);
    if (other) throw new HttpError(409, 'another workspace already uses this folder', { id: other.id, code: 'workspace.folderInUse', params: {} });
    patch(id, { status: 'ready' });
    return view(ws);
  }

  function drop(id) {
    const ws = items.get(id);
    if (!ws) return;
    for (const child of items.values()) if (child.parentId === id) patch(child.id, { parentId: ws.parentId });
    items.delete(id);
    stats.forget(id);
    persist();
    events.emit('workspace-removed', { id });
  }

  // Only worktrees are deleted from disk; project checkouts and plain folders never are.
  async function remove({ id, force, forceUnmerged, deleteBranch }) {
    const ws = find(id);
    const options = { force: force === true, forceUnmerged: forceUnmerged === true, deleteBranch: deleteBranch === true };
    const project = ws.kind === 'worktree' ? projects.get(ws.projectId) : null;
    if (project) await worktrees.checkRemovable(project, ws, options); // before stopping anything
    await cancel(id);
    await killSessions(id);
    if (project) await worktrees.remove(project, ws, options);
    drop(id);
    return { ok: true };
  }

  // Forget every workspace of a removed project; files stay.
  async function forgetProject(projectId) {
    for (const ws of [...items.values()].filter((w) => w.projectId === projectId)) {
      await cancel(ws.id);
      await killSessions(ws.id);
      drop(ws.id);
    }
  }

  // Called once at startup: creations interrupted by a restart either resume or fail cleanly.
  async function recover() {
    // Listed at once: a workspace created while this runs is not an interrupted one.
    for (const ws of [...items.values()].filter((w) => w.status === 'creating')) {
      if (ws.status !== 'creating' || !items.has(ws.id)) continue;
      const sessions = launches.ofWorkspace(ws.id).map((r) => r.session);
      const alive = [];
      for (const s of sessions) if (await tmux.has(s)) alive.push(s);
      if (ws.step === 'setup' && alive.includes(ws.setupSession)) start(ws.id, (job) => provisioner.waitForSetup(ws.setupSession, job));
      else if (ws.step === 'agent' && alive.length) patch(ws.id, { status: 'ready', step: null, launch: undefined });
      else {
        const interrupted = new Error(`interrupted by a server restart (while at step "${ws.step}"); retry to continue`);
        fail(ws.id, Object.assign(interrupted, { extra: { code: 'workspace.interrupted', params: { step: ws.step } } }));
      }
    }
  }

  const api = {
    create, retry, update, setGroup, setOrigin, terminal, archive, restore, remove, recover, forgetProject, has, home, loose, changed,
    attachStopped: (fn) => { stopped = fn; },
    attachStats: (s) => { stats = s; },
    // What the user's workspaces are; `all` adds ghostdev's own (those with a role).
    list: ({ all = false } = {}) => [...items.values()].filter((w) => all || !w.role).sort((a, b) => b.created - a.created).map(view),
    // Is `cwd` the folder of one of ghostdev's own workspaces (lib/launch.js: it is trusted)?
    isHome(id, cwd) {
      const ws = items.get(id);
      return !!ws && !!ws.role && ws.path === cwd && inside(cfg.stateDir, cwd);
    },
    get: (id) => (has(id) ? view(items.get(id)) : null),
    ids: () => [...items.values()].filter((w) => w.status !== 'archived' && w.status !== 'creating' && !w.role).map((w) => w.id),
    countOfProject: (projectId) => [...items.values()].filter((w) => w.projectId === projectId).length,
    // Where git counters come from.
    gitTarget(id) {
      const ws = items.get(id);
      return ws && ws.status !== 'creating' && ws.status !== 'archived' ? { dir: ws.path, base: ws.base } : null;
    },
    // A refresh of the counters also tells which branch is checked out now: the user or an agent
    // may have switched or renamed it. A detached HEAD (a rebase) keeps the last branch.
    gitRefreshed(id, { branch, changed }) {
      const ws = items.get(id);
      if (!ws || ws.status === 'creating' || ws.status === 'archived') return;
      if (branch && branch !== ws.branch) patch(id, { branch });
      else if (changed) emit(ws);
    },
    // Absolute folder of a workspace.
    path(id) {
      const ws = find(id);
      if (!ws.path || (ws.status === 'creating' && !['include', 'setup', 'agent'].includes(ws.step))) {
        throw new HttpError(409, 'the workspace folder has not been created yet', { creating: true, code: 'workspace.notCreated', params: {} });
      }
      return ws.path;
    },
    markUnread(id) {
      const ws = items.get(id);
      if (ws && !ws.unread) patch(id, { unread: true });
    },
    // Remember when an agent last worked, at most once a minute.
    observe(sessions) {
      const now = Date.now();
      sweep(now);
      for (const s of sessions) {
        const ws = s.workspaceId && items.get(s.workspaceId);
        if (ws && s.state === 'busy' && now - ws.lastActive > 60000) patch(ws.id, { lastActive: now });
      }
    },
    stop() {
      for (const job of jobs.values()) job.cancelled = true;
    }
  };
  return api;
}

module.exports = { createWorkspaces };
