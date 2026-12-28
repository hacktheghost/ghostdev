'use strict';
// Totals of a workspace's timeline: what was done, how long agents worked, how long they waited
// for the user, how long they sat idle with nothing owed, and what it cost.

const MAX_FILES = 100;

const bump = (counts, key) => { counts[key] = (counts[key] || 0) + 1; };

// Length of [from, to] covered by any of the intervals [start, end|null].
function covered(intervals, from, to) {
  let sum = 0, done = from;
  for (const [start, end] of intervals.slice().sort((a, b) => a[0] - b[0])) {
    const a = Math.max(done, start);
    const b = end === null ? to : Math.min(to, end);
    if (b > a) {
      sum += b - a;
      done = b;
    }
  }
  return sum;
}

// items: timeline entries, oldest first. live: Map session -> state of the sessions running now.
// waits: null when every idle turn is the user's to take up. Otherwise (app.humanWaits) the
// times the user did owe an answer; the rest of the idle time is `idleMs`:
// { windows: [[from, to|null]], asks: [[at, answeredAt|null]] }, an ask counting for the turn it
// was made in.
function summarize(items, { now = Date.now(), live = new Map(), waits = null } = {}) {
  const turns = { total: 0, finished: 0, interrupted: 0, error: 0, running: 0 };
  // Names come from the agent: no prototype to collide with.
  const tools = { total: 0, failed: 0, denied: 0, byName: Object.create(null) };
  const permissions = { total: 0, allowed: 0, denied: 0, interrupted: 0, open: 0 };
  const subagents = { total: 0, byType: Object.create(null) };
  const waitingMs = { permission: 0, reply: 0 };
  const files = new Map();    // path -> { path, edits, lastAt }
  const usage = new Map();    // Claude session -> its latest sample
  const previous = new Map(); // session -> its last turn, while nothing has followed it
  const lastTurn = new Map(); // session -> its latest turn
  const sessions = new Set();
  let busyMs = 0, idleMs = 0, since = null, lastActivity = null, latest = null, spans = 0;
  // Until when an entry without an end lasted.
  const until = (e) => (e.end !== null ? e.end : live.has(e.s) ? now : e.updated);
  // The idle time from the end of `turn` until `to`, split by whether the user was to act.
  const wait = (turn, to, byUser = !waits) => {
    const total = Math.max(0, to - turn.end);
    const owed = byUser ? total
      : covered(waits.windows.concat(waits.asks.filter(([at]) => at >= turn.at && at < to)), turn.end, to);
    waitingMs.reply += owed;
    idleMs += total - owed;
  };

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
        if (before && !e.auto) wait(before, e.at);
        previous.delete(e.s);
        lastTurn.set(e.s, e);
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
  // Idle right now. After an error the user is to act, whatever the workspace is part of.
  for (const [s, turn] of previous) {
    if (live.get(s) === 'error') wait(turn, now, true);
    else if (live.get(s) === 'input') wait(turn, now);
  }
  const owes = ([s, state]) => {
    if (state === 'perms' || state === 'error') return true;
    if (state !== 'input') return false;
    if (!waits) return true;
    const turn = lastTurn.get(s);
    return waits.windows.some(([from, to]) => from <= now && (to === null || to > now)) ||
      waits.asks.some(([at, answered]) => answered === null && (!turn || at >= turn.at));
  };
  const waitingNow = [...live].some(owes);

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
    idleMs,
    waitingNow,
    // Who an agent here waits for: the user, nobody (idle, nothing owed), or null while it
    // works or nothing runs.
    waitingFor: waitingNow ? 'human' : live.size && ![...live.values()].includes('busy') ? 'none' : null,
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
