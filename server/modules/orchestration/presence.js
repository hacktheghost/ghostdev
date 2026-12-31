'use strict';
// What each mission agent is really doing, from the session list, the processes and the hooks.
// Nothing here is assumed: what has not been observed is null, and every value names its source.
const { describeTool } = require('../../lib/hook-state');
const { summaryLine } = require('../shared/redact');

const UNKNOWN = Object.freeze({
  state: null, stateSource: null, detail: '', background: null, session: null, agentRunning: null,
  lastActivityAt: null, lastActivitySource: null, observedAt: null
});

// Agents without hooks are only known to print or not: "quiet" does not mean "waiting for you".
function stateOf(s) {
  if (s.state === 'busy') return 'busy';
  if (s.state === 'perms') return 'permission';
  if (s.state === 'error') return 'error';
  if (s.state === 'input') return s.source === 'activity' ? 'quiet' : s.background > 0 ? 'background' : 'waiting';
  return 'ended';
}

// ctx: { app, tracked() -> Set of workspace ids, changed(wsIds), logState(ws, facts), logTool(ws, tool) }
function createPresence(ctx) {
  const { app } = ctx;
  const known = new Map(); // workspace -> facts
  const hooked = new Map(); // session -> { at, tool, toolAt }
  let running = null, again = false, soon = null, stopped = false;

  function observe(id, list, alive, checkedAt, statusBefore) {
    const ws = app.workspaces.get(id);
    const own = list.filter((s) => s.workspaceId === id && s.agent && s.agent !== 'shell');
    const live = alive.filter((r) => r.workspaceId === id);
    const facts = Object.assign({}, UNKNOWN, {
      observedAt: checkedAt, session: live.length ? live[live.length - 1].session : own.length ? own[own.length - 1].name : null,
      agentRunning: live.length > 0
    });
    if (!ws) return Object.assign(facts, { state: 'removed', stateSource: 'workspace', session: null });
    if (ws.status === 'archived') return Object.assign(facts, { state: 'archived', stateSource: 'workspace', session: null });
    if (ws.status === 'creating') return Object.assign(facts, { state: 'starting', stateSource: 'workspace' });
    if (ws.status === 'error') return Object.assign(facts, { state: 'error', stateSource: 'workspace', detail: ws.error || '' });
    if (!live.length) {
      // The workspace finished creating while the process snapshot was in flight: do not call it ended.
      if (statusBefore === 'creating') return Object.assign(facts, { state: 'starting', stateSource: 'workspace' });
      return Object.assign(facts, { state: 'ended', stateSource: 'process' });
    }
    const s = list.find((x) => x.name === facts.session);
    if (!s) return facts;
    const hooks = hooked.get(s.name);
    return Object.assign(facts, {
      state: stateOf(s), stateSource: s.source, detail: summaryLine(s.detail || '', 200),
      background: s.source === 'hooks' ? s.background : null,
      lastActivityAt: hooks ? hooks.at : s.activity * 1000, lastActivitySource: hooks ? 'hooks' : 'terminal'
    });
  }

  async function read() {
    const checkedAt = Date.now();
    const ids = ctx.tracked();
    if (!ids.size) return;
    const statusBefore = new Map([...ids].map((id) => [id, (app.workspaces.get(id) || {}).status || null]));
    const [list, alive] = await Promise.all([app.sessions.list(), app.sessions.running()]);
    if (stopped) return;
    const changed = [];
    for (const id of ids) {
      const was = statusBefore.get(id);
      const facts = observe(id, list, alive, checkedAt, was);
      if (was === 'creating' && facts.state === 'starting' && (app.workspaces.get(id) || {}).status === 'ready') again = true;
      const before = known.get(id);
      known.set(id, facts);
      if (!before || before.state !== facts.state || before.session !== facts.session) changed.push(id);
      if (facts.state) ctx.logState(id, facts);
    }
    for (const session of hooked.keys()) if (!list.some((s) => s.name === session)) hooked.delete(session);
    ctx.changed(changed);
  }

  // One reading at a time; a request that arrives meanwhile gets a fresh one afterwards.
  function refresh() {
    if (stopped) return Promise.resolve();
    if (running) { again = true; return running.then(() => running || undefined); }
    running = read().catch((e) => console.error(`[crews] presence: ${e.message}`)).finally(() => {
      running = null;
      if (again) { again = false; refresh(); }
    });
    return running;
  }

  function kick() {
    if (stopped || soon) return;
    soon = setTimeout(() => { soon = null; refresh(); }, 50).unref();
  }

  app.hooks.on(({ session, workspaceId }, event) => {
    if (stopped || !ctx.tracked().has(workspaceId)) return;
    const entry = hooked.get(session) || { tool: null };
    entry.at = Date.now();
    hooked.set(session, entry);
    const name = String(event.tool_name || '').slice(0, 100);
    if (event.hook_event_name === 'PreToolUse' && name) {
      entry.tool = { name, summary: summaryLine(describeTool(name, event.tool_input), 160), since: entry.at, subagent: !!event.agent_id };
      ctx.logTool(workspaceId, entry.tool);
    } else if (/^PostToolUse/.test(event.hook_event_name)) {
      if (entry.tool && entry.tool.name === name) entry.tool = null;
    } else if (['Stop', 'UserPromptSubmit', 'SessionEnd', 'Interrupt'].includes(event.hook_event_name)) {
      entry.tool = null;
    }
    kick();
  });

  return {
    refresh,
    kick,
    // The facts plus the tool in use. toolSource null: this agent does not tell.
    of(id) {
      const facts = known.get(id) || UNKNOWN;
      const hooks = facts.session ? hooked.get(facts.session) : null;
      const current = !!hooks && facts.agentRunning === true;
      return Object.assign({}, facts, { tool: current && hooks.tool ? Object.assign({}, hooks.tool) : null, toolSource: current ? 'hooks' : null });
    },
    forget: (id) => known.delete(id),
    stop() {
      stopped = true;
      clearTimeout(soon);
    }
  };
}

module.exports = { createPresence, stateOf };
