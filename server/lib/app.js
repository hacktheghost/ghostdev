'use strict';
// Builds the parts and connects them.
const P = require('path');
const { createRouter } = require('./http');
const { createStore, createEventLog } = require('./store');
const { createEvents } = require('./events');
const { pathResolver } = require('./exec');
const { createTmux } = require('./tmux');
const { createHostDriver } = require('./host-driver');
const { createInspector } = require('./inspector');
const { createGit } = require('./git');
const { createStats } = require('./stats');
const { createNotices, createTracker, createWatching } = require('./notices');
const { createChanges } = require('./changes');
const { createHookSettings, loopbackBase } = require('./hook-settings');
const { createLaunches, SESSION_RE } = require('./launches');
const { createLauncher } = require('./launch');
const { createAgents } = require('./agents');
const { createAgentVersions } = require('./agent-versions');
const { createSoftware } = require('./software');
const { registerAbout } = require('./about');
const { createProjects } = require('./projects');
const { createWorkspaces } = require('./workspaces');
const { createGitStats } = require('./gitstat');
const { createUsage } = require('./usage');
const { createAntigravityUsage } = require('./usage-antigravity');
const { createCodexUsage } = require('./usage-codex');
const { createQwenUsage } = require('./usage-qwen');
const { createQwenScreen, probeTmux } = require('./usage-qwen-screen');
const { createAccounts } = require('./accounts');
const { createProviders } = require('./providers');
const { createHooks } = require('./hooks');
const { createSessions } = require('./sessions');
const { registerStartHere } = require('./start-here');
const { createAgentLogs } = require('./agent-logs');
const { createModels } = require('./models');
const chatAdapters = require('../modules/chat/adapters');
const { createRestore } = require('./restore');
const { createHibernation } = require('./hibernate');
const { createMonitor } = require('./monitor');
const { createGuard } = require('./guard');
const { createReveal } = require('./reveal');
const { registerCore, registerFiles } = require('./routes');
const { registerWork } = require('./routes-work');
const { loadModules, createFlags, createNeeds, createUnattended } = require('./modules');
const { createAgentAuth } = require('./agent-access');
const { isBlockedAddress } = require('./fetchurl');
const { createAuth } = require('./auth');
const { createAccess } = require('./access');
const { registerSharedTty } = require('./shared-tty');
const { createUpgrades } = require('./upgrades');
const { createShellRegistry } = require('./shells');

// options: isBlockedAddress (SSRF policy), modulesDir, hookBase, events (limits): for tests.
// options.terminal(cfg): the terminal backend (terminal.js) to use instead of tmux.
// options.guard: what the resource guard reads and does (guard/index.js), for tests.
// options.inspector: the process inspector (inspector.js) to use instead of this platform's.
function createApp(cfg, version, options = {}) {
  if (cfg.roots) cfg.roots.publish();
  let baseUrl = options.hookBase || null; // known once the server listens
  let front = null; // the same, for modules (modules.js)
  const store = createStore(cfg.stateDir);
  const log = createEventLog(cfg.stateDir);
  const events = createEvents(options.events);
  const auth = createAuth({ cfg, now: options.authNow });
  let access = null; // who may do what needs the projects and workspaces, made below
  const router = createRouter({ gate: auth.gate, authorize: (...asked) => access.authorize(...asked),
    // "Start anyway" is the Owner's word, given with one request; an agent cannot give it.
    around: (req, route, run) => (req.headers['x-ghostdev-start-anyway'] === '1' && !route.agent && !route.hook && (!req.person || req.person.role === 'owner')
      ? guard.as({ force: true }, run) : run()) });
  const upgrades = createUpgrades();
  const resolvePath = pathResolver(cfg);
  const notices = createNotices({ log, events });
  // A turn that ends is not news when the session is on screen, or when a module says the
  // report goes to another agent.
  const watching = createWatching();
  const quietTurns = createFlags();
  const succeeded = createFlags(); // sessions whose work another agent took over (modules/handoff.js)
  const keepStopped = createFlags();
  const keepAwake = createFlags();
  const inUse = createFlags(); // workspaces something still works on, whatever their agent does
  const unattended = createUnattended(); // workspaces of crews and automations
  const needsUser = createNeeds(() => { sessions.refresh(); poke(); }); // sessions waiting for files (modules/files-drop.js)
  const quietFinish = (name, workspaceId) => watching.has(name) || quietTurns.of(workspaceId);
  const git = createGit(cfg);
  const tmux = options.terminal ? options.terminal(cfg) : (cfg.env.GHOSTDEV_TERMINAL === 'host' ? createHostDriver(cfg) : createTmux(cfg));
  // What ghostdev ends or renames itself was not lost (restore.js).
  for (const act of ['kill', 'rename']) {
    const original = tmux[act];
    tmux[act] = (name, ...rest) => { restore.closing(name); return original(name, ...rest); };
  }
  const inspector = options.inspector || createInspector({ terminal: tmux });
  const hookSettings = createHookSettings({ cfg, baseUrl: () => baseUrl });
  const launches = createLaunches({ cfg, store, hookSettings });
  launches.hold(); // until start() has seen which sessions a reboot took
  const guard = createGuard({ cfg, store, events, notices, launches, terminal: tmux, sessions: () => sessions, watched: watching.has,
    workspaces: { get: (id) => workspaces.get(id) }, sleep: (...asked) => hibernation.sleep(...asked), changed: () => { sessions.refresh(); poke(); } }, options.guard);
  const launcher = createLauncher({
    guard, cfg, tmux, launches, hookSettings, resolvePath, baseUrl: () => baseUrl,
    accountFor: (agent, account, launch) => (providers.has(agent) ? providers.forSession(agent, launch) : accounts.forSession(agent, account)),
    started: () => { sessions.refresh(); poke(); }
  });
  const agents = createAgents({ cfg, store, resolvePath, versionOf: (def) => agentVersions.installed(def), providers: () => providers });
  const providers = createProviders({ cfg, store, events, notices, launches, agents: () => agents, workspaces: () => workspaces, fetchImpl: options.providerFetch, now: options.providerNow });
  const projects = createProjects({ cfg, store, git, events });
  const workspaces = createWorkspaces({ cfg, store, events, git, projects, agents, launcher, launches, tmux, notices, guard });
  const gitStats = createGitStats({ git, lookup: workspaces.gitTarget, onChange: workspaces.gitRefreshed, clients: events.clientCount });
  workspaces.attachStats(gitStats);
  access = createAccess({ cfg, projects, workspaces });
  auth.provideProjects((id) => { const found = projects.get(id); return found && { name: found.name, shareable: access.shareable(found) }; });
  const fileChanges = createChanges(events, { exists: workspaces.has });

  const announce = ({ name, workspaceId, level, phrase, code, state, detail }) => {
    const finished = code === 'session.finished';
    if (finished && quietFinish(name, workspaceId)) return;
    const ws = workspaceId && workspaces.get(workspaceId);
    notices.add({ level, workspaceId, session: name, title: ws ? ws.name : name, body: detail ? `${phrase}: ${detail}` : phrase, state,
      code, params: { session: name, workspace: ws ? ws.name : null, detail: detail || '' } });
    // Unread is "there is something new to read", which a finished turn is too.
    if (ws && (level !== 'info' || finished)) workspaces.markUnread(workspaceId);
  };
  const tracker = createTracker({
    announce,
    onChange: (name, workspaceId) => { if (workspaceId) gitStats.touched(workspaceId); }
  });

  let monitor = null;
  const poke = () => monitor.poke();
  let usage = null;
  const antigravityUsage = createAntigravityUsage({
    cfg,
    resolvePath,
    clients: events.clientCount,
    onChange: () => { if (usage) events.emit('usage', usage.get()); }
  });
  const codexUsage = createCodexUsage({
    cfg, agents, resolvePath, clients: events.clientCount,
    homeEnv: () => accounts.homeEnv('codex'),
    onChange: () => { if (usage) usage.changed(); }
  });
  const qwenHome = () => accounts.homeEnv('qwen');
  const qwenScreen = createQwenScreen({ cfg, agents, resolvePath, homeEnv: qwenHome, terminal: tmux.kind === 'tmux' && !options.terminal ? probeTmux(cfg) : tmux });
  const qwenUsage = createQwenUsage({
    cfg, store, clients: events.clientCount, readPlan: qwenScreen.read, homeEnv: qwenHome, account: () => accounts.activeOf('qwen'),
    onChange: () => { if (usage) usage.changed(); }
  });
  const accounts = createAccounts({
    cfg, store, events, agents, launches, terminal: tmux, resolvePath,
    codexAccount: codexUsage.account, changed: () => { sessions.refresh(); poke(); }
  });
  usage = createUsage({ store, events, launches, onSession: poke, antigravity: antigravityUsage, codex: codexUsage, qwen: qwenUsage, accounts, providers });
  providers.onChange(() => usage.changed());
  // Another account is in use, or one signed in or out: its limits are other limits.
  events.on('accounts', ({ agent, state } = {}) => {
    if (state === 'running') return;
    if (agent === 'codex') codexUsage.reset();
    if (agent === 'qwen') qwenUsage.reset();
    usage.changed();
  });
  const hooks = createHooks({
    launches,
    usage,
    meterOf: providers.statusline,
    onFilesChanged: (record) => fileChanges.changed(record.workspaceId),
    // The agent keeps working, but nothing it reports can be used: say so once.
    onOrphan(session) {
      const workspaceId = SESSION_RE.exec(session)[1];
      const ws = workspaces.get(workspaceId);
      notices.add({ level: 'attention', workspaceId: ws ? workspaceId : null, session, title: ws ? ws.name : session,
        body: 'This agent session is no longer registered with the server, so its live status, chat view and ghostdev commands do not work. Start the agent again in its workspace to restore them; it can resume its conversation.',
        state: 'error', code: 'session.unregistered', params: { workspace: ws ? ws.name : null, session } });
    },
    onState(record, next, quiet) {
      tracker.observe(record.session, {
        state: next.state, source: 'hooks', detail: next.detail, asked: !!next.asked, quiet, workspaceId: record.workspaceId
      });
      poke();
    }
  });
  hooks.watch((session, event) => usage.observe(session, event));
  hooks.watch((session, event) => providers.observe(session, event));
  // Whether there is a conversation to come back to: one nobody has said anything in is not kept
  // by the CLI, and resuming it would end in an error.
  hooks.watch(({ session }, event) => {
    if (event.agent_id) return;
    const turned = event.hook_event_name === 'UserPromptSubmit' || (event.hook_event_name === 'SessionStart' && event.source !== 'startup' && event.source !== 'clear');
    const emptied = event.hook_event_name === 'SessionStart' && event.source === 'clear';
    const record = turned || emptied ? launches.get(session) : null;
    if (record && record.turned !== turned) launches.patch(session, { turned });
  });
  // Agents without hooks: their state from the conversation record they keep.
  const trait = (id, name) => { const def = agents.get(id); return def ? agents.traits.trait(def, name) : null; };
  const agentLogs = createAgentLogs({
    env: cfg.env,
    adapterFor(id) {
      const def = agents.get(id);
      const adapter = def && agents.traits.capabilities(def).state === 'log' ? chatAdapters.forAgent(def) : null;
      return adapter && adapter.createState ? adapter : null;
    },
    cwdOf: (id) => { try { return workspaces.path(id); } catch (e) { return null; } },
    // Kept like Claude Code's, so that a restart resumes this conversation and not the latest.
    found: (record, { id }) => { if (id) launches.patch(record.session, { claudeSessionId: id }); },
    onPrompt: hooks.turnStarted
  });
  const models = createModels({ cfg, agents, resolvePath, providers, usage, agentLogs });
  // The limit of the model a session runs now, in the account it was started with.
  const limitOf = (record) => {
    if (!record) return null;
    const seen = agentLogs.get(record.session);
    const model = (record.usage && record.usage.model) || (seen && seen.model) || record.model;
    return models.quota(record.agent, model, { account: record.account || 'default' });
  };
  const sessions = createSessions({ observe: (list) => restore.observe(list), closing: (name) => restore.closing(name), quitOf: (id) => trait(id, 'quit'), tmux, inspector, launches, hooks, tracker, workspaces, fileChanges, changed: poke, quietFinish, handedOver: succeeded.of, needsUser: needsUser.of,
    // Only for the agent of a model provider: the notices that are known are about those.
    unattended: (record) => providers.has(record.agent) && unattended.of(record.workspaceId, record.session),
    noticeAnswered(record, notice) {
      const ws = workspaces.get(record.workspaceId);
      notices.add({ level: 'info', workspaceId: ws ? ws.id : null, session: record.session, title: ws ? ws.name : record.session,
        body: `Continued past a notice of its CLI: ${notice.detail}`, state: 'busy', code: 'session.noticeAnswered', params: { detail: notice.detail, id: notice.id } });
    },
    frozenOf: guard.frozen, closed: guard.closed,
    agentLogs, screenOf: (id) => trait(id, 'screen'), onPrompt: hooks.turnStarted, limitOf,
    // A Qwen session stopped on a quota sentence: its usage view marks the limit reached.
    onLimit: (record, text) => { const def = agents.get(record.agent); const base = def && agents.traits.family(def); if (base && base.id === 'qwen' && !def.modelProvider) qwenUsage.hit(text, record.model); } });
  events.on('git', ({ ws } = {}) => { if (ws) gitStats.invalidate(ws); });

  const restore = createRestore({ cfg, store, events, launches, tmux, workspaces, agents, notices, keepStopped: keepStopped.of,
    accountEnv: (agent, account) => (providers.has(agent) ? providers.envFor(agent) : accounts.forSession(agent, account).env) });
  const hibernation = createHibernation({ restore, sessions, launches, workspaces, agents, tmux, screenOf: (id) => trait(id, 'screen'),
    watched: watching.has, keepAwake: keepAwake.of, minuteMs: options.minuteMs });
  monitor = createMonitor({ sessions, events, observers: [workspaces.observe, hibernation.observe] });
  const tmuxSocket = tmux.kind === 'tmux' ? (tmux.socketName || cfg.tmuxSocketName || 'default') : null;
  const stats = createStats(cfg, { version, resolvePath, tmuxSocket, touchScroll: tmux.touchScroll });
  registerCore(router.route, { version, tmuxSocket, stats, sessions, events, notices, usage, watching, restore, shells: createShellRegistry({ env: cfg.env, resolvePath, stateDir: cfg.stateDir }) });
  const reveal = createReveal({ cfg });
  registerFiles(router.route, cfg, { isBlockedAddress: options.isBlockedAddress || isBlockedAddress, reveal });
  const agentVersions = createAgentVersions({ cfg, agents, resolvePath, terminal: tmux, events,
    sessionsOf: (id) => launches.all().filter((r) => r.agent === id && r.exitCode === null).map((r) => r.session) });
  const software = createSoftware({ cfg, store, events, notices, agents, agentVersions, guard, sessions: () => sessions.list(), launches, resolvePath, options: options.software });
  software.routes(router.route);
  registerWork(router.route, { cfg, agents, agentVersions, models, projects, workspaces, gitStats, changed: () => { sessions.refresh(); poke(); } });
  workspaces.attachStopped((id) => restore.now().pending.filter((p) => p.workspaceId === id));
  const here = registerStartHere(router.route, { cfg, tmux, launches, launcher, agents, workspaces, guard, hooks, tracker, restore, changed: () => { sessions.refresh(); poke(); } });
  registerAbout(router.route, { cfg, version, agentVersions, terminal: tmux });
  accounts.routes(router.route);
  providers.routes(router.route);
  hooks.register(router.route);
  auth.routes(router.route);
  const sharedTty = registerSharedTty(router.route, { cfg, auth, access, sessions, terminal: tmux, upgrades, now: options.authNow });
  const modules = loadModules(options.modulesDir || P.join(__dirname, '..', 'modules'),
    { router, cfg, store, events, workspaces, projects, sessions, resolvePath, agents, launcher, models, usage, gitStats, notices, hooks, hookSettings, providers, terminal: tmux, inspector, guard,
      quietFinish: quietTurns, succeeded, keepStopped, keepAwake, inUse, watching, restore, needsUser, unattended, auth, access, upgrades, reveal, front: () => front, agentAuth: createAgentAuth({ launches, workspaces }) });

  let stopping = null;
  let later = null;
  // What there was no room for is tried again until it is back or the user has said otherwise.
  function bringBack() {
    restore.startup().then((r) => {
      if (stopping || !r || !r.failed.some((f) => /^machine\./.test(f.code || ''))) return;
      later = setTimeout(bringBack, 60000);
      later.unref();
    }).catch((e) => console.error(`[restore] ${e.stack || e}`));
  }
  return {
    dispatch: router.dispatch,
    terminal: tmux,
    auth,
    upgrades,
    reveal,
    routes: router.routes,
    modules,
    // Parts used by the tests.
    parts: { software, providers, store, events, workspaces, projects, sessions, launches, tracker, hooks, monitor, tmux, restore, keepAwake, guard },
    async start(port, gateway = null) {
      front = { origin: `http://127.0.0.1:${port}`, gateway: !!gateway, cookie: gateway ? gateway.cookie() : '', wsPort: typeof tmux.wsPort === 'function' ? tmux.wsPort : () => tmux.wsPort || 0 };
      baseUrl = options.hookBase || loopbackBase(cfg.bind, port);
      try { here.listening(loopbackBase(cfg.bind, port)); } catch (e) { console.error(`[start-here] ${e.message}`); }
      // Both look at what the previous run left, so both begin before any request is served.
      const recovered = workspaces.recover().catch((e) => console.error(`[recover] ${e.stack || e}`));
      await restore.scan().catch((e) => console.error(`[restore] ${e.stack || e}`));
      launches.release();
      await recovered;
      if (stopping) return;
      // Before agents are brought back: a machine that has just gone down is not filled up again.
      await guard.start().catch((e) => console.error(`[guard] ${e.stack || e}`));
      if (stopping) return;
      monitor.start();
      // Before agents are brought back too: a copy that was being changed when the server went down.
      await software.begin().catch((e) => console.error(`[software] ${e.stack || e}`));
      if (stopping) return;
      bringBack();
    },
    stop() {
      if (!stopping) {
        const flushing = []; // what modules still have to write
        events.emit('shutdown', { waitUntil: (promise) => flushing.push(promise) }); // modules drop their timers
        clearTimeout(later);
        flushing.push(guard.stop());
        workspaces.stop();
        fileChanges.stop();
        usage.stop();
        flushing.push(software.stop(), agentVersions.setup.stop());
        accounts.stop();
        providers.stop();
        sharedTty.stop();
        auth.stop();
        events.close();
        if (tmux.close) tmux.close();
        stopping = Promise.all([monitor.stop(), store.flush(), log.flush(), ...flushing]).catch((e) => console.error(`[stop] ${e.message}`)).then(() => store.close());
      }
      return stopping;
    },
    flushSync: () => store.flushSync()
  };
}

module.exports = { createApp };
