'use strict';
// Puts idle agents to sleep: the process ends, what is needed to continue its conversation
// stays (restore.js), and the user wakes it from its tab. Off unless the user sets a time.
// When in doubt an agent stays awake: only one whose own conversation can be named to its CLI,
// and whose input line can be read (Claude Code and Codex today), is ever ended.
const { typingHazard } = require('./typing-guard');
const { resumeKind } = require('./agents');
const { logLimited } = require('./util');

const CHECK_MS = 5000;

// keepAwake(workspaceId): a module needs its agents (a running mission, a message on its way).
// minuteMs: for the tests.
function createHibernation({ restore, sessions, launches, workspaces, agents, tmux, screenOf = () => null, watched = () => false, keepAwake = () => false, now = Date.now, minuteMs = 60000 }) {
  let busy = false, checked = 0;

  const drafts = (record) => record.detect === 'claude-hooks' || !!(screenOf(record.agent) || {}).prompt;

  // Whether session `s` of the /sessions list may be ended: at its prompt, owed nothing.
  function idle(s, limit, at) {
    if (!s.workspaceId || s.state !== 'input' || s.attention === 'needs-you' || s.asked || s.waitingFor || s.notice || s.background || s.limit || s.windows > 1) return false;
    const record = launches.get(s.name);
    if (!record || !(record.argc > 0) || record.agent === 'shell' || record.exitCode !== null) return false;
    if (at - Math.max(s.since || at, (s.activity || 0) * 1000, record.created) < limit) return false;
    const def = agents.get(record.agent);
    if (!def || !drafts(record) || record.turned === false || resumeKind(def, record.claudeSessionId) !== 'conversation') return false;
    const ws = workspaces.get(s.workspaceId);
    return !!ws && ws.status === 'ready' && !ws.role && !watched(s.name) && !keepAwake(s.workspaceId);
  }

  // Look again just before: the list may be a second old, and the screen may hold a draft.
  async function sleepNow(name, limit) {
    sessions.refresh();
    const s = (await sessions.list()).find((x) => x.name === name);
    const record = launches.get(name);
    if (!s || !record || !idle(s, limit, now())) return false;
    const live = (await tmux.list()).find((x) => x.name === name);
    if (!live || live.panes.length !== 1 || live.panes[0].id !== record.paneId) return false;
    if (typingHazard(record.detect, await tmux.captureStyled(record.paneId), screenOf(record.agent))) return false;
    await launches.refreshExits();
    if (record.exitCode !== null || !idle(s, limit, now())) return false;
    await restore.sleep(record);
    return true;
  }

  // Called with every session list.
  async function observe(list) {
    const minutes = restore.settings().sleepMinutes;
    const at = now();
    if (!minutes || busy || at - checked < Math.min(CHECK_MS, minutes * minuteMs)) return;
    checked = at;
    const limit = minutes * minuteMs;
    const names = list.filter((s) => idle(s, limit, at)).map((s) => s.name);
    if (!names.length) return;
    busy = true;
    try { for (const name of names) await sleepNow(name, limit); }
    catch (e) { logLimited('hibernate', e); }
    finally { busy = false; }
  }

  // sleep(session, idleMs) -> whether it was: for a machine that needs the memory (guard/index.js).
  return { observe, idle, sleep: sleepNow };
}

module.exports = { createHibernation };
