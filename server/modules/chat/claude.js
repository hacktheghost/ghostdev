'use strict';
// Claude Code: the session transcript, one JSON object per line under
// <config dir>/projects/<project>/<session id>.jsonl. Its path arrives with every hook event.
//
// The format is internal to Claude Code and changes between versions. What is read here was
// checked against transcripts written by 2.1.358; a line of a kind not listed below becomes an
// `unknown` step instead of being guessed at.
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { REF } = require('./log');
const { clip, line, brief, scrub, str, num, obj } = require('./text');

const TEXT = 2000;     // characters of a message kept in the list
const THINKING = 1000;
const OUTPUT = 600;
const TITLE = 160;

// Lines that are bookkeeping of Claude Code itself: nothing a reader of the chat would miss.
const BOOKKEEPING = new Set([
  'mode', 'session-owner', 'atis-latch', 'isolation-latch', 'api-request', 'api-request-route', 'api-request-shape', 'api-request-blob',
  'file-history-snapshot', 'file-history-delta', 'last-prompt', 'tools-used', 'queue-operation'
]);
// The first key of those lines is their type, which saves parsing the largest of them.
const RE_HEAD = /^\{"type":"([a-z-]+)"/;
const FILE_TOOLS = { Write: 'write', Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit' };
const QUESTION_TOOLS = { AskUserQuestion: 'question', ExitPlanMode: 'plan' };
// What a user line that starts with one of these tags is, other than something typed.
const TAGGED = {
  'command-name': 'command', 'command-message': 'command', 'local-command-stdout': 'command-output',
  'bash-input': 'shell', 'bash-stdout': 'shell-output', 'bash-stderr': 'shell-output',
  'task-notification': 'notification', 'local-command-caveat': 'meta', 'system-reminder': 'meta'
};
const RE_TAG = /^\s*<([a-z-]+)>/;
const RE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const RE_KIND = /^[a-z][a-z0-9_-]{0,39}$/;

const time = (value) => { const t = Date.parse(str(value)); return Number.isFinite(t) ? t : null; };
const kindOf = (value, fallback) => (RE_KIND.test(str(value)) ? value : fallback);
const subject = (i) => str(i.command) || str(i.file_path) || str(i.notebook_path) || str(i.url) || str(i.pattern) || str(i.query);
// The same for a tool call in the transcript and for the hook events about it.
const callKey = (name, input) => crypto.createHash('sha1')
  .update(`${name}\n${QUESTION_TOOLS[name] ? '' : subject(obj(input))}`).digest('base64').slice(0, 12);

// The path of a file below the root, relative to it and with "/" on every system, else null.
const inside = (root, file) => {
  const rel = root && P.isAbsolute(file) ? P.relative(root, file) : '';
  return rel && !rel.startsWith('..') && !P.isAbsolute(rel) ? rel.split(P.sep).join('/') : null;
};

function titleOf(name, input, cwd) {
  const i = obj(input);
  const file = str(i.file_path) || str(i.notebook_path);
  if (file) return line(inside(cwd, file) || file, TITLE);
  switch (name) {
    case 'Bash': case 'PowerShell': return line(str(i.description) || str(i.command), TITLE);
    case 'Glob': case 'Grep': return line([str(i.pattern), str(i.path) && `in ${inside(cwd, str(i.path)) || str(i.path)}`].filter(Boolean).join(' '), TITLE);
    case 'WebFetch': return line(str(i.url).replace(/[?#].*$/, ''), TITLE);
    case 'Task': case 'Agent': return line([str(i.subagent_type), str(i.description)].filter(Boolean).join(': '), TITLE);
    case 'Skill': return line(str(i.skill), TITLE);
    default: return line(subject(i) || str(i.description), TITLE);
  }
}

const questionsOf = (input) => (Array.isArray(obj(input).questions) ? input.questions : []).slice(0, 8).map((q) => ({
  question: clip(obj(q).question, 600).text,
  header: line(obj(q).header, 60),
  multiSelect: obj(q).multiSelect === true,
  options: (Array.isArray(obj(q).options) ? q.options : []).slice(0, 12)
    .map((o) => ({ label: line(obj(o).label, 120), description: line(obj(o).description, 300) }))
}));

// The text of a tool result block, and what else it holds.
function resultText(content) {
  if (typeof content === 'string') return { text: content, images: 0 };
  let images = 0;
  const texts = [];
  for (const part of Array.isArray(content) ? content : []) {
    if (obj(part).type === 'text') texts.push(str(part.text));
    else if (obj(part).type === 'image') images++;
    else if (obj(part).type === 'tool_reference') texts.push(`[tool: ${str(part.tool_name)}]`);
  }
  return { text: texts.join('\n'), images };
}

// Lines added and removed by an Edit or Write, from the result Claude Code keeps next to it.
function changeOf(result) {
  const r = obj(result);
  if (!str(r.filePath) || !Array.isArray(r.structuredPatch)) return null;
  let added = 0;
  let removed = 0;
  for (const hunk of r.structuredPatch) {
    for (const l of Array.isArray(obj(hunk).lines) ? hunk.lines : []) {
      if (str(l).startsWith('+')) added++;
      else if (str(l).startsWith('-')) removed++;
    }
  }
  const created = r.type === 'create';
  if (created && typeof r.content === 'string') added = r.content ? r.content.split('\n').length : 0;
  return { created, added, removed };
}

function createParser() {
  const responses = new Map(); // message id -> tokens counted for it

  function unknown(log, ref, reason, extra) {
    log.add(Object.assign({ id: `L${ref.offset}`, type: 'unknown', at: null, reason, bytes: ref.length }, extra), { line: ref });
    return 'unknown';
  }

  const base = (o, id, type) => {
    const step = { id, type, at: time(o.timestamp) };
    if (o.isSidechain === true) step.sidechain = true;
    return step;
  };
  const stepId = (o, index, count, ref) => {
    const uuid = RE_ID.test(str(o.uuid)) ? o.uuid : `L${ref.offset}`;
    return count > 1 ? `${uuid}.${index}` : uuid;
  };

  function countUsage(log, message) {
    const u = obj(message.usage);
    const id = str(message.id);
    if (!id || message.model === '<synthetic>' || num(u.output_tokens) === null) return null;
    const now = [num(u.input_tokens) || 0, num(u.output_tokens) || 0, num(u.cache_read_input_tokens) || 0, num(u.cache_creation_input_tokens) || 0];
    const before = responses.get(id);
    responses.set(id, now);
    const t = log.usage;
    const old = before || [0, 0, 0, 0];
    t.inputTokens += now[0] - old[0];
    t.outputTokens += now[1] - old[1];
    t.cacheReadTokens += now[2] - old[2];
    t.cacheWriteTokens += now[3] - old[3];
    if (before) return null;
    t.responses++;
    return { inputTokens: now[0], outputTokens: now[1], cacheReadTokens: now[2], cacheWriteTokens: now[3] };
  }

  function assistant(o, ref, log) {
    const message = obj(o.message);
    const blocks = Array.isArray(message.content) ? message.content : [];
    const model = message.model && message.model !== '<synthetic>' ? line(message.model, 80) : null;
    if (model && o.isSidechain !== true) log.meta.model = model;
    let usage = countUsage(log, message);
    blocks.forEach((b, index) => {
      const id = stepId(o, index, blocks.length, ref);
      const src = { line: ref, block: index };
      let step;
      if (obj(b).type === 'text') {
        if (o.isApiErrorMessage === true) {
          step = Object.assign(base(o, id, 'system'), { kind: 'api-error', level: 'error', text: clip(b.text, TEXT).text });
          if (num(o.apiErrorStatus) !== null) step.status = o.apiErrorStatus;
        } else {
          const c = clip(b.text, TEXT);
          step = Object.assign(base(o, id, 'assistant'), { text: c.text, chars: c.chars, truncated: c.truncated });
        }
      } else if (obj(b).type === 'thinking' || obj(b).type === 'redacted_thinking') {
        const c = clip(b.thinking, THINKING);
        // Without text when the model's reasoning is not kept in the clear.
        step = Object.assign(base(o, id, 'thinking'), { text: c.text, chars: c.chars, truncated: c.truncated, durationMs: num(o.thinkingDurationMs) });
      } else if (obj(b).type === 'tool_use') {
        const name = line(b.name, 100);
        const input = obj(b.input);
        const callId = RE_ID.test(str(b.id)) ? b.id : id;
        src.key = callKey(name, input);
        if (QUESTION_TOOLS[name]) {
          step = Object.assign(base(o, callId, 'question'), { kind: QUESTION_TOOLS[name], tool: name, status: 'pending', answers: null });
          if (step.kind === 'question') step.questions = questionsOf(input);
          else Object.assign(step, { plan: clip(input.plan, TEXT).text });
        } else {
          step = Object.assign(base(o, callId, 'tool'), {
            tool: name, title: titleOf(name, input, str(o.cwd)), input: brief(input), status: 'running',
            startedAt: time(o.timestamp), endedAt: null, durationMs: null, output: null
          });
          const file = str(input.file_path) || str(input.notebook_path);
          if (FILE_TOOLS[name] && file) step.file = { path: line(file, 400), rel: inside(str(o.cwd), file), op: FILE_TOOLS[name], added: null, removed: null };
        }
      } else {
        return unknown(log, ref, 'unknown-block', { id, at: time(o.timestamp), lineType: 'assistant', blockType: line(obj(b).type, 40) });
      }
      if (model) step.model = model;
      if (usage) { step.usage = usage; usage = null; }
      return log.add(step, src);
    });
    return 'assistant';
  }

  function toolResult(o, b, index, ref, log) {
    const callId = str(b.tool_use_id);
    const at = time(o.timestamp);
    const result = resultText(b.content);
    const extra = obj(o.toolUseResult);
    let step = log.get(callId);
    if (!step || (step.type !== 'tool' && step.type !== 'question')) {
      // The call is older than what is kept, or was never written.
      step = log.add(Object.assign(base(o, RE_ID.test(callId) ? callId : stepId(o, index, 2, ref), 'tool'), {
        tool: null, title: '', input: {}, status: 'running', startedAt: null, endedAt: null, durationMs: null, output: null
      }), {});
    }
    step[REF].result = { line: ref, block: index };
    const decision = obj(o.permissionDecision);
    const denied = decision.decision === 'reject' || typeof o.toolDenialKind === 'string';
    if (decision.decision) step.permission = { decision: kindOf(decision.decision, 'unknown'), source: kindOf(decision.source, null) };
    else if (typeof o.toolDenialKind === 'string') step.permission = { decision: 'reject', source: o.toolDenialByPerson === true ? 'user' : null };

    if (step.type === 'question') {
      const answers = obj(extra.answers);
      const given = Object.keys(answers).slice(0, 8).map((q) => ({ question: clip(q, 600).text, answer: clip(String(answers[q]), 600).text }));
      step.status = denied || b.is_error === true ? 'dismissed' : 'answered';
      step.answers = given.length ? given : null;
      step.answeredAt = at;
      return log.touch(step);
    }
    step.status = denied ? 'denied' : b.is_error === true ? 'error' : 'ok';
    step.endedAt = at;
    step.durationMs = at !== null && step.startedAt !== null ? Math.max(0, at - step.startedAt) : null;
    const c = clip(result.text, OUTPUT);
    step.output = { text: c.text, chars: c.chars, truncated: c.truncated };
    if (result.images) step.output.images = result.images;
    if (extra.interrupted === true) step.interrupted = true;
    const change = changeOf(extra);
    if (change && step.file) Object.assign(step.file, { op: change.created ? 'create' : step.file.op, added: change.added, removed: change.removed });
    if (str(extra.agentId) && (num(extra.totalTokens) !== null || str(extra.status))) {
      step.agent = {
        id: line(extra.agentId, 80), status: kindOf(extra.status, null), tokens: num(extra.totalTokens),
        toolUses: num(extra.totalToolUseCount), durationMs: num(extra.totalDurationMs)
      };
    }
    return log.touch(step);
  }

  function userText(o, id, text, images, ref, block, log) {
    const origin = kindOf(obj(o.origin).kind, null);
    const tag = RE_TAG.exec(text);
    let kind = 'prompt';
    if (o.isCompactSummary === true) kind = 'compact-summary';
    else if (tag && TAGGED[tag[1]]) kind = TAGGED[tag[1]];
    else if (o.isMeta === true) kind = 'meta';
    else if (origin && origin !== 'human') kind = origin === 'task-notification' ? 'notification' : 'message';
    // A turn starts with what the user, another agent or a finished task says.
    if (o.isSidechain !== true && ['prompt', 'command', 'shell', 'notification', 'message'].includes(kind)) log.turn++;
    const c = clip(text, TEXT);
    const step = Object.assign(base(o, id, 'user'), { kind, origin, text: c.text, chars: c.chars, truncated: c.truncated });
    if (images) step.images = images;
    return log.add(step, { line: ref, block });
  }

  function user(o, ref, log) {
    const content = obj(o.message).content;
    if (typeof content === 'string') {
      userText(o, stepId(o, 0, 1, ref), content, 0, ref, null, log);
      return 'user';
    }
    if (!Array.isArray(content)) return unknown(log, ref, 'unknown-content', { lineType: 'user' });
    const texts = [];
    let images = 0;
    let results = 0;
    content.forEach((b, index) => {
      const type = obj(b).type;
      if (type === 'text') texts.push(str(b.text));
      else if (type === 'image') images++;
      else if (type === 'tool_result') { results++; toolResult(o, b, index, ref, log); }
      else unknown(log, ref, 'unknown-block', { id: stepId(o, index, 2, ref), at: time(o.timestamp), lineType: 'user', blockType: line(type, 40) });
    });
    if (texts.length || images) userText(o, stepId(o, 0, results ? 2 : 1, ref), texts.join('\n'), images, ref, 'text', log);
    return results ? 'tool-result' : 'user';
  }

  function system(o, ref, log) {
    const kind = kindOf(o.subtype, 'other');
    if (kind === 'stop_hook_summary' && o.preventedContinuation !== true && !(Array.isArray(o.hookErrors) && o.hookErrors.length)) return 'bookkeeping';
    const step = Object.assign(base(o, stepId(o, 0, 1, ref), 'system'), { kind, level: kindOf(o.level, null), text: clip(o.content, TEXT).text });
    if (kind === 'turn_duration') step.durationMs = num(o.durationMs);
    if (kind === 'stop_hook_summary') step.text = clip(o.stopReason, TEXT).text;
    if (kind === 'compact_boundary') {
      const m = obj(o.compactMetadata);
      Object.assign(step, { trigger: kindOf(m.trigger, null), preTokens: num(m.preTokens), postTokens: num(m.postTokens) });
    }
    log.add(step, { line: ref, block: null });
    return 'system';
  }

  // Context Claude Code adds for the model. Only a message queued while it worked is shown.
  function attachment(o, ref, log) {
    const a = obj(o.attachment);
    if (a.type !== 'queued_command' || typeof a.prompt !== 'string') return 'attachment';
    const origin = kindOf(obj(a.origin).kind, null);
    if (o.isSidechain !== true) log.turn++;
    const c = clip(a.prompt, TEXT);
    log.add(Object.assign(base(o, stepId(o, 0, 1, ref), 'user'), {
      kind: origin === 'task-notification' ? 'notification' : 'queued', origin, text: c.text, chars: c.chars, truncated: c.truncated
    }), { line: ref, block: 'queued' });
    return 'user';
  }

  function parse(o, ref, log) {
    switch (o.type) {
      case 'user': return user(o, ref, log);
      case 'assistant': return assistant(o, ref, log);
      case 'system': return system(o, ref, log);
      case 'attachment': return attachment(o, ref, log);
      case 'call-started': {
        // When the tool really started, after any wait for permission.
        const step = log.get(str(o.toolUseId));
        const at = time(o.timestamp);
        if (step && step.type === 'tool' && step.status === 'running' && at !== null && at !== step.startedAt) {
          step.startedAt = at;
          log.touch(step);
        }
        return 'bookkeeping';
      }
      case 'declined-call': {
        const step = log.get(str(obj(o.call).id));
        if (step && step.type === 'tool' && step.status === 'running') { step.status = 'denied'; log.touch(step); }
        return 'bookkeeping';
      }
      case 'cost-state':
        if (num(o.totalCostUSD) !== null) log.meta.costUsd = o.totalCostUSD;
        return 'bookkeeping';
      case 'ai-title':
        log.meta.title = line(o.aiTitle, 200) || log.meta.title;
        return 'bookkeeping';
      case 'permission-mode':
        log.meta.permissionMode = kindOf(o.permissionMode, log.meta.permissionMode);
        return 'bookkeeping';
      default:
        if (BOOKKEEPING.has(o.type)) return 'bookkeeping';
        return unknown(log, ref, 'unknown-type', { at: time(o.timestamp), lineType: line(typeof o.type === 'string' ? o.type : typeof o.type, 40) });
    }
  }

  // One line of the file. Returns the class it was counted in; never throws.
  function lineOf(buffer, ref, log) {
    if (buffer === null) return unknown(log, ref, 'oversized');
    const head = RE_HEAD.exec(buffer.toString('latin1', 0, 48));
    if (head && BOOKKEEPING.has(head[1])) return 'bookkeeping';
    let o;
    try { o = JSON.parse(buffer.toString('utf8')); } catch (e) { return buffer.toString('latin1', 0, 64).trim() ? unknown(log, ref, 'invalid-json') : 'blank'; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return unknown(log, ref, 'not-an-object');
    try { return parse(o, ref, log); } catch (e) { return unknown(log, ref, 'unreadable', { lineType: line(typeof o.type === 'string' ? o.type : '', 40) }); }
  }

  return { line: lineOf };
}

// ---- the whole of one step, read again from its lines ----------------------

const parseLine = (buffer) => { try { return obj(JSON.parse(buffer.toString('utf8'))); } catch (e) { return null; } };

function patchText(result) {
  const hunks = Array.isArray(obj(result).structuredPatch) ? result.structuredPatch : [];
  return hunks.map((h) => {
    const x = obj(h);
    return [`@@ -${num(x.oldStart) || 0},${num(x.oldLines) || 0} +${num(x.newStart) || 0},${num(x.newLines) || 0} @@`]
      .concat((Array.isArray(x.lines) ? x.lines : []).map(str)).join('\n');
  }).join('\n');
}

// read(ref) -> Buffer | null. Returns the fields to add to the step for the detail route.
async function detail(step, read, max) {
  const src = step[REF] || {};
  const out = {};
  const full = (value) => { const c = clip(value, max); return { text: c.text, chars: c.chars, truncated: c.truncated }; };
  const first = src.line ? await read(src.line) : null;
  if (step.type === 'unknown') {
    out.raw = first ? full(first.toString('utf8')) : null;
    return out;
  }
  const o = first ? parseLine(first) : null;
  if (o && typeof src.block === 'number') {
    const b = obj((Array.isArray(obj(o.message).content) ? o.message.content : [])[src.block]);
    if (b.type === 'tool_use') {
      const state = { truncated: false, budget: 2000 };
      out.input = scrub(obj(b.input), max, state);
      out.inputTruncated = state.truncated;
    } else out.text = full(b.type === 'thinking' ? b.thinking : b.text);
  } else if (o && src.block === 'text') {
    out.text = full((Array.isArray(obj(o.message).content) ? o.message.content : []).filter((b) => obj(b).type === 'text').map((b) => str(b.text)).join('\n'));
  } else if (o && src.block === 'queued') {
    out.text = full(obj(o.attachment).prompt);
  } else if (o) {
    out.text = full(typeof obj(o.message).content === 'string' ? o.message.content : str(o.content) || str(o.stopReason));
  }
  if (src.result) {
    const second = await read(src.result.line);
    const r = second ? parseLine(second) : null;
    if (r) {
      const b = obj((Array.isArray(obj(r.message).content) ? r.message.content : [])[src.result.block]);
      const result = resultText(b.content);
      out.output = full(result.text);
      if (result.images) out.output.images = result.images;
      const extra = obj(r.toolUseResult);
      if (str(extra.stderr)) out.stderr = full(extra.stderr);
      const diff = patchText(extra);
      if (diff) out.diff = full(diff);
    }
  }
  return out;
}

module.exports = {
  id: 'claude',
  source: 'Session transcript (JSONL), located by the transcript_path of hook events',
  // Where transcripts live; nothing outside it is read.
  root: (env) => P.join(env.CLAUDE_CONFIG_DIR ? P.resolve(env.CLAUDE_CONFIG_DIR) : P.join(env.HOME || os.homedir(), '.claude'), 'projects'),
  // The transcript a hook event of the main agent names: { path, id } or null.
  fromHook(event) {
    if (!event || event.agent_id || typeof event.transcript_path !== 'string' || !event.transcript_path.endsWith('.jsonl')) return null;
    return { path: event.transcript_path, id: line(event.session_id, 100) };
  },
  createParser, detail, callKey
};
