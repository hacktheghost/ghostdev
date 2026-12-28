// What the Activity, Checks and Checkpoints views derive from the server's answers. No DOM and
// no strings: tested with node. Anything the server did not say stays unknown.

// Timeline entries -> blocks, newest first. A turn holds its tool calls, permission dialogs and
// subagents, oldest first; everything else is a block of its own. Usage samples are totals,
// shown in the summary, and left out.
export function groupEntries(entries) {
  const sorted = [...entries].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const turns = new Map();
  const blocks = [];
  for (const e of sorted) {
    if (e.type !== 'turn') continue;
    const block = { key: 'turn:' + e.s + ':' + e.id, at: e.at, turn: e, steps: [] };
    turns.set(e.s + ':' + e.id, block);
    blocks.push(block);
  }
  for (const e of sorted) {
    if (e.type === 'turn' || e.type === 'usage') continue;
    const owner = e.turn ? turns.get(e.s + ':' + e.turn) : null;
    if (owner) owner.steps.push(e);
    else blocks.push({ key: e.type + ':' + e.s + ':' + e.id, at: e.at, entry: e, steps: [] });
  }
  return blocks.sort((a, b) => b.at - a.at || (a.key < b.key ? 1 : -1));
}

// `live`: whether the entry's terminal still runs. Without it an open entry never finished.
export function stepState(e, live) {
  if (e.type === 'tool') {
    if (e.denied) return 'denied';
    if (e.end === null || e.end === undefined) return live ? 'running' : 'unfinished';
    if (e.cut) return 'cut';
    return e.ok === false ? 'failed' : 'ok';
  }
  if (e.type === 'permission') {
    if (e.answer === null || e.answer === undefined) return live ? 'waiting' : 'unfinished';
    return e.answer;
  }
  if (e.type === 'subagent' || e.type === 'span') {
    if (e.end === null || e.end === undefined) return live ? 'running' : 'unfinished';
    return e.type === 'span' ? e.outcome || 'ended' : 'ok';
  }
  return 'ok';
}

export function turnState(turn, live) {
  if (turn.end === null || turn.end === undefined) {
    if (!live) return 'unfinished';
    return turn.waiting ? 'waiting' : 'running';
  }
  return turn.outcome || 'ended';
}

const PROBLEM = new Set(['failed', 'denied', 'auto-denied', 'error']);

// filter: 'all' | 'failed' | 'permissions'. Turns with nothing left to show are dropped.
export function filterBlocks(blocks, filter, liveOf) {
  if (filter === 'all') return blocks;
  const wanted = (e) => (filter === 'permissions' ? e.type === 'permission' : PROBLEM.has(stepState(e, liveOf(e.s))));
  const out = [];
  for (const block of blocks) {
    if (!block.turn) {
      if (wanted(block.entry)) out.push(block);
      continue;
    }
    const steps = block.steps.filter(wanted);
    const own = filter === 'failed' && block.turn.outcome === 'error';
    if (steps.length || own) out.push({ ...block, steps });
  }
  return out;
}

// One check of a workspace (GET /checks/status): what can be said about it now.
// `current`: true when the result is about the code as it is now, false when the code changed
// since, null when the server could not tell, undefined while the answer is being fetched.
export function checkState(check) {
  if (check.pending) return { status: check.pending.status, current: true, run: check.pending };
  const run = check.last;
  if (!run) return { status: 'never', current: true, run: null };
  return { status: run.status, current: check.fresh, run };
}

export const failedStatus = (status) => status === 'failed' || status === 'timeout' || status === 'error';

// The compact badge of a workspace. null: nothing worth saying (no checks, or none ever ran).
export function rowSummary(status) {
  const checks = status?.checks || [];
  if (!checks.length) return null;
  const states = checks.map(checkState);
  const total = checks.length;
  const count = (test) => states.filter(test).length;
  const running = count((s) => s.status === 'running' || s.status === 'queued');
  if (running) return { kind: 'running', n: running, total };
  const failing = count((s) => failedStatus(s.status) && s.current === true);
  if (failing) return { kind: 'failing', n: failing, total };
  const passed = count((s) => s.status === 'passed' && s.current === true);
  if (passed === total) return { kind: 'passed', n: passed, total };
  if (states.every((s) => s.status === 'never')) return null;
  return { kind: 'partial', n: passed, total };
}

// Restoring a checkpoint: how many files go back and how many (created since) are deleted.
// `files` is the difference from the checkpoint to now; `chosen` a Set of paths, or null for all.
export function restorePlan(files, chosen = null) {
  let back = 0;
  let removed = 0;
  for (const f of files) {
    if (chosen && !chosen.has(f.path)) continue;
    if (f.status === 'A') removed += 1;
    else if (f.status === 'R') { back += 1; removed += 1; }
    else back += 1;
  }
  return { back, removed };
}

// The paths to send for the chosen files: a renamed file needs both of its names.
export function restorePaths(files, chosen) {
  const out = [];
  for (const f of files) {
    if (!chosen.has(f.path)) continue;
    out.push(f.path);
    if (f.origPath) out.push(f.origPath);
  }
  return out;
}

// Seconds under a minute, minutes and seconds under an hour, else hours and minutes.
export function splitDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return { s };
  if (s < 3600) return { m: Math.floor(s / 60), s: s % 60 };
  return { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) };
}
