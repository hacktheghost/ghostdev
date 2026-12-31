'use strict';
// Feature modules: every server/modules/*.js exporting register(app). This is their whole API.
const fs = require('fs');
const P = require('path');
const { HttpError, readJson } = require('./http');
const { run } = require('./exec');
const { requireAssistant } = require('./agent-access');
const { OPEN } = require('./guard');

const copy = (value) => (value === null || value === undefined ? null : structuredClone(value));

// Conditions other modules put on an action: add(fn), then run(info) throws the first refusal.
// When the user owed a workspace an answer, for the modules that know more than "it is idle".
// add(fn(workspaceId)) -> null (no say) or { windows: [[from, to|null]], asks: [[at,
// answeredAt|null]] }; of(workspaceId) merges them. null: every idle turn is the user's.
function createHumanWaits() {
  const sources = [];
  return {
    add: (fn) => { sources.push(fn); },
    of(workspaceId) {
      let merged = null;
      for (const fn of sources) {
        const found = fn(workspaceId);
        if (!found) continue;
        if (!merged) merged = { windows: [], asks: [] };
        merged.windows.push(...found.windows);
        merged.asks.push(...found.asks);
      }
      return merged;
    }
  };
}

// Yes when any module says so: add(fn(workspaceId) -> boolean), of(workspaceId).
function createFlags() {
  const sources = [];
  return {
    add: (fn) => { sources.push(fn); },
    of: (workspaceId) => !!workspaceId && sources.some((fn) => !!fn(workspaceId))
  };
}

// What an agent did in a session, as steps: the chat module reads it, others ask.
// provide({ read(session) -> { steps, model, title } | null, text(session, stepId) -> text | null })
function createConversations() {
  let source = null;
  return {
    provide: (s) => { source = s; },
    read: async (session) => (source ? source.read(session) : null),
    text: async (session, id) => (source ? source.text(session, id) : null)
  };
}

// Workspaces whose agents nobody attends, such as a crew's: add(fn(workspaceId, session) -> boolean).
function createUnattended() {
  const sources = [];
  return { add: (fn) => { sources.push(fn); }, of: (workspaceId, session) => sources.some((fn) => !!fn(workspaceId, session)) };
}

// Skills and MCP servers put into a project's configuration as one and taken out again: the
// harness module does it, the plugins module asks. provide({ apply, place }), get() -> that or null.
function createBundleSlot() {
  let source = null;
  return { provide: (s) => { source = s; }, get: () => source };
}

// Sessions that cannot go on without something of the user that no screen or hook shows:
// add(fn(session) -> { kind, detail } | null), of(session) -> the first answer; changed() when
// an answer may be another one now.
function createNeeds(changed = () => {}) {
  const sources = [];
  return {
    changed,
    add: (fn) => { sources.push(fn); },
    of(session) { for (const fn of sources) { const found = fn(session); if (found) return found; } return null; }
  };
}

// Messages from the server itself to the user's Telegram: the telegram-notify module sends them,
// others ask. provide(fn({ text, label, key }) -> { queued, reason? }); send() never throws.
function createTelegramSlot() {
  let source = null;
  return {
    provide: (fn) => { source = fn; },
    async send(message) {
      if (!source) return { queued: false, reason: 'not_available' };
      try { return await source(message); } catch (e) { return { queued: false, reason: (e.extra && e.extra.code) || e.message }; }
    }
  };
}

function createGuards() {
  const guards = new Set();
  return {
    add: (fn) => { guards.add(fn); },
    async run(info) { for (const fn of guards) await fn(info); }
  };
}

function moduleApi(name, { router, cfg, store, events, workspaces, projects, sessions, resolvePath, agents, launcher = null, models = null, providers = null, gitStats, notices, hooks, agentAuth, auth = null, access = null, upgrades = null, reveal = null, front = () => null,
  hookSettings, terminal, inspector, guard = OPEN, beforeComplete = createGuards(), humanWaits = createHumanWaits(), quietFinish = createFlags(), keepStopped = createFlags(),
  succeeded = createFlags(), needsUser = createNeeds(), unattended = createUnattended(), conversations = createConversations(), bundles = createBundleSlot(), keepAwake = createFlags(), telegram = createTelegramSlot(), usage = null,
  inUse = createFlags(), watching = null, restore = null }) {
  const key = (k) => `mod:${name}:${k}`;
  return {
    route: (method, path, handler) => router.route(method, path, handler),
    // For agents inside workspace sessions: authenticated by their session token instead of
    // the X-Ghostdev header. handler(req, res, query, { workspaceId, session })
    agentRoute(method, path, handler) {
      if (!String(path).startsWith('/agent/')) throw new Error('agent routes live under /agent/');
      router.route(method, path, (req, res, query) => handler(req, res, query, req.agent), { agent: agentAuth });
    },
    // For the one session with the assistant capability (lib/agent-access.js): any other
    // agent token gets 403. handler(req, res, query, { workspaceId, session, role })
    assistantRoute(method, path, handler) {
      if (!String(path).startsWith('/agent/assistant/')) throw new Error('assistant routes live under /agent/assistant/');
      router.route(method, path, (req, res, query) => handler(req, res, query, req.agent), { agent: requireAssistant(agentAuth) });
    },
    // For machines that cannot send the X-Ghostdev header (incoming webhooks). Nothing has
    // checked the request: the handler must authenticate it before doing anything.
    hookRoute: (method, path, handler) => router.route(method, path, handler, { hook: true }),
    // Pages anybody may read who knows the secret in their address: handler(req, res, rest).
    // Nothing has checked the request, not even the sign-in (lib/http.js, publicRoute).
    publicRoute: (prefix, handler) => router.publicRoute(prefix, handler),
    HttpError,
    readJson,
    cfg,
    store: {
      get: (k) => store.get(key(k)),
      set: (k, value) => store.set(key(k), value),
      update: (k, fn) => store.update(key(k), fn)
    },
    events: { emit: events.emit, on: events.on },
    workspaces: {
      get: (id) => copy(workspaces.get(id)),
      // The user's workspaces; { all: true } adds ghostdev's own (the assistant's home).
      list: (options) => copy(workspaces.list(options)),
      // ghostdev's own workspace with `role`, in a folder below the state directory: made on
      // first use, never listed to the user. { role, name, path, agent }
      home: async (options) => copy(await workspaces.home(Object.assign({}, options))),
      path: (id) => workspaces.path(id),
      // The same options, validation and errors as the /workspaces/* routes.
      create: async (opts, { groupId, origin } = {}) => copy(await workspaces.create(Object.assign({}, opts), { groupId, origin })),
      setGroup: (id, groupId) => workspaces.setGroup(id, groupId),
      setOrigin: (id, origin) => workspaces.setOrigin(id, origin),
      // Bring the git counters in the views up to date (waits at most a moment).
      refreshStats: (ids) => gitStats.listed(ids.filter((id) => workspaces.ids().includes(id))),
      // A new session in an existing workspace: { agent, prompt, model, permission }.
      terminal: (id, options) => workspaces.terminal(Object.assign({}, options, { id })),
      archive: async (id) => copy(await workspaces.archive({ id })),
      update: async (id, patch) => copy(await workspaces.update(Object.assign({}, patch, { id })))
    },
    projects: { get: (id) => copy(projects.get(id)), list: () => projects.list() },
    // deliver({ s, text }): type a line into an idle agent, or say why not.
    // onPrompt(fn): fn(session) when a turn starts there: from hooks, from the agent's own record, or from a
    // screen that says it works. An agent with none of the three never reports one.
    // transcript(s): the conversation record of an agent without hooks, { path, id, adapter } or null.
    // running(): [{ session, workspaceId }] of the workspace sessions whose agent process is alive.
    sessions: {
      list: sessions.list, send: sessions.send, peek: sessions.peek, deliver: sessions.deliver, running: sessions.running,
      kill: (s) => sessions.kill(s),
      // end(s, { onlyIdle, waitMs }): ask the CLI to leave, then close its session.
      // draft(s): 'draft' (something is typed there and not sent), 'question' or null. onScreen(s): somebody has it open.
      end: (s, options) => sessions.end(s, options),
      draft: (s) => sessions.draft(s),
      onScreen: (s) => !!watching && watching.has(s),
      // memory(s): what it takes to continue this agent later, or null; resumes(memory) ->
      // 'conversation' | 'latest' | 'new' | 'shell' (lib/restore.js).
      memory: (s) => (restore ? copy(restore.memory(s)) : null),
      resumes: (memory) => (restore ? restore.resumes(memory) : 'new'),
      onPrompt: (fn) => hooks.onPrompt(fn),
      transcript: (s) => (sessions.transcript ? sessions.transcript(s) : null)
    },
    // check: throws the 400 that starting this agent with these options would.
    // allowCrewCommands(fn(workspaceId) -> boolean): sessions started in a workspace for which
    // it is true may coordinate (delegate, report, ...) without a permission prompt.
    agents: {
      // Without what cannot be copied: how it is trusted (functions) and its screen patterns.
      get: (id) => { const { trust, screen, kept, ...def } = agents.get(id) || {}; return def.id ? copy(def) : null; },
      check: async (id, options) => { await agents.prepare(id, Object.assign({}, options)); },
      allowCrewCommands: (fn) => hookSettings.allowCrewCommandsWhen(fn),
      // allowCommands(fn(workspaceId) -> [`ghostdev` commands]): also run without a prompt there.
      allowCommands: (fn) => hookSettings.allowCommandsWhen(fn),
      // provideMcp(fn(workspaceId) -> 'asked' | 'own' | null): whether the sessions started there get
      // the MCP hub: for servers the user opened to them, or only for ghostdev's own tools.
      provideMcp: (fn) => { if (launcher) launcher.setMcpCheck(fn); },
      list: () => agents.list(),
      // The name the CLI itself wants for a model of this agent.
      cliModel: (id, model) => { const def = agents.get(id); return def ? agents.cliModel(def, model) : model; },
      // A trait of the CLI an agent runs (lib/agent-traits.js), or null.
      trait: (id, name) => { const def = agents.get(id); return def ? copy(agents.traits.trait(def, name)) : null; }
    },
    // The models of an agent and how much of its account is used (lib/models.js).
    // The usage meters: touch() has the services that are asked (not Claude) read again soon.
    usage: { touch: () => { if (usage && usage.watch) usage.watch(); } },
    // Model providers (lib/providers): what is left to spend on one (null for any other agent),
    // the lines a crew lead reads about them, until when a scheduled run waits for the lower
    // price, what a session has cost, and onBudget(fn(budget)) when a cap is near or reached.
    providers: providers ? {
      budget: (id) => providers.budget(id), briefing: () => providers.briefing(), deferUntil: (id, at) => providers.deferUntil(id, at), home: (id, driver) => providers.home(id, driver),
      has: (id) => providers.has(id), sessionCost: (id, session) => providers.sessionCost(id, session), onBudget: (fn) => providers.onBudget(fn), setMissionOf: (fn) => providers.setMissionOf(fn)
    } : null,
    models: models ? { list: models.list, describe: models.describe, quota: models.quota, limits: models.limits } : null,
    // The newest notices of the user's inbox, oldest first.
    notices: { recent: (limit = 50) => notices.since(0, 1000).slice(-Math.max(1, Math.min(200, limit))) },
    // Put something in the user's inbox; `level` is info, attention or error.
    // `code` and `params`, when given, travel with the notice for translation.
    notify({ level = 'attention', workspaceId = null, session = null, title, body = '', code, params }) {
      if (workspaceId && level !== 'info') workspaces.markUnread(workspaceId);
      return copy(notices.add({ level, workspaceId, session, title, body, code, params }));
    },
    exec: (cmd, args, { cwd, timeout, maxBuffer, input, env } = {}) =>
      run(cmd, args, { cwd, timeout, maxBuffer, input, env, baseEnv: cfg.env }),
    // The resource guard (lib/guard, docs/machine-guard.md). What starts agents asks it first:
    // admit({ kind, agent?, count? }) -> { ok } or { ok: false, code, message, params }, changing
    // nothing; require(...) throws that refusal (409) and counts what it lets in. Workspaces and
    // sessions ask by themselves. kind: agent, workspace, delegation, mission, automation, company,
    // browser, preview, heavy. as({ kind }, fn) names what is started inside fn. paused():
    // missions rest. provide({ owner, queue, spare }): see lib/guard/index.js.
    machine: guard,
    // The terminal backend: panePids() -> Map of session name -> pids of its panes.
    // ticket(origin) -> { url, ticket } opens a terminal websocket; null where ttyd serves them.
    terminal: { panePids: () => terminal.panePids(), ticket: terminal && typeof terminal.ticket === 'function' ? (origin) => terminal.ticket(origin) : null },
    // listeningPorts(sessions, { exclude }): the TCP ports the processes of `sessions` (as
    // panePids() answers them) listen on,
    // [{ port, pid, command, address, host }]. Rejects with 501 where that cannot be told.
    inspector: {
      listeningPorts: (sessions, options) => inspector.listeningPorts(sessions, options),
      // sameListener(entry): does the process of a listeningPorts() entry still listen there?
      sameListener: (entry) => inspector.sameListener(entry)
    },
    // The login shell's PATH: services start with a minimal one.
    resolvePath,
    // Every Claude Code hook event and status line input of the sessions ghostdev started:
    // fn({ session, workspaceId, agent }, data). A promise returned for an event holds the
    // answer back (a few seconds at most), so work can happen before the agent goes on.
    hooks: { on: (fn) => hooks.watch(fn), onStatusline: (fn) => hooks.watchStatusline(fn) },
    // Built-in sign-in (lib/auth.js), for what a module lets in by a ticket or cookie of its
    // own: sessionOf(req) is the signed-in session of a request ('' when sign-in is off) and
    // isAlive(session) says whether it still is.
    auth: {
      enabled: !!(auth && auth.enabled),
      sessionOf: (req) => (auth ? auth.sessionOf(req) : ''),
      isAlive: (session) => !!auth && auth.isAlive(session),
      // Sessions for a caller the module has authenticated by itself, and what ends them (see auth.js).
      openFor: () => (auth ? auth.openFor() : null),
      end: (session) => { if (auth) auth.end(session); },
      epoch: () => (auth ? auth.epoch() : ''),
      onEnd: (fn) => (auth ? auth.onEnd(fn) : () => {})
    },
    // What the central check (lib/access.js) cannot find out by itself: provide(kind, fn(id, view))
    // says whether the thing with that id is shared with the person of `view`.
    access: { provide: (kind, fn) => { if (access) access.provide(kind, fn); } },
    // onUpgrade(path, fn(req, socket, head, query)): websockets on this server's port, which
    // nothing has authenticated; returns what removes it. clients(): pages with an event stream.
    // Tickets for the desktop shell to show a file in its folder (reveal.js).
    reveal: reveal ? { issue: reveal.issue } : null,
    server: { onUpgrade: (path, fn) => (upgrades ? upgrades.on(path, fn) : () => {}), clients: () => (events.clientCount ? events.clientCount() : 0) },
    // Where this server listens: { origin, gateway, cookie, wsPort() }, null before it does.
    // gateway: it serves the interface too (GHOSTDEV_WEB_ROOT), and `cookie` opens it.
    front,
    // What has to hold before a task counts as done: add(fn({ task, workspaceId })), which
    // throws the refusal; whoever completes tasks calls run({ task, workspaceId }).
    beforeComplete,
    humanWaits,
    // Turns that end without being news to the user: add(fn(workspaceId) -> boolean).
    quietFinish,
    // Workspaces whose agents must not be started again after a reboot (a finished mission):
    // add(fn(workspaceId) -> boolean).
    keepStopped,
    // add(fn): fn(workspaceId) -> true while its idle agents must not be put to sleep (lib/hibernate.js).
    keepAwake,
    // add(fn): fn(workspaceId) -> true while something other than its agent works there (a check,
    // a review): the agent is not closed as no longer in use meanwhile (orchestration/release.js).
    inUse,
    // Sessions whose work another one took over: add(fn(session) -> boolean).
    succeeded,
    // Sessions that wait for the user in a way only a module knows (files asked for):
    // add(fn(session) -> { kind, detail } | null). They show as needing the user meanwhile.
    needsUser,
    // add(fn(workspaceId, session) -> boolean): nobody attends it, so that a notice which only informs
    // is answered there (lib/blocking-notice.js).
    unattended,
    conversations,
    bundles,
    telegram
  };
}

// A module that fails to load is reported and skipped; the server keeps running.
function loadModules(dir, deps) {
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort(); }
  catch (e) { if (e.code !== 'ENOENT') console.error(`[modules] ${e.message}`); return []; }

  const shared = Object.assign({ beforeComplete: createGuards(), humanWaits: createHumanWaits(), quietFinish: createFlags(), keepStopped: createFlags(),
    succeeded: createFlags(), keepAwake: createFlags(), inUse: createFlags(), needsUser: createNeeds(), unattended: createUnattended(), conversations: createConversations(), bundles: createBundleSlot(), telegram: createTelegramSlot() }, deps);
  const loaded = [];
  for (const file of files) {
    const name = file.slice(0, -3);
    const failed = (e) => console.error(`[modules] ${file} failed: ${(e && e.stack) || e}`);
    try {
      const mod = require(P.resolve(dir, file));
      if (typeof mod.register !== 'function') throw new Error('no register(app) export');
      const result = mod.register(moduleApi(name, shared));
      if (result && typeof result.catch === 'function') result.catch(failed);
      loaded.push(name);
    } catch (e) { failed(e); }
  }
  return loaded;
}

module.exports = { loadModules, moduleApi, createFlags, createNeeds, createUnattended };
