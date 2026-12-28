'use strict';
// Totals of a workspace's timeline: what was done, how long agents worked, how long they waited
// for the user, and what it cost.

const MAX_FILES = 100;
const WAITING = new Set(['perms', 'input', 'error']); // states that need the user

const bump = (counts, key) => { counts[key] = (counts[key] || 0) + 1; };

// items: timeline entries, oldest first. live: Map session -> state of the sessions running now.
function summarize(items, { now = Date.now(), live = new Map() } = {}) {
  const turns = { total: 0, finished: 0, interrupted: 0, error: 0, running: 0 };
  // Names come from the agent: no prototype to collide with.
  const tools = { total: 0, failed: 0, denied: 0, byName: Object.create(null) };
  const permissions = { total: 0, allowed: 0, denied: 0, interrupted: 0, open: 0 };
  const subagents = { total: 0, byType: Object.create(null) };
  const waitingMs = { permission: 0, reply: 0 };
  const files = new Map();    // path -> { path, edits, lastAt }
  const usage = new Map();    // Claude session -> its latest sample
  const previous = new Map(); // session -> its last turn, while the user owes it an answer
  const sessions = new Set();
  let busyMs = 0, since = null, lastActivity = null, latest = null, spans = 0;
  // Until when an entry without an end lasted.
  const until = (e) => (e.end !== null ? e.end : live.has(e.s) ? now : e.updated);

  for (const e of items) {
    sessions.add(e.s);
    since = since === null ? e.at : Math.min(since, e.at);
    lastActivity = Math.max(lastActivity || 0, e.updated);
    switch (e.type) {
      case 'turn': {
        turns.total++;
        if (e.end === null) turns.running += live.has(e.s) ? 1 : 0;
        else if (turns[e.outcome] !== undefined) turns[e.outcome]++;
        busyMs += Math.max(0, until(e) - e.at - e.waitedMs);
        const before = previous.get(e.s);
        if (before && !e.auto) waitingMs.reply += Math.max(0, e.at - before.end);
        previous.delete(e.s);
        // Background agents wake Claude up by themselves: nobody is being waited for.
        if (e.end !== null && !e.pending) previous.set(e.s, e);
        break;
      }
      case 'session':
        previous.delete(e.s);
        break;
      case 'tool':
        tools.total++;
        bump(tools.byName, e.name);
        if (e.denied) tools.denied++;
        else if (e.ok === false && !e.cut) tools.failed++;
        if (e.file && e.ok !== false) {
          const file = files.get(e.file) || { path: e.file, edits: 0, lastAt: 0 };
          file.edits++;
          file.lastAt = e.at;
          files.set(e.file, file);
        }
        break;
      case 'permission':
        permissions.total++;
        if (e.answer === null) permissions.open += live.has(e.s) ? 1 : 0;
        else if (e.answer === 'allowed' || e.answer === 'answered') permissions.allowed++;
        else if (e.answer === 'interrupted') permissions.interrupted++;
        else permissions.denied++;
        waitingMs.permission += e.waitMs !== null ? e.waitMs : live.has(e.s) ? now - e.at : 0;
        break;
      case 'subagent':
        subagents.total++;
        bump(subagents.byType, e.agentType || 'unknown');
        break;
      case 'usage':
        usage.set(e.claudeSession || e.s, e);
        if (!latest || e.updated >= latest.updated) latest = e;
        break;
      case 'span':
        spans++;
        busyMs += Math.max(0, until(e) - e.at);
        break;
      default:
    }
  }
  // Waiting right now.
  for (const [s, turn] of previous) if (live.get(s) === 'input' || live.get(s) === 'error') waitingMs.reply += Math.max(0, now - turn.end);

  const total = (key) => {
    let sum = null;
    for (const sample of usage.values()) if (sample[key] !== null) sum = (sum || 0) + sample[key];
    return sum;
  };
  const hooks = turns.total + tools.total > 0;
  return {
    source: hooks && spans ? 'mixed' : hooks ? 'hooks' : spans ? 'screen' : null,
    since,
    lastActivity,
    sessions: [...sessions],
    turns,
    tools,
    permissions,
    subagents,
    files: [...files.values()].sort((a, b) => b.edits - a.edits || b.lastAt - a.lastAt).slice(0, MAX_FILES),
    filesTouched: files.size,
    busyMs,
    waitingMs,
    waitingNow: [...live.values()].some((state) => WAITING.has(state)),
    usage: {
      costUsd: total('costUsd'),
      inputTokens: total('inputTokens'),
      outputTokens: total('outputTokens'),
      contextPct: latest && latest.contextPct,
      model: latest && latest.model,
      fiveHourPct: latest && latest.fiveHourPct,
      sevenDayPct: latest && latest.sevenDayPct
    }
  };
}

module.exports = { summarize };
