'use strict';
// Sessions that are not running and can be brought back: those that died with the machine (or
// with the tmux server or session host that held them) and agents that were put to sleep
// (hibernate.js). Agents continue their conversation when their CLI can; shells come back
// empty, in the folder they were last in. See docs/resume.md.
const os = require('os');
const { HttpError } = require('./http');
const { createMutex, truncate, exists } = require('./util');
const { SAME_SESSION_MS, SESSION_RE } = require('./launches');
const { resumeKind } = require('./agents');

// What a shutdown does to an agent (SIGHUP, SIGKILL, SIGTERM). Any other recorded status
// means the agent had already ended, by itself or because the user stopped it.
const KILLED = new Set([129, 137, 143]);
const MAX_PENDING = 200;
const MAX_NAMES = 20;       // earlier names a session remembers
const CLOSING_MS = 15000;   // a session ghostdev is ending is not a lost one for this long
const SLEEP_MINUTES = [0, 15, 30, 60, 120, 240, 480, 1440];

const isShell = (r) => r.agent === 'shell';
const isAgent = (r) => r.argc > 0 && !isShell(r);
// Not ended by itself or by the user, as far as anybody wrote down.
const unended = (r) => r.exitCode === null || KILLED.has(r.exitCode);

// accountEnv(agentId, account) -> what an account adds to the environment of its sessions.
// keepStopped(workspaceId) -> true when something else (a finished mission) says no.
function createRestore({ cfg, store, events, launches, tmux, workspaces, agents, notices, accountEnv = () => ({}), keepStopped = () => false }) {
  const pending = new Map((store.get('restore') || []).map((p) => [p.session, p])); // session that is not running -> what ran there
  const loose = new Map(Object.entries(store.get('looseSessions') || {})); // sessions of no workspace: name -> { cwd, created }
  const closing = new Map(); // session ghostdev is ending or renaming -> when
  const lock = createMutex();
  let scanning = null; // requests that arrive while the server starts wait for the scan
  let ready = false;   // the scan is over: observe() may compare
  let before = null;   // what the terminal backend listed last: name -> created

  // ---- settings ------------------------------------------------------------

  const saved = () => Object.assign({ auto: false, sleepMinutes: 0 }, store.get('restoreSettings'));
  // The configuration decides when it says `off` or `auto`; else the user's own switch.
  const fixed = () => cfg.restoreSessions === 'off' || cfg.restoreSessions === 'auto';
  const mode = () => (!cfg.canLaunch ? 'off' : fixed() ? cfg.restoreSessions : saved().auto ? 'auto' : 'ask');
  const settings = () => ({ auto: mode() === 'auto', fixed: !cfg.canLaunch || fixed(), sleepMinutes: cfg.canLaunch ? saved().sleepMinutes : 0, sleepChoices: SLEEP_MINUTES });
  function configure({ auto, sleepMinutes } = {}) {
    const bad = (field) => new HttpError(400, `${field} is not valid`, { code: 'restore.badSetting', params: { field } });
    const next = saved();
    if (auto !== undefined) {
      if (typeof auto !== 'boolean') throw bad('auto');
      if (settings().fixed && auto !== settings().auto) throw new HttpError(409, 'GHOSTDEV_RESTORE_SESSIONS decides this', { code: 'restore.fixed', params: {} });
      next.auto = auto;
    }
    if (sleepMinutes !== undefined) {
      if (!SLEEP_MINUTES.includes(sleepMinutes)) throw bad('sleepMinutes');
      next.sleepMinutes = sleepMinutes;
    }
    store.set('restoreSettings', next);
    return settings();
  }

  // ---- the list ------------------------------------------------------------

  // How `p` comes back: 'conversation' (its own), 'latest' (the newest in its folder), 'new'
  // (the agent starts with an empty conversation) or 'shell'.
  const how = (p, def) => (isShell(p) ? 'shell' : p.fresh ? 'new' : resumeKind(def, p.conversation));

  function entry(r, reason, now) {
    const p = {
      session: r.session, workspaceId: r.workspaceId, agent: r.agent, permission: r.permission || null, model: r.model || null, account: r.account || null,
      conversation: r.claudeSessionId || null, created: r.created, lostAt: now, reason, was: r.was || []
    };
    if (isShell(r)) p.cwd = r.cwd || null;
    // Nothing was ever said in it: there is no conversation, and asking for one ends in an error.
    if (r.detect === 'claude-hooks' && r.turned === false) p.fresh = true;
    const def = p.conversation ? agents.get(r.agent) : null;
    if (def && def.kept) {
      let env = cfg.env;
      try { env = Object.assign({}, env, accountEnv(r.agent, r.account || undefined)); } catch (e) { /* an account that was removed */ }
      const kept = def.kept(env, p.conversation);
      if (kept === false) p.fresh = true;
      if (kept === null) p.conversation = null; // the latest one of the folder, then
    }
    return p;
  }
  const looseEntry = (session, l, now) => ({ session, workspaceId: null, agent: 'shell', cwd: l.cwd || null, created: l.created, lostAt: now, reason: 'restart', was: [] });

  // What two sessions must share to be one: the conversation they would continue. Agents that
  // can only continue the latest one share it; those that start empty share nothing.
  const slot = (p, def) => {
    const as = how(p, def);
    return `${p.workspaceId}\0${p.agent}\0${as === 'conversation' ? p.conversation : as === 'latest' ? '' : `new ${p.session}`}`;
  };

  // Drop what can no longer be restored, or no longer should be.
  function prune() {
    const size = pending.size;
    const newest = new Map();
    for (const p of pending.values()) {
      if (!p.workspaceId) continue;
      const ws = workspaces.get(p.workspaceId);
      const def = agents.get(p.agent);
      if (!ws || ws.status !== 'ready' || !def || keepStopped(p.workspaceId)) { pending.delete(p.session); continue; }
      if (isShell(p)) continue;
      // The user has started the agent again meanwhile: it has this conversation, or may have.
      const as = how(p, def);
      const running = (r) => r.agent === p.agent && r.argc > 0 && r.exitCode === null && !pending.has(r.session) && (as === 'latest' || r.claudeSessionId === p.conversation);
      if (as !== 'new' && launches.ofWorkspace(p.workspaceId).some(running)) { pending.delete(p.session); continue; }
      // Two sessions that would resume the same conversation: only the latest comes back.
      const other = newest.get(slot(p, def));
      if (other) pending.delete(other.created > p.created ? p.session : other.session);
      if (pending.has(p.session)) newest.set(slot(p, def), p);
    }
    return pending.size !== size;
  }

  const save = () => store.set('restore', [...pending.values()]);
  const saveLoose = () => store.set('looseSessions', Object.fromEntries(loose));
  const cap = () => { for (const session of [...pending.keys()].slice(0, Math.max(0, pending.size - MAX_PENDING))) pending.delete(session); };

  function view() {
    if (prune()) save();
    return {
      mode: mode(),
      pending: [...pending.values()].map((p) => {
        const def = agents.get(p.agent);
        const ws = p.workspaceId ? workspaces.get(p.workspaceId) : null;
        const as = how(p, def);
        return {
          session: p.session, workspaceId: p.workspaceId, workspace: ws ? ws.name : null,
          agent: p.agent, agentName: def ? def.name : p.agent, resume: as === 'conversation' || as === 'latest', how: as,
          reason: p.reason || 'restart', cwd: p.cwd || null, lostAt: p.lostAt
        };
      })
    };
  }
  const announce = () => { save(); events.emit('restore', view()); };

  // ---- what was lost -------------------------------------------------------

  // When the tmux server or session host that runs now was started (epoch seconds), or null.
  const serverStarted = async () => (typeof tmux.serverStarted === 'function' ? tmux.serverStarted() : null);
  // tmux tells whole seconds, and the first session of a server is on record before the server is.
  const SLACK = tmux.kind === 'pty' ? 0 : SAME_SESSION_MS;

  // Called once at startup, before any record is dropped for having no session.
  function scan() {
    scanning = look().finally(() => { ready = true; });
    return scanning;
  }
  const scanned = () => Promise.resolve(scanning).catch(() => {});

  async function look() {
    // What is found lost now is only forgotten. Agents that sleep were not lost.
    if (mode() === 'off') for (const p of [...pending.values()]) if (p.reason !== 'sleep') pending.delete(p.session);
    await launches.refreshExits();
    const live = new Map((await tmux.list()).map((s) => [s.name, s.created]));
    // A reboot takes the tmux server with it. One that has been running since before a
    // session was started did not lose that session: somebody closed it there while this
    // server was not looking, and what the user closed is not started again.
    const started = await serverStarted();
    // A tmux server that runs has at least one session. One that answers its start time and
    // lists nothing while agents are on record did not answer properly (a machine out of memory,
    // a listing cut short): nothing can be concluded, and nothing is forgotten. The session host
    // does run without sessions.
    const recorded = launches.all().filter((r) => isAgent(r) && r.exitCode === null).length;
    if (!live.size && started !== null && recorded && tmux.kind !== 'pty') {
      console.error(`[restore] tmux is running but lists no session while ${recorded} agent session(s) are on record: scan skipped, records kept`);
      return;
    }
    const closedThere = (session, latest) => started !== null && !live.has(session) && started * 1000 <= latest;
    const now = Date.now();
    for (const r of launches.all()) {
      if (!(isAgent(r) || isShell(r)) || pending.has(r.session) || !unended(r)) continue;
      const created = live.get(r.session);
      if (created !== undefined && created * 1000 <= r.created + SAME_SESSION_MS) continue; // still there
      if (mode() !== 'off' && !closedThere(r.session, r.created + SLACK)) pending.set(r.session, entry(r, 'restart', now));
      // The workspace no longer lists it. Set aside, not destroyed: should tmux list this very
      // session again, it gets its record and tokens back.
      if (typeof launches.retire === 'function') launches.retire(r.session, now);
      else await launches.remove(r.session);
    }
    for (const [name, l] of [...loose]) {
      if (live.has(name)) { pending.delete(name); continue; }
      if (mode() !== 'off' && !closedThere(name, l.created + 999)) pending.set(name, looseEntry(name, l, now));
      loose.delete(name);
    }
    saveLoose();
    prune();
    cap();
    save();
  }

  // Terminals ghostdev opens for one job, a sign-in or an installation (accounts.js,
  // agent-setup): there is nothing to come back to.
  const errand = (name) => { const m = /^g-(?:account|setup)-(.+?)(?:-\d+)?$/.exec(name); return !!m && !!agents.get(m[1]); };

  // Remember where the shells are: that is all that is known of them after a restart.
  function note(live) {
    let changed = false;
    for (const s of live.values()) {
      if (SESSION_RE.test(s.name)) {
        const r = launches.get(s.name);
        if (r && isShell(r) && s.cwd && r.cwd !== s.cwd) launches.patch(s.name, { cwd: s.cwd });
        continue;
      }
      if (errand(s.name)) continue;
      const known = loose.get(s.name);
      const created = s.created * 1000;
      if (known && known.created === created && (!s.cwd || known.cwd === s.cwd)) continue;
      loose.set(s.name, { cwd: s.cwd || (known && known.created === created ? known.cwd : null), created });
      changed = true;
    }
    return changed;
  }

  // Every listing of the terminal backend while the server runs. Sessions that vanished because
  // the backend itself ended (tmux was killed, the session host was started again) are offered
  // like those of a reboot, before anybody is told that they are not listed.
  async function observe(sessions) {
    if (!ready || !cfg.canLaunch) return;
    const live = new Map(sessions.map((s) => [s.name, s]));
    const last = before;
    before = new Map(sessions.map((s) => [s.name, s.created]));
    const off = mode() === 'off';
    let changed = false;
    for (const name of [...pending.keys()]) if (live.has(name)) changed = pending.delete(name) || changed;

    const now = Date.now();
    const gone = last ? [...last].filter(([name, created]) => !live.has(name) || live.get(name).created > created) : [];
    const candidates = [];
    for (const [name, created] of gone) {
      const ended = closing.has(name) && now - closing.get(name) < CLOSING_MS;
      closing.delete(name);
      const r = launches.get(name);
      if (!ended && !off && !live.has(name)) {
        if (r && (isAgent(r) || isShell(r)) && unended(r)) candidates.push({ created, agent: isAgent(r), make: () => entry(r, 'restart', now) });
        else if (loose.has(name)) { const l = loose.get(name); candidates.push({ created, agent: false, make: () => looseEntry(name, l, now) }); }
      }
    }
    if (candidates.length) {
      const started = await serverStarted();
      // No server at all: it was killed, or it ended because its last shell did.
      const died = started === null && (candidates.length > 1 || candidates.some((c) => c.agent));
      for (const c of candidates) {
        if (!died && !(started !== null && Math.floor(started) > c.created)) continue; // created: whole seconds
        const p = c.make();
        pending.set(p.session, p);
        changed = true;
      }
      cap();
    }
    const dropped = gone.filter(([name]) => loose.delete(name)).length > 0;
    if (off ? loose.size > 0 && (loose.clear(), true) : note(live) || dropped) saveLoose();
    if (changed) announce();
  }

  // ---- bringing back, forgetting, putting to sleep ---------------------------

  // The record of a session lost a moment ago is still there: a server that starts now would
  // find it lost once more.
  const setAside = (name) => { if (launches.get && launches.get(name)) launches.retire(name); };
  const chosen = (sessions) => (Array.isArray(sessions) ? sessions.filter((s) => pending.has(s)) : [...pending.keys()]);

  async function folder(p) {
    for (const dir of [p.cwd, (cfg.env || {}).HOME || os.homedir(), cfg.filesRoot]) if (dir && await exists(dir)) return dir;
    return os.homedir();
  }

  async function start(p, def) {
    if (!p.workspaceId) {
      await tmux.newShell(p.session, { cwd: await folder(p) });
      return p.session;
    }
    const was = [p.session, ...(p.was || [])].slice(0, MAX_NAMES);
    if (isShell(p)) return (await workspaces.terminal({ id: p.workspaceId, agent: 'shell' }, { was, cwd: p.cwd })).session;
    const as = how(p, def);
    return (await workspaces.terminal({
      id: p.workspaceId, agent: p.agent, permission: p.permission, model: p.model, resume: as !== 'new', conversation: p.conversation, account: p.account
    }, { was })).session;
  }

  // Start sessions again: all of them, or those named in `sessions`.
  function run({ sessions } = {}) {
    return lock('restore', async () => {
      await scanned();
      prune();
      const restored = [];
      const failed = [];
      const names = chosen(sessions);
      const live = new Set(names.length ? (await tmux.list()).map((s) => s.name) : []);
      for (const name of names) {
        const p = pending.get(name);
        if (!p) continue;
        const def = agents.get(p.agent);
        pending.delete(name); // whatever happens, it is not offered twice
        if (live.has(name)) continue; // it was never gone, or somebody opened it
        setAside(name);
        try {
          const session = await start(p, def);
          const as = how(p, def);
          restored.push({ was: name, session, workspaceId: p.workspaceId, agent: p.agent, resumed: as === 'conversation' || as === 'latest' });
        } catch (e) {
          const message = truncate(e.message || String(e), 300);
          const { code = null, params = {} } = e.extra || {};
          // No room on the machine now: it stays on offer, and so do the ones after it.
          if (/^machine\./.test(code || '')) {
            pending.set(name, p);
            failed.push({ session: name, workspaceId: p.workspaceId, agent: p.agent, error: message, code, params });
            break;
          }
          const ws = p.workspaceId ? workspaces.get(p.workspaceId) : null;
          failed.push({ session: name, workspaceId: p.workspaceId, agent: p.agent, error: message, code });
          notices.add({ level: 'error', workspaceId: p.workspaceId, title: ws ? ws.name : name, body: `Could not restore the ${def.name} session: ${message}`,
            state: 'error', code: 'session.restoreFailed', params: { workspace: ws ? ws.name : null, agent: def.name, message, reason: code, reasonParams: params } });
        }
      }
      announce();
      return { restored, failed, pending: view().pending };
    });
  }

  // Forget sessions without starting them: all that a restart stopped, or those named in `sessions`.
  function dismiss({ sessions } = {}) {
    return lock('restore', async () => {
      await scanned();
      for (const name of chosen(sessions)) {
        if (!Array.isArray(sessions) && pending.get(name).reason === 'sleep') continue;
        pending.delete(name);
        setAside(name);
      }
      announce();
      return { ok: true, pending: view().pending };
    });
  }

  // When the server starts and the user wants everything back. Agents that were asleep stay
  // so, and of the loose sessions only those opened from ghostdev (their names begin with "g-")
  // are made: another name may be one that the user's own start scripts are about to create.
  async function startup() {
    await scanned();
    if (mode() !== 'auto') return null;
    return run({ sessions: [...pending.values()].filter((p) => p.reason !== 'sleep' && (p.workspaceId || p.session.startsWith('g-'))).map((p) => p.session) });
  }

  // End an idle agent and keep what is needed to continue it.
  async function sleep(record) {
    const p = entry(record, 'sleep', Date.now());
    closing.set(record.session, Date.now());
    await tmux.kill(record.session);
    pending.set(p.session, p);
    save();
    await launches.remove(record.session);
    workspaces.changed(p.workspaceId);
    announce();
  }

  // What is needed to continue the agent of a running session later, for a module that ends it
  // (modules/orchestration/release.js), and what continuing it would give: see how().
  function memory(session) {
    const r = launches.get(session);
    if (!r || !isAgent(r)) return null;
    return { agent: r.agent, permission: r.permission || null, model: r.model || null, account: r.account || null,
      conversation: r.claudeSessionId || null, empty: r.detect === 'claude-hooks' && r.turned === false, created: r.created };
  }
  function resumes(m) {
    const def = m && agents.get(m.agent);
    if (!def || m.empty) return 'new';
    return how(entry({ agent: m.agent, account: m.account, claudeSessionId: m.conversation }, 'released', Date.now()), def);
  }

  return {
    memory, resumes,
    scan, run, dismiss, startup, observe, sleep, settings, configure,
    // ghostdev itself ends or renames this session: it is not lost.
    closing: (name) => { closing.set(name, Date.now()); if (closing.size > 500) closing.delete(closing.keys().next().value); },
    now: view,
    view: async () => { await scanned(); return view(); }
  };
}

module.exports = { createRestore };
