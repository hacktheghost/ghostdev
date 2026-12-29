// The pure rules of the chat view: merging pages of steps, turns and runs, what a row says.
// No DOM and no network: runs under node (test/model.test.js).

export const PAGE = 100;
export const MAX_STEPS = 1500;
export const RUN_FOLDS_AT = 3;
export const RUN_WINDOW = 50;

/** Steps merged by id (a tool step comes back when its result arrives), sorted by seq. */
export function mergeSteps(have, incoming) {
  const byId = new Map(have.map((s) => [s.id, s]));
  for (const step of incoming || []) {
    const old = byId.get(step.id);
    if (!old || (step.rev ?? 0) >= (old.rev ?? 0)) byId.set(step.id, step);
  }
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** At most `max` steps: the oldest go when following the end, the newest when reading back. */
export function trimSteps(steps, max = MAX_STEPS, keep = 'newest') {
  if (steps.length <= max) return { steps, dropped: 0 };
  return { steps: keep === 'newest' ? steps.slice(steps.length - max) : steps.slice(0, max), dropped: steps.length - max };
}

export const lowestSeq = (steps) => (steps.length ? steps[0].seq : null);

const isRunStep = (s) => s.type === 'tool' || s.type === 'thinking';
const isFooter = (s) => s.type === 'system' && s.kind === 'turn_duration';

/** One entry per turn, in order: its steps, whether it ended, and the figures of its footer. */
export function groupTurns(steps) {
  const turns = [];
  let current = null;
  for (const step of steps) {
    if (!current || current.turn !== step.turn) {
      current = { turn: step.turn, key: 't' + step.turn, steps: [], ended: false, durationMs: null, tokens: 0, files: 0, partial: false };
      turns.push(current);
    }
    current.steps.push(step);
    if (isFooter(step)) { current.ended = true; current.durationMs = step.durationMs ?? null; }
    if (step.usage?.outputTokens) current.tokens += step.usage.outputTokens;
  }
  for (const turn of turns) {
    turn.files = new Set(turn.steps.filter((s) => s.type === 'tool' && s.file).map((s) => s.file.path)).size;
    const first = turn.steps[0];
    // A page can start in the middle of a turn: its figures are then a lower bound.
    turn.partial = first.type !== 'user';
    if (turn.durationMs === null) {
      const times = turn.steps.map((s) => s.endedAt || s.at).filter(Boolean);
      if (times.length > 1) turn.durationMs = Math.max(...times) - Math.min(...times);
    }
  }
  return turns;
}

/** What a run of tool and thinking steps adds up to. */
export function runSummary(steps) {
  const tools = steps.filter((s) => s.type === 'tool');
  return {
    n: steps.length,
    files: new Set(tools.filter((s) => s.file).map((s) => s.file.path)).size,
    failed: tools.filter((s) => s.status === 'error' || s.status === 'denied').length,
    running: tools.some((s) => s.status === 'running'),
    durationMs: steps.reduce((sum, s) => sum + (s.durationMs || 0), 0),
  };
}

/**
 * A turn as the blocks drawn for it. Consecutive tool and thinking steps form a run; a run of
 * RUN_FOLDS_AT or more folds into its summary once the turn is no longer live. `showMeta`
 * keeps the context notes.
 */
export function turnBlocks(turn, { live = false, showMeta = false } = {}) {
  const blocks = [];
  let run = null;
  for (const step of turn.steps) {
    if (isFooter(step)) continue;
    if (step.type === 'user' && step.kind === 'meta' && !showMeta) continue;
    if (isRunStep(step)) {
      if (!run) { run = { kind: 'run', key: 'run:' + step.id, steps: [] }; blocks.push(run); }
      run.steps.push(step);
      continue;
    }
    run = null;
    blocks.push({ kind: step.type, key: step.id, step });
  }
  for (const block of blocks) {
    if (block.kind !== 'run') continue;
    block.summary = runSummary(block.steps);
    block.foldable = block.steps.length >= RUN_FOLDS_AT;
    block.folded = block.foldable && !live;
  }
  return blocks;
}

/** The steps of an open run that are drawn: the last `shown`, and how many stay above. */
export function runWindow(steps, shown = RUN_WINDOW) {
  const hidden = Math.max(0, steps.length - shown);
  return { hidden, steps: hidden ? steps.slice(hidden) : steps };
}

/** The word after a tool's title: i18n key or null. */
export function resultKey(step) {
  if (step.interrupted) return 'chat_interrupted';
  if (step.status === 'error') return 'chat_stFailed';
  if (step.status === 'denied') return 'chat_stDenied';
  return null;
}

/** How a call was let through, as an i18n key, or null. */
export function permissionKey(step) {
  const p = step.permission;
  if (!p || p.decision !== 'accept') return null;
  if (p.source === 'config') return 'chat_allowedRule';
  if (p.source === 'user_permanent') return 'chat_allowedAlways';
  return 'chat_allowedYou';
}

/** The mark of a row: running, ok, error, denied or waiting (a call a request is about). */
export const markOf = (step, pendingIds = new Set()) => (pendingIds.has(step.id) ? 'waiting' : step.status || 'ok');
export const MARK_KEYS = { running: 'chat_stRunning', ok: 'chat_stDone', error: 'chat_stFailed', denied: 'chat_stDenied', waiting: 'chat_stWaiting' };

/** The file of an edit as shown: inside the workspace its relative path, else its last two segments. */
export function fileLabel(file) {
  if (!file) return '';
  return file.rel || String(file.path || '').split('/').filter(Boolean).slice(-2).join('/');
}

// Commands that can delete work: answered by pointer or by focusing a button, never by a digit.
const DESTRUCTIVE = [
  /\brm\s+(-[a-z]*r[a-z]*|--recursive)\b/i, /\bgit\s+push\b.*(\s--force\b|\s-f\b|--force-with-lease)/i, /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i, /\bgit\s+branch\s+-D\b/, /\bdrop\s+table\b/i, /\bmkfs\b/i, /\bdd\b.*\bof=/i,
];
export const isDestructive = (...texts) => texts.some((text) => DESTRUCTIVE.some((re) => re.test(String(text || ''))));

/** "0.2 s", "6.8 s", "1m 42s", "1h 3m". */
export function seconds(ms) {
  if (typeof ms !== 'number' || !(ms >= 0)) return '';
  if (ms < 60000) return (ms < 10000 ? (ms / 1000).toFixed(1) : String(Math.round(ms / 1000))) + ' s';
  const s = Math.round(ms / 1000);
  if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
}

/** 3400 -> "3.4k". */
export function tokens(n) {
  if (typeof n !== 'number') return '';
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '') + 'k';
  return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
}

/** The agent's text of a turn as markdown, without tool rows. */
export const turnMarkdown = (turn) => turn.steps.filter((s) => s.type === 'assistant' && s.text).map((s) => s.text.trim()).join('\n\n');

/** The whole loaded conversation as markdown. `you` and `agent` are the speakers' names. */
export function conversationMarkdown(turns, { you, agent }) {
  const out = [];
  for (const turn of turns) {
    for (const s of turn.steps) {
      if (s.type === 'user' && (s.kind === 'prompt' || s.kind === 'queued') && s.text) out.push(`**${you}:**\n\n${s.text.trim()}`);
      else if (s.type === 'assistant' && s.text) out.push(`**${agent}:**\n\n${s.text.trim()}`);
    }
  }
  return out.join('\n\n---\n\n');
}

/** The prompts the user typed, oldest first, without repeats in a row: the composer's history. */
export function promptHistory(steps) {
  const out = [];
  for (const s of steps) {
    if (s.type === 'user' && (s.kind === 'prompt' || s.kind === 'queued') && s.text && !s.truncated && out[out.length - 1] !== s.text) out.push(s.text);
  }
  return out;
}

/**
 * Whether the transcript looks written by a version that is not understood: more than 5 % of
 * its lines unknown, or ten unknown steps in a row.
 */
export function unreadable(lines, steps) {
  const total = Object.values(lines || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  if (total > 0 && (lines.unknown || 0) / total > 0.05) return true;
  let streak = 0;
  for (const s of steps) {
    streak = s.type === 'unknown' ? streak + 1 : 0;
    if (streak >= 10) return true;
  }
  return false;
}

/**
 * What a failed first load means: 'waiting' (the agent has not said anything yet), 'none'
 * (a session ghostdev did not start), 'gone' (the record was deleted) or 'error'.
 */
export function loadFailure(err, { startedAt = 0, now = Date.now(), tries = 0 } = {}) {
  const code = err?.code || err?.data?.code;
  if (code === 'chat.transcriptMissing') return 'gone';
  if (code === 'chat.noTranscript') return startedAt && now - startedAt < 30000 && tries < 15 ? 'waiting' : 'none';
  return 'error';
}

/** The composer's state from the session's: idle, working, waiting, stopped or unknown. */
export function composerState(status, pending = 0) {
  if (pending > 0 || status === 'perms') return 'waiting';
  if (status === 'busy') return 'working';
  if (status === 'input' || status === 'done' || status === 'error') return 'idle';
  if (status === 'shell') return 'stopped';
  return 'unknown';
}

const commandName = (cmd) => String(cmd || '').trim().split(/[\\/]/).pop().toLowerCase();

/** Whether an agent has a chat view: Claude Code (or hook-reporting), and Antigravity (`agy`). */
export const hasChat = (agent) => !!agent && (
  agent.id === 'claude' || agent.detect === 'claude-hooks' ||
  agent.id === 'antigravity' || /^agy(?:\.exe|\.cmd|\.bat)?$/.test(commandName(agent.command))
);
