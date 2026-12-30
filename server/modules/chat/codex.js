'use strict';
// Codex CLI: the rollout file of a thread, one JSON object per line ({ timestamp, type, payload })
// under $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl.
// Written from the source of Codex (github.com/openai/codex, read 2026-12-29: codex-rs/rollout,
// codex-rs/protocol), not from a run: no Codex was installed here. OpenAI does not promise the
// format, so what is not known becomes an `unknown` step and nothing is guessed.
//
// The file names its folder and thread in the first line (`session_meta`). Requests for approval
// are never written to it: those are read from the screen (`screen` in lib/agents.js).
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { relBelow } = require('../../lib/paths');
const { REF } = require('./log');
const { clip, line, brief, scrub, str, num, obj } = require('./text');

const TEXT = 2000;
const THINKING = 1000;
const OUTPUT = 600;
const TITLE = 160;
const HEAD_MAX = 1 << 20;   // the first line carries the instructions of the session
const DAYS = 60;            // day folders looked into, newest first
const FILES = 600;
const OPEN = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const NAME_RE = /^rollout-[0-9T-]+-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:_[0-9a-f-]+)?\.jsonl$/i;
// Context Codex adds in the user's name: nobody said it.
const INJECTED = /^\s*(?:<(?:user_instructions|environment_context|environments_instructions|apps_instructions|catalog_apps_instructions|skills_instructions|skill|plugins_instructions|tools|collaboration_mode|multi_agent_mode|context_window|context_window_guidance|turn_aborted|permissions instructions|subagent_notification)\b|# AGENTS\.md instructions\b)/;
const SHELL = new Set(['exec_command', 'shell', 'shell_command', 'local_shell', 'container.exec']);
const LIMITED = /^(?:usage_limit_exceeded|session_budget_exceeded|api_key_spend_limit_exceeded|project_spend_limit_exceeded|organization_spend_limit_exceeded|gateway_spend_limit_exceeded)$/;

const home = (env = {}) => (env.CODEX_HOME ? P.resolve(env.CODEX_HOME) : P.join(env.HOME || os.homedir(), '.codex'));
const root = (env) => P.join(home(env), 'sessions');
const time = (value) => { const t = Date.parse(str(value)); return Number.isFinite(t) ? t : null; };
const cleanCr = (text) => str(text).replace(/\r\n/g, '\n');
const parseJson = (text) => { try { return obj(JSON.parse(text)); } catch (e) { return {}; } };

// ---- which file belongs to a folder ------------------------------------------

const heads = new Map(); // path -> { cwd, id, main } of its first line, which never changes

async function headOf(path) {
  const known = heads.get(path);
  if (known) return known;
  let handle;
  try { handle = await fsp.open(path, OPEN); } catch (e) { return null; }
  try {
    const buffer = Buffer.allocUnsafe(65536);
    let text = '';
    for (let pos = 0; pos < HEAD_MAX;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, pos);
      if (!bytesRead) return null; // still being written
      const chunk = buffer.toString('latin1', 0, bytesRead);
      const nl = chunk.indexOf('\n');
      text += nl < 0 ? chunk : chunk.slice(0, nl);
      if (nl >= 0) break;
      pos += bytesRead;
    }
    const o = parseJson(Buffer.from(text, 'latin1').toString('utf8'));
    if (o.type !== 'session_meta') return null;
    const meta = obj(o.payload);
    // Subagents and Codex's own helpers write rollouts too: { subagent: ... }, { internal: ... }.
    const main = typeof meta.source !== 'object' && !str(meta.parent_thread_id);
    const head = { cwd: str(meta.cwd), id: str(meta.id), main };
    if (heads.size > 2000) heads.clear();
    heads.set(path, head);
    return head;
  } catch (e) { return null; }
  finally { await handle.close(); }
}

const names = async (dir, re) => (await fsp.readdir(dir).catch(() => [])).filter((n) => re.test(n)).sort().reverse();

async function* rollouts(base) {
  let days = 0, files = 0;
  for (const year of await names(base, /^\d{4}$/)) {
    for (const month of await names(P.join(base, year), /^\d{2}$/)) {
      for (const day of await names(P.join(base, year, month), /^\d{2}$/)) {
        if (++days > DAYS) return;
        for (const name of await names(P.join(base, year, month, day), NAME_RE)) {
          if (++files > FILES) return;
          yield P.join(base, year, month, day, name);
        }
      }
    }
  }
}

// The rollout written to last among those of `cwd`: { path, id } or null. `since` leaves out
// files not touched after that time; `held` (a Set of paths) those of other sessions.
async function locate({ env, cwd, since = 0, held = null } = {}) {
  if (!cwd || typeof cwd !== 'string') return null;
  const wanted = new Set([P.resolve(cwd), await fsp.realpath(cwd).catch(() => P.resolve(cwd))]);
  let best = null;
  for await (const path of rollouts(root(env))) {
    if (held && held.has(path)) continue;
    const stat = await fsp.lstat(path).catch(() => null);
    if (!stat || !stat.isFile() || stat.mtimeMs < since || (best && stat.mtimeMs <= best.at)) continue;
    const head = await headOf(path);
    if (head && head.main && head.cwd && wanted.has(P.resolve(head.cwd))) best = { path, id: head.id, at: stat.mtimeMs };
  }
  return best ? { path: best.path, id: best.id } : null;
}

// ---- reading calls and results -------------------------------------------------

function commandOf(name, input) {
  const value = input.cmd !== undefined ? input.cmd : input.command;
  if (Array.isArray(value)) {
    const words = value.filter((v) => typeof v === 'string');
    // ["bash", "-lc", "the command"] is the command.
    return words.length === 3 && /^-l?c$/.test(words[1]) ? words[2] : words.join(' ');
  }
  return str(value);
}

const PATCH_FILE = /^\*\*\* (Add|Update|Delete) File: (.+)$/gm;
function patchOf(text) {
  const files = [...String(text).matchAll(PATCH_FILE)].map((m) => ({ op: m[1] === 'Add' ? 'create' : m[1] === 'Delete' ? 'delete' : 'edit', path: m[2].trim() }));
  if (!files.length) return null;
  let added = 0, removed = 0;
  for (const l of String(text).split('\n')) { if (l[0] === '+') added++; else if (l[0] === '-') removed++; }
  return { files, added, removed };
}

// Codex names files relative to its folder. That is resolved first as well: on Windows, one without
// a drive would not contain its own files.
function relInside(cwd, file, path = P) {
  if (!cwd || !file) return null;
  const root = path.resolve(cwd);
  return relBelow(root, path.resolve(root, file), path);
}

// Output is text, a list of content items, or (older versions) JSON { output, metadata }.
function resultOf(output) {
  let text = Array.isArray(output) ? output.map((c) => str(obj(c).text)).filter(Boolean).join('\n') : str(output);
  const images = Array.isArray(output) ? output.filter((c) => obj(c).type === 'input_image').length : 0;
  let exit = null, ms = null;
  if (/^\s*\{\s*"output"/.test(text)) {
    const o = parseJson(text);
    if (typeof o.output === 'string') {
      exit = num(obj(o.metadata).exit_code);
      const s = num(obj(o.metadata).duration_seconds);
      ms = s === null ? null : Math.round(s * 1000);
      text = o.output;
    }
  } else {
    const code = /^(?:Process exited with code|Exit code:) (-?\d+)$/m.exec(text);
    const wall = /^Wall time: ([\d.]+) seconds?$/m.exec(text);
    if (code) exit = Number(code[1]);
    if (wall) ms = Math.round(Number(wall[1]) * 1000);
    const body = /^Output:\n([\s\S]*)$/m.exec(text);
    if ((code || wall) && body) text = body[1];
  }
  return { text: cleanCr(text), exit, ms, images, running: exit === null && /^Process running with session ID/m.test(str(output)) };
}
const refused = (text) => /^(?:exec_command failed[^\n]*)?[^\n]*\brejected by user\b/i.test(text);

const questionsOf = (input) => (Array.isArray(input.questions) ? input.questions : []).slice(0, 8).map((raw) => {
  const q = obj(raw);
  return {
    question: clip(q.question, 600).text, header: line(q.header, 60), multiSelect: false,
    options: (Array.isArray(q.options) ? q.options : []).slice(0, 12).map((o) => ({ label: line(obj(o).label, 120), description: line(obj(o).description, 300) }))
  };
});

const callKey = (tool, input) => crypto.createHash('sha1')
  .update(`${tool}\n${commandOf(tool, obj(input)) || JSON.stringify(input || '').slice(0, 4000)}`).digest('base64').slice(0, 12);

// { name, input, patch } of any kind of call.
function callOf(p) {
  if (p.type === 'local_shell_call') return { name: 'local_shell', input: { command: obj(p.action).command } };
  if (p.type === 'custom_tool_call') return { name: line(p.name, 100), input: { input: str(p.input) }, patch: patchOf(str(p.input)) };
  const input = parseJson(str(p.arguments));
  const name = line([str(p.namespace), str(p.name)].filter(Boolean).join('.'), 100);
  return { name, input, patch: name === 'apply_patch' ? patchOf(str(input.input)) : null };
}

const messageText = (p) => cleanCr((Array.isArray(p.content) ? p.content : []).map((c) => str(obj(c).text)).filter(Boolean).join('\n'));

function createParser({ cwd = '' } = {}) {
  let total = null;
  const unknown = (log, ref, reason, extra) => {
    log.add(Object.assign({ id: `L${ref.offset}`, type: 'unknown', at: null, reason, bytes: ref.length }, extra), { line: ref });
    return 'unknown';
  };
  const cut = (text, max) => { const c = clip(text, max); return { text: c.text, chars: c.chars, truncated: c.truncated }; };
  const withModel = (log, step) => { if (log.meta.model) step.model = log.meta.model; return step; };

  function message(p, at, ref, log) {
    const text = messageText(p);
    const id = `L${ref.offset}`;
    if (p.role === 'assistant') {
      if (!text) return 'meta';
      log.add(withModel(log, Object.assign({ id, type: 'assistant', at }, cut(text, TEXT))), { line: ref, part: 'message' });
      return 'assistant';
    }
    if (p.role !== 'user') return 'meta'; // developer instructions
    if (INJECTED.test(text)) return 'meta';
    const images = (Array.isArray(p.content) ? p.content : []).filter((c) => obj(c).type === 'input_image').length;
    if (!text && !images) return 'meta';
    log.turn++;
    if (!log.meta.title) log.meta.title = line(text, 120);
    const step = Object.assign({ id, type: 'user', at, kind: 'prompt', origin: 'human' }, cut(text, TEXT));
    if (images) step.images = images;
    log.add(step, { line: ref, part: 'message' });
    return 'user';
  }

  function call(p, at, ref, log) {
    const { name, input, patch } = callOf(p);
    const id = /^[A-Za-z0-9_-]{1,80}$/.test(str(p.call_id)) ? p.call_id : `L${ref.offset}`;
    const src = { line: ref, part: 'call', key: callKey(name, input) };
    if (name === 'request_user_input') {
      log.add(withModel(log, { id, type: 'question', at, kind: 'question', tool: name, status: 'pending', answers: null, questions: questionsOf(input) }), src);
      return 'assistant';
    }
    const command = SHELL.has(name) ? commandOf(name, input) : '';
    const step = {
      id, type: 'tool', at, tool: name, title: line(command || (patch ? patch.files.map((f) => f.path).join(', ') : Object.values(brief(input))[0]), TITLE),
      input: command ? { command: line(command, 200) } : patch ? { files: patch.files.length } : brief(input),
      status: 'running', startedAt: at, endedAt: null, durationMs: null, output: null
    };
    if (patch) {
      const [f] = patch.files;
      step.file = { path: line(f.path, 400), rel: relInside(cwd, f.path), op: f.op, added: patch.added, removed: patch.removed };
    }
    log.add(withModel(log, step), src);
    return 'assistant';
  }

  function output(p, at, ref, log) {
    const step = log.get(str(p.call_id));
    if (!step) return 'tool-result'; // the call was dropped, or belongs to a compacted past
    step[REF].result = { line: ref };
    const r = resultOf(p.output);
    if (step.type === 'question') {
      const answers = Object.values(obj(parseJson(r.text).answers)).map((a) => (Array.isArray(obj(a).answers) ? a.answers.join(', ') : ''));
      const given = answers.map((answer, i) => ({ question: step.questions[i] ? step.questions[i].question : '', answer: clip(answer, 600).text })).filter((a) => a.answer);
      Object.assign(step, { status: given.length ? 'answered' : 'dismissed', answers: given.length ? given : null, answeredAt: at });
    } else {
      step.endedAt = at;
      step.durationMs = r.ms !== null ? r.ms : step.startedAt !== null && at !== null ? Math.max(0, at - step.startedAt) : null;
      step.status = refused(r.text) ? 'denied' : r.exit !== null && r.exit !== 0 ? 'error' : 'ok';
      step.output = cut(r.text, OUTPUT);
      if (r.images) step.output.images = r.images;
    }
    log.touch(step);
    return 'tool-result';
  }

  function tokens(p, log) {
    const t = obj(obj(p.info).total_token_usage);
    if (num(t.total_tokens) === null || t.total_tokens === total) return;
    total = t.total_tokens;
    const cached = num(t.cached_input_tokens) || 0;
    log.usage.inputTokens = Math.max(0, (num(t.input_tokens) || 0) - cached);
    log.usage.cacheReadTokens = cached;
    log.usage.cacheWriteTokens = num(t.cache_write_input_tokens) || 0;
    log.usage.outputTokens = num(t.output_tokens) || 0;
    log.usage.responses++;
    // On the last thing the model did, as the other adapters show it.
    const last = obj(obj(p.info).last_token_usage);
    for (let i = log.steps.length - 1; i >= 0 && log.steps[i].turn === log.turn; i--) {
      const step = log.steps[i];
      if (step.type === 'user' || step.usage) break;
      if (step.type !== 'assistant' && step.type !== 'tool' && step.type !== 'thinking') continue;
      const c = num(last.cached_input_tokens) || 0;
      step.usage = { inputTokens: Math.max(0, (num(last.input_tokens) || 0) - c), outputTokens: num(last.output_tokens) || 0, cacheReadTokens: c };
      log.touch(step);
      break;
    }
  }

  // A turn that ended leaves nothing running, whatever its calls did not say.
  function settle(log, status, at) {
    for (let i = log.steps.length - 1; i >= 0 && log.steps[i].turn === log.turn; i--) {
      const step = log.steps[i];
      if (step.status === 'running') { step.status = status; step.endedAt = at; log.touch(step); }
      else if (step.type === 'question' && step.status === 'pending') { step.status = 'dismissed'; log.touch(step); }
    }
  }
  const system = (log, ref, at, kind, level, text) => {
    log.add({ id: `L${ref.offset}`, type: 'system', at, kind, level, text: clip(text, TEXT).text }, { line: ref, part: 'event' });
    return 'system';
  };

  function event(p, at, ref, log) {
    switch (p.type) {
      case 'token_count': tokens(p, log); return 'meta';
      case 'task_complete': case 'turn_complete': {
        settle(log, 'ok', at);
        const message = str(obj(p.error).message);
        return message ? system(log, ref, at, 'error', 'error', message) : 'meta';
      }
      case 'turn_aborted':
        settle(log, 'denied', at);
        return system(log, ref, at, 'interrupted', 'info', str(obj(p.error).message) || 'Interrupted');
      case 'context_compacted': return system(log, ref, at, 'informational', 'info', 'Conversation compacted');
      default: return 'meta'; // the same things said again for Codex's own interface
    }
  }

  function parse(o, ref, log) {
    const p = obj(o.payload);
    const at = time(o.timestamp);
    if (o.type === 'turn_context') {
      if (str(p.model)) log.meta.model = line(p.model, 80);
      if (typeof p.approval_policy === 'string') log.meta.permissionMode = line(p.approval_policy, 40);
      return 'meta';
    }
    if (o.type === 'event_msg') return event(p, at, ref, log);
    if (o.type === 'response_item') {
      switch (p.type) {
        case 'message': return message(p, at, ref, log);
        case 'reasoning': {
          const text = cleanCr((Array.isArray(p.summary) ? p.summary : []).map((s) => str(obj(s).text)).filter(Boolean).join('\n\n'));
          if (!text) return 'meta'; // encrypted
          log.add(withModel(log, Object.assign({ id: `L${ref.offset}`, type: 'thinking', at }, cut(text, THINKING))), { line: ref, part: 'reasoning' });
          return 'assistant';
        }
        case 'function_call': case 'custom_tool_call': case 'local_shell_call': return call(p, at, ref, log);
        case 'function_call_output': case 'custom_tool_call_output': return output(p, at, ref, log);
        case 'web_search_call': {
          const query = str(obj(p.action).query) || str(obj(p.action).url);
          log.add(withModel(log, { id: `L${ref.offset}`, type: 'tool', at, tool: 'web_search', title: line(query, TITLE), input: query ? { query: line(query, 200) } : {},
            status: 'ok', startedAt: at, endedAt: at, durationMs: null, output: null }), { line: ref, part: 'search' });
          return 'assistant';
        }
        default: return 'meta';
      }
    }
    return typeof o.type === 'string' && 'payload' in o ? 'meta' : unknown(log, ref, 'unknown-type', { lineType: line(String(o.type), 40) });
  }

  return {
    line(buffer, ref, log) {
      if (buffer === null) return unknown(log, ref, 'oversized');
      let o;
      try { o = JSON.parse(buffer.toString('utf8')); }
      catch (e) { return buffer.toString('latin1', 0, 64).trim() ? unknown(log, ref, 'invalid-json') : 'blank'; }
      if (!o || typeof o !== 'object' || Array.isArray(o)) return unknown(log, ref, 'not-an-object');
      try { return parse(o, ref, log); } catch (e) { return unknown(log, ref, 'unreadable', { lineType: line(str(o.type), 40) }); }
    }
  };
}

async function detail(step, read, max) {
  const src = step[REF] || {};
  const full = (value) => { const c = clip(value, max); return { text: c.text, chars: c.chars, truncated: c.truncated }; };
  const first = src.line ? await read(src.line) : null;
  if (step.type === 'unknown') return { raw: first ? full(first.toString('utf8')) : null };
  const p = first ? obj(parseJson(first.toString('utf8')).payload) : {};
  const out = {};
  if (src.part === 'message') out.text = full(messageText(p));
  else if (src.part === 'reasoning') out.text = full((Array.isArray(p.summary) ? p.summary : []).map((s) => str(obj(s).text)).join('\n\n'));
  else if (src.part === 'event') out.text = full(step.text);
  else if (src.part === 'call') {
    const { input, patch } = callOf(p);
    const state = { truncated: false, budget: 2000 };
    out.input = scrub(input, max, state);
    out.inputTruncated = state.truncated;
    if (patch) out.diff = full(str(input.input));
  }
  if (src.result) {
    const second = await read(src.result.line);
    if (second) {
      const r = resultOf(obj(parseJson(second.toString('utf8')).payload).output);
      out.output = full(r.text);
      if (r.images) out.output.images = r.images;
    }
  }
  return out;
}

// ---- the state of the session, from the same lines (lib/agent-logs.js) -----------

function createState() {
  const s = { state: null, detail: '', at: null, asked: false, turnAt: null, limit: false, model: null, contextPct: null, limits: null };
  const window = (w) => (num(obj(w).used_percent) === null ? null : { pct: w.used_percent, resetsAt: num(w.resets_at), minutes: num(w.window_minutes) });
  const to = (state, detail, at, extra) => Object.assign(s, { state, detail: line(detail, 200), at, asked: false }, extra);
  return {
    get: () => s,
    line(buffer) {
      if (!buffer) return;
      const o = parseJson(buffer.toString('utf8'));
      const p = obj(o.payload);
      const at = time(o.timestamp);
      if (o.type === 'turn_context') { if (str(p.model)) s.model = line(p.model, 80); return; }
      if (o.type === 'response_item') {
        if (s.state !== 'busy' && s.state !== 'perms') return;
        if (/_call$/.test(str(p.type)) && p.type !== 'web_search_call') {
          const { name, input, patch } = callOf(p);
          if (name === 'request_user_input') to('perms', questionsOf(input).map((q) => q.question)[0] || 'Question', at, { asked: true });
          else to('busy', [name, commandOf(name, input) || (patch && patch.files[0].path) || ''].filter(Boolean).join(': '), at);
        } else if (/_call_output$/.test(str(p.type))) to('busy', '', at);
        return;
      }
      if (o.type !== 'event_msg') return;
      switch (p.type) {
        case 'task_started': case 'turn_started': to('busy', '', at, { turnAt: at, limit: false }); break;
        case 'task_complete': case 'turn_complete': {
          const error = obj(p.error);
          const kind = typeof error.codex_error_info === 'string' ? error.codex_error_info : '';
          if (str(error.message)) to('error', error.message, at, { limit: LIMITED.test(kind) });
          else to('input', str(p.last_agent_message).split('\n').find((l) => l.trim()) || '', at);
          break;
        }
        case 'turn_aborted': to('input', '', at, { quiet: true, limit: p.reason === 'budget_limited' }); break;
        case 'token_count': {
          const info = obj(p.info);
          const size = num(info.model_context_window);
          const used = num(obj(info.last_token_usage).total_tokens);
          if (size && used !== null) s.contextPct = Math.min(100, Math.round(used / size * 100));
          const rates = obj(p.rate_limits);
          const primary = window(rates.primary), secondary = window(rates.secondary);
          if (primary || secondary) s.limits = { id: str(rates.limit_id) || null, plan: str(rates.plan_type) || null, primary, secondary, at };
          break;
        }
        default:
      }
      if (p.type !== 'turn_aborted') s.quiet = false;
    }
  };
}

module.exports = {
  relInside,
  id: 'codex',
  source: 'Rollout file (JSONL) under $CODEX_HOME/sessions, located by the folder its first line names',
  home, root, fromHook: () => null, locate, createParser, createState, detail, callKey
};
