'use strict';
// Turns hook events, status line input and screen activity into timeline entries:
// turn, tool, permission, subagent, session, usage (and span, for agents without hooks).
const P = require('path');
const crypto = require('crypto');
const { summaryLine } = require('../shared/redact');

const SUMMARY = 120;
const FILE = 1024; // longer than any path worth a link
const PROMPT = 200;
const ERROR = 160;
const USAGE_EVERY_MS = 30000;
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const QUESTIONS = { AskUserQuestion: 'question', ExitPlanMode: 'plan' };

const newId = () => `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
const text = (value) => (typeof value === 'string' ? value : '');
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// A file below the root is shown relative to it, with "/" on every system.
const inside = (root, file) => {
  const rel = root && P.isAbsolute(file) ? P.relative(root, file) : '';
  return rel && !rel.startsWith('..') && !P.isAbsolute(rel) ? rel.split(P.sep).join('/') : file;
};

// What a tool call is about, without file contents or output: { summary, file }.
function describe(name, input, root) {
  const i = input && typeof input === 'object' ? input : {};
  const file = text(i.file_path) || text(i.notebook_path);
  const path = file ? inside(root, file) : null;
  const pick = () => {
    if (path) return path;
    switch (name) {
      case 'Bash': case 'PowerShell': return text(i.command);
      case 'Glob': case 'Grep': return [text(i.pattern), i.path && `in ${inside(root, text(i.path))}`].filter(Boolean).join(' ');
      case 'WebFetch': return text(i.url).replace(/[?#].*$/, '');
      case 'WebSearch': return text(i.query);
      case 'Task': case 'Agent': return [text(i.subagent_type), text(i.description)].filter(Boolean).join(': ');
      case 'AskUserQuestion': return text(Array.isArray(i.questions) && i.questions[0] && i.questions[0].question);
      case 'Skill': return text(i.skill);
      default: return '';
    }
  };
  // A path is kept to open the file with, so only whole: not one that is very long or reads as a secret.
  const whole = path && FILE_TOOLS.has(name) && summaryLine(path, FILE) === path;
  return { summary: summaryLine(pick(), SUMMARY), file: whole ? path : null };
}

// The same key for a permission request and the tool call it was about.
const callKey = (name, input) => {
  const i = input && typeof input === 'object' ? input : {};
  const subject = QUESTIONS[name] ? '' : text(i.command) || text(i.file_path) || text(i.notebook_path) || text(i.url) || text(i.pattern) || text(i.query);
  return crypto.createHash('sha1').update(`${name}\n${subject}`).digest('base64').slice(0, 12);
};

// ---- finding what is still open, newest first ------------------------------

function findLast(log, match) {
  for (let i = log.items.length - 1; i >= 0; i--) if (match(log.items[i])) return log.items[i];
  return null;
}
// The turn of a session, if it has not ended.
function openTurn(log, s) {
  const turn = findLast(log, (e) => e.s === s && e.type === 'turn');
  return turn && turn.end === null ? turn : null;
}
// Open entries of `type` since the session's latest turn began (all of them without turns).
function openSince(log, s, type, isOpen) {
  const found = [];
  for (let i = log.items.length - 1; i >= 0; i--) {
    const e = log.items[i];
    if (e.s !== s) continue;
    if (e.type === 'turn') break;
    if (e.type === type && isOpen(e)) found.push(e);
  }
  return found;
}
const openTools = (log, s) => openSince(log, s, 'tool', (e) => e.end === null);
const openPermissions = (log, s) => openSince(log, s, 'permission', (e) => e.answer === null);

// ctx: { journal, publish(entry), pathOf(ws) -> workspace folder or null }
function createRecorder({ journal, publish, pathOf, now = Date.now }) {
  const queues = new Map();  // ws -> tail of its queue
  const spans = new Map();   // session without hooks -> { ws, id } of its open busy span
  const removed = new Set(); // workspaces that were deleted: late events are not recorded
  let closed = false;        // nothing is recorded once the server is stopping

  // Entries of a workspace change one event after another, in the order they arrived.
  function inOrder(ws, task) {
    if (closed || removed.has(ws)) return null;
    const next = (queues.get(ws) || Promise.resolve()).then(() => journal.open(ws)).then(task)
      .catch((e) => console.error(`[timeline] ${e.message}`));
    queues.set(ws, next);
    next.then(() => { if (queues.get(ws) === next) queues.delete(ws); });
    return next;
  }

  function save(log, entry) {
    entry.updated = now();
    log.put(entry);
    publish(entry);
  }
  const add = (log, ws, s, type, at, fields) => {
    const entry = Object.assign({ id: fields.id || newId(), ws, s, type, at }, fields);
    save(log, entry);
    return entry;
  };

  function endTool(log, tool, at, ok, extra = {}) {
    Object.assign(tool, { end: at, ok, durationMs: tool.durationMs === null ? at - tool.at : tool.durationMs }, extra);
    save(log, tool);
  }

  // Record the answer to a dialog and take its waiting time off the turn.
  function answer(log, permission, at, outcome) {
    Object.assign(permission, { answer: outcome, answeredAt: at, waitMs: at - permission.at });
    save(log, permission);
    const turn = openTurn(log, permission.s);
    if (!turn) return;
    turn.waitedMs += permission.waitMs;
    const still = openPermissions(log, permission.s)[0];
    turn.waiting = still ? still.kind : null;
    save(log, turn);
  }

  // `all`: subagents stop too; otherwise their tools and dialogs stay open.
  function closeTurn(log, s, at, outcome, { all = true, denied = false, fields = {} } = {}) {
    const own = (e) => all || !e.agentId;
    for (const p of openPermissions(log, s).filter(own)) answer(log, p, at, denied || outcome === 'finished' ? 'denied' : 'interrupted');
    for (const t of openTools(log, s).filter(own)) endTool(log, t, at, false, { cut: true });
    const turn = openTurn(log, s);
    if (!turn) return;
    Object.assign(turn, { end: at, durationMs: at - turn.at, outcome, waiting: null }, fields);
    save(log, turn);
  }

  // A subagent is first heard of when it starts, or by the first thing it does.
  function noteAgent(log, ws, s, event, at) {
    const id = event.agent_id;
    if (!id || findLast(log, (e) => e.type === 'subagent' && e.s === s && e.agentId === id)) return;
    const turn = openTurn(log, s);
    add(log, ws, s, 'subagent', at, {
      agentId: text(id).slice(0, 80), agentType: summaryLine(event.agent_type, 60), turn: turn && turn.id, end: null, durationMs: null
    });
  }

  function startTool(log, ws, s, event, at) {
    const root = pathOf(ws);
    const turn = openTurn(log, s);
    const name = text(event.tool_name).slice(0, 80);
    const call = describe(name, event.tool_input, root);
    return add(log, ws, s, 'tool', at, {
      id: text(event.tool_use_id).slice(0, 80) || newId(), turn: turn && turn.id, name, summary: call.summary, file: call.file,
      key: callKey(name, event.tool_input), agentId: text(event.agent_id).slice(0, 80) || null, agentType: summaryLine(event.agent_type, 60) || null,
      end: null, durationMs: null, ok: null
    });
  }

  function askPermission(log, ws, s, event, at, kind) {
    const name = text(event.tool_name).slice(0, 80);
    const key = callKey(name, event.tool_input);
    // AskUserQuestion reports both PreToolUse and PermissionRequest: one dialog.
    if (openPermissions(log, s).some((p) => p.key === key)) return;
    const turn = openTurn(log, s);
    add(log, ws, s, 'permission', at, {
      turn: turn && turn.id, kind, tool: name, key, summary: describe(name, event.tool_input, pathOf(ws)).summary,
      agentId: event.agent_id || null, answer: null, answeredAt: null, waitMs: null
    });
    if (turn) {
      turn.waiting = kind;
      save(log, turn);
    }
  }

  function finishTool(log, ws, s, event, at, ok) {
    const id = text(event.tool_use_id).slice(0, 80);
    const key = callKey(text(event.tool_name), event.tool_input);
    const tool = (id && findLast(log, (e) => e.type === 'tool' && e.id === id && e.s === s)) || startTool(log, ws, s, event, at);
    const duration = number(event.duration_ms);
    if (duration !== null) tool.durationMs = duration;
    const extra = ok ? {} : { error: summaryLine(text(event.error).split('\n')[0], ERROR) };
    endTool(log, tool, at, ok, extra);
    const asked = openPermissions(log, s).find((p) => p.key === key);
    if (asked) answer(log, asked, at, QUESTIONS[asked.tool] ? 'answered' : 'allowed');
    const turn = openTurn(log, s);
    if (turn && tool.turn === turn.id) {
      turn.tools++;
      if (!ok) turn.failed++;
      save(log, turn);
    }
  }

  function apply(log, ws, s, event, at) {
    switch (event.hook_event_name) {
      case 'SessionStart':
        return add(log, ws, s, 'session', at, { event: 'start', source: text(event.source).slice(0, 20), model: text(event.model).slice(0, 80) });
      case 'SessionEnd':
        closeTurn(log, s, at, 'ended');
        return add(log, ws, s, 'session', at, { event: 'end', reason: text(event.reason).slice(0, 40) });
      case 'UserPromptSubmit': {
        if (event.agent_id) return null;
        closeTurn(log, s, at, 'continued', { all: false });
        const prompt = text(event.prompt);
        const auto = prompt.startsWith('<task-notification>'); // a background task woke Claude
        return add(log, ws, s, 'turn', at, {
          prompt: auto ? '' : summaryLine(prompt, PROMPT), auto, end: null, durationMs: null, outcome: null, waiting: null,
          waitedMs: 0, tools: 0, failed: 0
        });
      }
      case 'PreToolUse':
        noteAgent(log, ws, s, event, at);
        startTool(log, ws, s, event, at);
        return QUESTIONS[event.tool_name] ? askPermission(log, ws, s, event, at, QUESTIONS[event.tool_name]) : null;
      case 'PermissionRequest':
        noteAgent(log, ws, s, event, at);
        return askPermission(log, ws, s, event, at, QUESTIONS[event.tool_name] || 'permission');
      case 'PostToolUse':
        return finishTool(log, ws, s, event, at, true);
      case 'PostToolUseFailure':
        return finishTool(log, ws, s, event, at, false);
      case 'PermissionDenied': { // auto mode's classifier said no
        askPermission(log, ws, s, event, at, 'permission');
        const key = callKey(text(event.tool_name), event.tool_input);
        const asked = openPermissions(log, s).find((p) => p.key === key);
        if (asked) answer(log, asked, at, 'auto-denied');
        const tool = openTools(log, s).find((t) => t.key === key);
        return tool ? endTool(log, tool, at, false, { denied: true }) : null;
      }
      case 'SubagentStart':
        return noteAgent(log, ws, s, event, at);
      case 'SubagentStop': {
        const open = findLast(log, (e) => e.type === 'subagent' && e.s === s && e.agentId === event.agent_id);
        if (!open || open.end !== null) return null; // Claude's internal helpers stop without starting
        Object.assign(open, { end: at, durationMs: at - open.at, agentType: open.agentType || summaryLine(event.agent_type, 60) });
        return save(log, open);
      }
      case 'Notification': {
        if (!/^elicitation/.test(text(event.notification_type)) || openPermissions(log, s).length) return null;
        return askPermission(log, ws, s, { tool_name: 'MCP', tool_input: {} }, at, 'question');
      }
      case 'Stop': {
        if (event.agent_id) return null;
        const tasks = Array.isArray(event.background_tasks) ? event.background_tasks : [];
        const subagents = tasks.filter((t) => t && t.type !== 'shell').length;
        return closeTurn(log, s, at, 'finished', { all: false, fields: { background: tasks.length, pending: subagents } });
      }
      case 'StopFailure':
        return closeTurn(log, s, at, 'error', { fields: { error: summaryLine(event.error, ERROR) } });
      case 'Interrupt':
        return closeTurn(log, s, at, 'interrupted', { denied: event.reason === 'permission_denied' });
      default:
        return null;
    }
  }

  // ---- status line and screens ----------------------------------------------

  function usageSample(data) {
    const context = data.context_window || {};
    const rates = data.rate_limits || {};
    const model = data.model && (data.model.display_name || data.model.id);
    return {
      contextPct: number(context.used_percentage),
      costUsd: number(data.cost && data.cost.total_cost_usd),
      inputTokens: number(context.total_input_tokens),
      outputTokens: number(context.total_output_tokens),
      model: summaryLine(model, 80) || null,
      fiveHourPct: number(rates.five_hour && rates.five_hour.used_percentage),
      sevenDayPct: number(rates.seven_day && rates.seven_day.used_percentage),
      claudeSession: text(data.session_id).slice(0, 80) || null
    };
  }

  // Samples that say something new, at most one per half minute (the latest is kept current).
  function recordUsage(log, ws, s, data, at) {
    const sample = usageSample(data);
    const last = findLast(log, (e) => e.type === 'usage' && e.s === s);
    if (last && Object.keys(sample).every((k) => last[k] === sample[k])) return null;
    if (last && last.claudeSession === sample.claudeSession && at - last.at < USAGE_EVERY_MS) {
      return save(log, Object.assign(last, sample));
    }
    return add(log, ws, s, 'usage', at, sample);
  }

  function endSpan(name, at, outcome) {
    const span = spans.get(name);
    spans.delete(name);
    inOrder(span.ws, (log) => {
      const entry = log.get(span.id);
      if (!entry || entry.end !== null) return;
      Object.assign(entry, { end: at, durationMs: at - entry.at, outcome });
      save(log, entry);
    });
  }

  return {
    hook({ session, workspaceId }, event) {
      if (!workspaceId || !event) return;
      const at = now();
      inOrder(workspaceId, (log) => apply(log, workspaceId, session, event, at));
    },
    statusline({ session, workspaceId }, data) {
      if (!workspaceId || !data) return;
      const at = now();
      inOrder(workspaceId, (log) => recordUsage(log, workspaceId, session, data, at));
    },
    // Agents without hooks: the activity detector says when they are busy.
    sessions(list) {
      const at = now();
      const live = new Set();
      for (const x of list) {
        live.add(x.name);
        if (!x.workspaceId || !x.agent || x.agent === 'shell') continue;
        const busy = x.source === 'activity' && x.state === 'busy';
        if (busy && !spans.has(x.name)) {
          const id = newId();
          spans.set(x.name, { ws: x.workspaceId, id });
          inOrder(x.workspaceId, (log) => add(log, x.workspaceId, x.name, 'span', at, {
            id, agent: x.agent, end: null, durationMs: null, outcome: null
          }));
        } else if (!busy && spans.has(x.name)) {
          endSpan(x.name, at, x.state === 'done' || x.state === 'error' ? x.state : 'quiet');
        }
      }
      for (const name of [...spans.keys()]) if (!live.has(name)) endSpan(name, at, 'ended');
    },
    // Wait until everything received so far is recorded.
    settled: () => Promise.all([...queues.values()]),
    close() { closed = true; },
    forget(ws) {
      removed.add(ws);
      for (const [name, span] of spans) if (span.ws === ws) spans.delete(name);
    }
  };
}

module.exports = { createRecorder, describe };
