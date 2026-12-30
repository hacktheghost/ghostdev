'use strict';
// Agent sessions that died with the machine. After a reboot the launch records are still
// there but tmux has none of their sessions: those agents are started again in their
// workspace, resuming the conversation when the agent can (GHOSTDEV_RESTORE_SESSIONS).
const { createMutex, truncate } = require('./util');
const { SAME_SESSION_MS } = require('./launches');

// What a shutdown does to an agent (SIGHUP, SIGKILL, SIGTERM). Any other recorded status
// means the agent had already ended, by itself or because the user stopped it.
const KILLED = new Set([129, 137, 143]);
const MAX_PENDING = 200;

// keepStopped(workspaceId) -> true when something else (a finished mission) says no.
function createRestore({ cfg, store, events, launches, tmux, workspaces, agents, notices, keepStopped = () => false }) {
  const mode = cfg.canLaunch ? cfg.restoreSessions : 'off';
  const pending = new Map((store.get('restore') || []).map((p) => [p.session, p])); // lost session -> what ran there
  const lock = createMutex();
  let scanning = null; // requests that arrive while the server starts wait for the scan

  // The conversation only tells sessions apart for agents that can be told which one to resume.
  const slot = (p, def) => `${p.workspaceId}\0${p.agent}\0${(def.resumeSessionArgs && p.conversation) || ''}`;

  // Drop what can no longer be restored, or no longer should be.
  function prune() {
    const before = pending.size;
    const newest = new Map();
    for (const p of pending.values()) {
      const ws = workspaces.get(p.workspaceId);
      const def = agents.get(p.agent);
      const running = (r) => r.agent === p.agent && r.argc > 0 && r.exitCode === null;
      // The user has archived the workspace or started the agent again meanwhile.
      if (!ws || ws.status !== 'ready' || !def || keepStopped(p.workspaceId) || launches.ofWorkspace(p.workspaceId).some(running)) {
        pending.delete(p.session);
        continue;
      }
      // Two sessions that would resume the same conversation: only the latest comes back.
      const other = newest.get(slot(p, def));
      if (other) pending.delete(other.created > p.created ? p.session : other.session);
      if (pending.has(p.session)) newest.set(slot(p, def), p);
    }
    return pending.size !== before;
  }

  const save = () => store.set('restore', [...pending.values()]);

  function view() {
    if (prune()) save();
    return {
      mode,
      pending: [...pending.values()].map((p) => {
        const def = agents.get(p.agent);
        return {
          session: p.session, workspaceId: p.workspaceId, workspace: workspaces.get(p.workspaceId).name,
          agent: p.agent, agentName: def.name, resume: !!def.resumeArgs, lostAt: p.lostAt
        };
      })
    };
  }
  const announce = () => { save(); events.emit('restore', view()); };

  // Called once at startup, before any record is dropped for having no session.
  function scan() {
    scanning = look();
    return scanning;
  }
  const scanned = () => Promise.resolve(scanning).catch(() => {});

  async function look() {
    if (mode === 'off') pending.clear(); // and what is found lost now is only forgotten
    await launches.refreshExits();
    const live = new Map((await tmux.list()).map((s) => [s.name, s.created]));
    // A reboot takes the tmux server with it. One that has been running since before a
    // session was started did not lose that session: somebody closed it there while this
    // server was not looking, and what the user closed is not started again.
    const serverStarted = typeof tmux.serverStarted === 'function' ? await tmux.serverStarted() : null;
    // A tmux server that runs has at least one session. One that answers its start time and
    // lists nothing while agents are on record did not answer properly (a machine out of memory,
    // a listing cut short): nothing can be concluded, and nothing is forgotten.
    const recorded = launches.all().filter((r) => r.argc > 0 && r.agent !== 'shell' && r.exitCode === null).length;
    if (!live.size && serverStarted !== null && recorded) {
      console.error(`[restore] tmux is running but lists no session while ${recorded} agent session(s) are on record: scan skipped, records kept`);
      return;
    }
    const closedThere = (r) => serverStarted !== null && !live.has(r.session) && serverStarted * 1000 <= r.created + SAME_SESSION_MS;
    const now = Date.now();
    for (const r of launches.all()) {
      if (!(r.argc > 0) || r.agent === 'shell' || pending.has(r.session)) continue;
      if (r.exitCode !== null && !KILLED.has(r.exitCode)) continue;
      const created = live.get(r.session);
      if (created !== undefined && created * 1000 <= r.created + SAME_SESSION_MS) continue; // still there
      if (mode !== 'off' && !closedThere(r)) pending.set(r.session, {
        session: r.session, workspaceId: r.workspaceId, agent: r.agent, permission: r.permission || null, model: r.model || null, account: r.account || null,
        conversation: r.claudeSessionId || null, created: r.created, lostAt: now
      });
      // The workspace no longer lists it. Set aside, not destroyed: should tmux list this very
      // session again, it gets its record and tokens back.
      if (typeof launches.retire === 'function') launches.retire(r.session, now);
      else await launches.remove(r.session);
    }
    prune();
    for (const session of [...pending.keys()].slice(0, Math.max(0, pending.size - MAX_PENDING))) pending.delete(session);
    save();
  }

  const chosen = (sessions) => (Array.isArray(sessions) ? sessions.filter((s) => pending.has(s)) : [...pending.keys()]);

  // Start the lost sessions again: all of them, or those named in `sessions`.
  function run({ sessions } = {}) {
    return lock('restore', async () => {
      await scanned();
      prune();
      const restored = [];
      const failed = [];
      for (const name of chosen(sessions)) {
        const p = pending.get(name);
        const def = agents.get(p.agent);
        pending.delete(name); // whatever happens, it is not offered twice
        try {
          const started = await workspaces.terminal({
            id: p.workspaceId, agent: p.agent, permission: p.permission, model: p.model, resume: !!def.resumeArgs, conversation: p.conversation, account: p.account
          });
          restored.push({ was: name, session: started.session, workspaceId: p.workspaceId, agent: p.agent, resumed: !!def.resumeArgs });
        } catch (e) {
          const message = truncate(e.message || String(e), 300);
          const { code = null, params = {} } = e.extra || {};
          const ws = workspaces.get(p.workspaceId);
          failed.push({ session: name, workspaceId: p.workspaceId, agent: p.agent, error: message, code });
          notices.add({ level: 'error', workspaceId: p.workspaceId, title: ws ? ws.name : name, body: `Could not restore the ${def.name} session: ${message}`,
            state: 'error', code: 'session.restoreFailed', params: { workspace: ws ? ws.name : null, agent: def.name, message, reason: code, reasonParams: params } });
        }
      }
      announce();
      return { restored, failed, pending: view().pending };
    });
  }

  // Forget lost sessions without starting them: all of them, or those named in `sessions`.
  function dismiss({ sessions } = {}) {
    return lock('restore', async () => {
      await scanned();
      for (const name of chosen(sessions)) pending.delete(name);
      announce();
      return { ok: true, pending: view().pending };
    });
  }

  return { scan, run, dismiss, view: async () => { await scanned(); return view(); } };
}

module.exports = { createRestore };
