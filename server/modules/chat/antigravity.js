'use strict';
// Antigravity CLI (`agy`): the session transcript, one JSON object per line under
// <app data dir>/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl.
// Antigravity has no per-session hook flag, so a session's conversation id is found from the
// workspace folder in <app data dir>/cache/last_conversations.json (with history.jsonl and
// cache/conversation_metadata.json as fallbacks). Checked against Antigravity CLI 1.6.5.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const { inside, resolveIn } = require('../../lib/paths');
const { REF } = require('./log');
const { clip, line, brief, scrub, str, num, obj } = require('./text');

const TEXT = 2000;
const THINKING = 1000;
const OUTPUT = 600;
const TITLE = 160;
const META_MAX = 4 << 20;
const OPEN = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const RE_USER_REQ = /^<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>(?:\r?\n<[A-Z_]+>[\s\S]*)?$/;
const RE_SYS_TAG = /^<SYSTEM_MESSAGE>\r?\n?([\s\S]*?)\r?\n?<\/SYSTEM_MESSAGE>/m;
const RE_SYS_MSG = /^\[Message\]\s+timestamp=(\S+)\s+sender=(\S+)\s+priority=\S+\s+content=([\s\S]*)$/;
const RE_TASK_SENDER = /\/task-(\d+)$/;
const RE_TASK_RESULT = /finished with result:\r?\n([\s\S]*)$/;
const RE_EXIT_LINE = /^Command exited with code (-?\d+)\./m;
const RE_EDIT_DELTA = /\(\+(\d+)\/-(\d+) lines?\)/;
const RE_PBTXT_TITLE = /\btitle:\s*"((?:[^"\\]|\\.)*)"/;

const FILE_TOOLS = {
  write_file: 'write', write_to_file: 'write',
  edit_file: 'edit', replace_file_content: 'edit', multi_replace_file_content: 'edit',
  sed_file: 'edit', notebook_edit: 'edit'
};
const QUESTION_TOOLS = { ask_question: 'question' };

const appDir = (env = {}) => (env.ANTIGRAVITY_APP_DATA_DIR
  ? P.resolve(env.ANTIGRAVITY_APP_DATA_DIR)
  : P.join(env.HOME || os.homedir(), '.gemini', 'antigravity-cli'));

const root = (env) => P.join(appDir(env), 'brain');

const time = (value) => { const t = Date.parse(str(value)); return Number.isFinite(t) ? t : null; };
const cleanCr = (text) => str(text).replace(/\r\n/g, '\n');
const fileArg = (i) => str(i.Path) || str(i.TargetFile) || str(i.file_path) || str(i.notebook_path);
const subject = (i) => str(i.CommandLine) || str(i.command) || fileArg(i) || str(i.url)
  || str(i.Query) || str(i.query) || str(i.Pattern) || str(i.pattern) || str(i.Prompt);

const callKey = (name, input) => crypto.createHash('sha1')
  .update(`${name}\n${QUESTION_TOOLS[name] ? '' : subject(obj(input))}`).digest('base64').slice(0, 12);

const relInside = (cwd, file) => {
  if (!cwd || !file || !P.isAbsolute(file) || !inside(cwd, file)) return null;
  const rel = P.relative(cwd, file).replace(/\\/g, '/');
  return rel && !rel.startsWith('..') ? rel : null;
};

// Reads a regular file inside `base` after resolving directory links and refusing a final symlink.
async function readConfined(base, rel, maxBytes = META_MAX) {
  let realBase, target;
  try {
    realBase = await fsp.realpath(base);
    target = await resolveIn(realBase, rel);
  } catch (e) { return null; }
  let handle;
  try { handle = await fsp.open(target, OPEN); } catch (e) { return null; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(stat.size);
    let pos = 0;
    while (pos < stat.size) {
      const { bytesRead } = await handle.read(buf, pos, stat.size - pos, pos);
      if (!bytesRead) break;
      pos += bytesRead;
    }
    return buf.subarray(0, pos).toString('utf8');
  } catch (e) { return null; }
  finally { await handle.close(); }
}

async function existingConfined(base, rel) {
  try {
    const realBase = await fsp.realpath(base);
    const target = await resolveIn(realBase, rel);
    const st = await fsp.lstat(target);
    return st.isFile() ? target : null;
  } catch (e) { return null; }
}

function normFolder(folder) {
  const s = P.resolve(folder);
  return s.length > 1 ? s.replace(/[\\/]+$/, '') : s;
}

async function folderCandidates(cwd) {
  const set = new Set([normFolder(cwd)]);
  const real = await fsp.realpath(cwd).catch(() => null);
  if (real) set.add(normFolder(real));
  return set;
}

function uriMatches(uri, candidates) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return false;
  try { return candidates.has(normFolder(fileURLToPath(uri))); } catch (e) { return false; }
}

async function findConversationId(base, candidates) {
  const lastRaw = await readConfined(base, 'cache/last_conversations.json');
  if (lastRaw) {
    try {
      const map = obj(JSON.parse(lastRaw));
      for (const key of Object.keys(map)) {
        const id = str(map[key]);
        if (UUID_RE.test(id) && candidates.has(normFolder(key))) return id.toLowerCase();
      }
    } catch (e) { /* try fallbacks */ }
  }
  const histRaw = await readConfined(base, 'history.jsonl');
  if (histRaw) {
    const lines = histRaw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      try {
        const entry = obj(JSON.parse(lines[i]));
        const id = str(entry.conversationId);
        if (UUID_RE.test(id) && str(entry.workspace) && candidates.has(normFolder(entry.workspace))) return id.toLowerCase();
      } catch (e) { /* next line */ }
    }
  }
  const metaRaw = await readConfined(base, 'cache/conversation_metadata.json');
  if (metaRaw) {
    try {
      const convs = obj(obj(JSON.parse(metaRaw)).conversations);
      let bestId = null;
      let bestAt = -Infinity;
      for (const key of Object.keys(convs)) {
        if (!UUID_RE.test(key)) continue;
        const entry = obj(convs[key]);
        if (entry.is_internal === true) continue;
        const summary = obj(entry.summary);
        const uris = Array.isArray(summary.WorkspaceURIs) ? summary.WorkspaceURIs : [];
        if (!uris.some((u) => uriMatches(u, candidates))) continue;
        const updated = time(entry.last_modified_time) ?? time(summary.UpdatedAt) ?? 0;
        if (updated >= bestAt) { bestAt = updated; bestId = key.toLowerCase(); }
      }
      if (bestId) return bestId;
    } catch (e) { /* none */ }
  }
  return null;
}

// Finds the transcript file for the conversation mapped to `cwd`: { path, id } or null.
async function locate({ env, cwd } = {}) {
  if (!cwd || typeof cwd !== 'string') return null;
  const base = appDir(env);
  const candidates = await folderCandidates(cwd);
  const id = await findConversationId(base, candidates);
  if (!id) return null;
  const brainDir = root(env);
  const fullRel = `${id}/.system_generated/logs/transcript_full.jsonl`;
  const shortRel = `${id}/.system_generated/logs/transcript.jsonl`;
  const found = (await existingConfined(brainDir, fullRel)) || (await existingConfined(brainDir, shortRel));
  return found ? { path: found, id } : null;
}

function unescapePbString(raw) {
  return raw.replace(/\\(["\\nrt])/g, (_, ch) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch));
}

async function meta({ env, id } = {}) {
  const cid = str(id).toLowerCase();
  if (!UUID_RE.test(cid)) return { title: null };
  const base = appDir(env);
  const pb = await readConfined(base, `annotations/${cid}.pbtxt`, 65536);
  if (pb) {
    const m = RE_PBTXT_TITLE.exec(pb);
    const t = m ? line(unescapePbString(m[1]), 200) : '';
    if (t) return { title: t };
  }
  const metaRaw = await readConfined(base, 'cache/conversation_metadata.json');
  if (metaRaw) {
    try {
      const convs = obj(obj(JSON.parse(metaRaw)).conversations);
      const entry = convs[cid] || convs[str(id)];
      const t = line(obj(obj(entry).summary).Title, 200);
      if (t) return { title: t };
    } catch (e) { /* ignore */ }
  }
  return { title: null };
}

function titleOf(name, input, cwd) {
  const i = obj(input);
  const file = fileArg(i);
  if (file) return line(relInside(cwd, file) || file, TITLE);
  switch (name) {
    case 'run_command': return line(str(i.toolSummary) || str(i.CommandLine), TITLE);
    case 'search_web': return line(str(i.query), TITLE);
    case 'grep_search': case 'find_by_name':
      return line([str(i.Query) || str(i.Pattern), str(i.SearchPath) && `in ${relInside(cwd, str(i.SearchPath)) || str(i.SearchPath)}`].filter(Boolean).join(' '), TITLE);
    case 'invoke_subagent': return line([str(i.TypeName), str(i.Role)].filter(Boolean).join(': '), TITLE);
    case 'manage_task': case 'manage_subagents': case 'swarm':
      return line([str(i.Action) || str(i.action), str(i.TaskId) || str(i.name)].filter(Boolean).join(' '), TITLE);
    case 'update_steps': {
      const steps = Array.isArray(i.steps) ? i.steps : [];
      const active = steps.find((s) => obj(s).status === 'in_progress') || steps[0];
      return line(str(obj(active).title) || (steps.length ? `${steps.length} steps` : ''), TITLE);
    }
    case 'send_message': return line(str(i.Recipient), TITLE);
    case 'schedule': return line(str(i.CronExpression) || (num(i.DurationSeconds) !== null ? `${i.DurationSeconds}s` : '') || str(i.Prompt), TITLE);
    case 'generate_image': return line(str(i.ImageName) || str(i.Prompt), TITLE);
    default: return line(subject(i) || str(i.toolSummary) || str(i.description), TITLE);
  }
}

const questionsOf = (input) => (Array.isArray(obj(input).questions) ? input.questions : []).slice(0, 8).map((q) => {
  const item = obj(q);
  return {
    question: clip(item.question, 600).text,
    header: line(item.header, 60),
    multiSelect: item.is_multi_select === true || item.multiSelect === true,
    options: (Array.isArray(item.options) ? item.options : []).slice(0, 12).map((o) => (typeof o === 'string'
      ? { label: line(o, 120), description: '' }
      : { label: line(obj(o).label, 120), description: line(obj(o).description, 300) }))
  };
});

function parseQuestionAnswers(body, questions) {
  const qs = Array.isArray(questions) ? questions : [];
  const given = [];
  const re = /^A(\d+):[ \t]*(.*)$/gm;
  let sawTag = false;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    sawTag = true;
    const ans = m[2].trim();
    if (!ans) continue;
    const idx = Number(m[1]) - 1;
    const qText = (qs[idx] && qs[idx].question) || `Question ${m[1]}`;
    given.push({ question: clip(qText, 600).text, answer: clip(ans, 600).text });
  }
  if (!sawTag && body.trim() && qs.length === 1) {
    given.push({ question: clip(qs[0].question, 600).text, answer: clip(body.trim(), 600).text });
  }
  return given;
}

function unwrapUserInput(raw) {
  const s = str(raw);
  const m = RE_USER_REQ.exec(s);
  return m ? m[1] : s;
}

// Strips the "Created At: ...\nCompleted At: ...\n" header Antigravity prepends to GENERIC steps.
function parseGenericContent(raw) {
  let body = cleanCr(raw);
  let startedAt = null;
  let endedAt = null;
  for (;;) {
    const nl = body.indexOf('\n');
    const head = nl === -1 ? body : body.slice(0, nl);
    if (head.startsWith('Created At: ')) startedAt = time(head.slice(12).trim());
    else if (head.startsWith('Completed At: ')) endedAt = time(head.slice(14).trim());
    else break;
    body = nl === -1 ? '' : body.slice(nl + 1);
  }
  return { startedAt, endedAt, text: body };
}

const lineCount = (text) => {
  const s = cleanCr(text).replace(/\n$/, '');
  return s ? s.split('\n').length : 0;
};

function editFallbackDelta(args) {
  const a = obj(args);
  const edits = Array.isArray(a.Edits) ? a.Edits : (typeof a.Target === 'string' || typeof a.Replacement === 'string' ? [a] : []);
  if (!edits.length) return null;
  let added = 0;
  let removed = 0;
  for (const e of edits) {
    removed += lineCount(obj(e).Target);
    added += lineCount(obj(e).Replacement);
  }
  return { added, removed };
}

function synthesizeDiff(tool, args, op) {
  const a = obj(args);
  if (FILE_TOOLS[tool] === 'write') {
    if ((op !== 'create' && a.Append !== true) || typeof a.Content !== 'string') return '';
    const lines = cleanCr(a.Content).replace(/\n$/, '').split('\n');
    if (lines.length === 1 && lines[0] === '') return '';
    return [`@@ -0,0 +1,${lines.length} @@`].concat(lines.map((l) => `+${l}`)).join('\n');
  }
  if (FILE_TOOLS[tool] === 'edit') {
    const edits = Array.isArray(a.Edits) ? a.Edits
      : (typeof a.Target === 'string' || typeof a.Replacement === 'string' ? [{ Target: a.Target, Replacement: a.Replacement }] : []);
    return edits.map((e) => {
      const oldText = cleanCr(obj(e).Target).replace(/\n$/, '');
      const newText = cleanCr(obj(e).Replacement).replace(/\n$/, '');
      const oldLines = oldText ? oldText.split('\n') : [];
      const newLines = newText ? newText.split('\n') : [];
      return [`@@ -1,${oldLines.length} +1,${newLines.length} @@`]
        .concat(oldLines.map((l) => `-${l}`), newLines.map((l) => `+${l}`)).join('\n');
    }).filter(Boolean).join('\n');
  }
  return '';
}

function countImages(media) {
  let n = 0;
  for (const item of Array.isArray(media) ? media : []) {
    if (str(obj(item).mime_type).startsWith('image/')) n++;
  }
  return n;
}

function createParser({ cwd = '' } = {}) {
  const responses = new Map(); // response_id -> [input, output, cacheRead]
  const pendingCalls = [];     // FIFO of tool/question step ids awaiting GENERIC lines

  function unknown(log, ref, reason, extra) {
    log.add(Object.assign({ id: `L${ref.offset}`, type: 'unknown', at: null, reason, bytes: ref.length }, extra), { line: ref });
    return 'unknown';
  }

  const baseIdOf = (o, ref) => (Number.isInteger(o.step_index) && o.step_index >= 0 ? `s${o.step_index}` : `L${ref.offset}`);

  function countUsage(log, o) {
    if (num(o.input_tokens) === null && num(o.output_tokens) === null && num(o.cache_read_tokens) === null) return null;
    const now = [num(o.input_tokens) || 0, num(o.output_tokens) || 0, num(o.cache_read_tokens) || 0];
    const id = str(o.response_id);
    const before = id ? responses.get(id) : null;
    if (id) responses.set(id, now);
    const old = before || [0, 0, 0];
    log.usage.inputTokens += now[0] - old[0];
    log.usage.outputTokens += now[1] - old[1];
    log.usage.cacheReadTokens += now[2] - old[2];
    if (before) return null;
    log.usage.responses++;
    return { inputTokens: now[0], outputTokens: now[1], cacheReadTokens: now[2] };
  }

  function userInput(o, ref, log) {
    const text = cleanCr(unwrapUserInput(o.content));
    const origin = o.source === 'USER_EXPLICIT' ? 'human' : null;
    log.turn++;
    const c = clip(text, TEXT);
    log.add({
      id: baseIdOf(o, ref), type: 'user', at: time(o.created_at),
      kind: 'prompt', origin, text: c.text, chars: c.chars, truncated: c.truncated
    }, { line: ref, part: 'user' });
    return 'user';
  }

  function planner(o, ref, log) {
    // A new PLANNER_RESPONSE begins after earlier tool calls finished; clear any stale queue.
    pendingCalls.length = 0;
    const at = time(o.created_at);
    const baseId = baseIdOf(o, ref);
    const model = str(o.model) ? line(o.model, 80) : null;
    if (model) log.meta.model = model;
    let usage = countUsage(log, o);

    const hasThinking = typeof o.thinking === 'string' && o.thinking.trim().length > 0;
    const hasContent = typeof o.content === 'string' && o.content.length > 0;
    const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
    const totalParts = (hasThinking ? 1 : 0) + (hasContent ? 1 : 0) + calls.length;

    const finishStep = (step, src) => {
      if (model) step.model = model;
      if (usage) { step.usage = usage; usage = null; }
      return log.add(step, src);
    };

    if (hasThinking) {
      const c = clip(cleanCr(o.thinking).trimEnd(), THINKING);
      finishStep({
        id: totalParts > 1 ? `${baseId}.think` : baseId,
        type: 'thinking', at, text: c.text, chars: c.chars, truncated: c.truncated
      }, { line: ref, part: 'thinking' });
    }
    if (hasContent) {
      const c = clip(cleanCr(o.content), TEXT);
      finishStep({
        id: totalParts > 1 ? `${baseId}.text` : baseId,
        type: 'assistant', at, text: c.text, chars: c.chars, truncated: c.truncated
      }, { line: ref, part: 'content' });
    }
    calls.forEach((rawCall, index) => {
      const tc = obj(rawCall);
      const name = line(tc.name, 100);
      const input = obj(tc.args);
      const callId = Number.isInteger(o.step_index) && o.step_index >= 0
        ? `t${o.step_index + 1 + index}`
        : `${baseId}.tool${index}`;
      pendingCalls.push(callId);
      const src = { line: ref, part: 'tool', index, key: callKey(name, input) };
      if (QUESTION_TOOLS[name]) {
        finishStep({
          id: callId, type: 'question', at, kind: QUESTION_TOOLS[name], tool: name,
          status: 'pending', answers: null, questions: questionsOf(input)
        }, src);
        return;
      }
      const step = {
        id: callId, type: 'tool', at, tool: name, title: titleOf(name, input, cwd),
        input: brief(input), status: 'running', startedAt: at, endedAt: null, durationMs: null, output: null
      };
      const file = fileArg(input);
      if (FILE_TOOLS[name] && file) {
        step.file = { path: line(file, 400), rel: relInside(cwd, file), op: FILE_TOOLS[name], added: null, removed: null };
        src.fileStats = FILE_TOOLS[name] === 'write'
          ? { contentLines: typeof input.Content === 'string' ? lineCount(input.Content) : null, append: input.Append === true }
          : { editDelta: editFallbackDelta(input) };
      }
      finishStep(step, src);
    });
    return 'assistant';
  }

  function generic(o, ref, log) {
    const expectedId = pendingCalls.length ? pendingCalls.shift()
      : (Number.isInteger(o.step_index) && o.step_index >= 0 ? `t${o.step_index}` : null);
    let step = expectedId ? log.get(expectedId) : null;
    const parsed = parseGenericContent(o.content);
    const createdAt = time(o.created_at);
    if (!step || (step.type !== 'tool' && step.type !== 'question')) {
      const id = expectedId && RE_ID.test(expectedId) ? expectedId : baseIdOf(o, ref);
      step = log.add({
        id, type: 'tool', at: createdAt, tool: null, title: '', input: {},
        status: 'running', startedAt: null, endedAt: null, durationMs: null, output: null
      }, {});
    }
    step[REF].result = { line: ref, kind: 'generic' };

    const startedAt = parsed.startedAt !== null ? parsed.startedAt : (step.startedAt !== null ? step.startedAt : createdAt);
    const running = o.status === 'RUNNING';
    const canceled = o.status === 'CANCELED';
    const failed = o.status === 'ERROR' || Boolean(str(o.error)) || (num(o.exit_code) !== null && o.exit_code !== 0);
    const endedAt = running ? null : (parsed.endedAt !== null ? parsed.endedAt : createdAt);

    if (step.type === 'question') {
      if (running) return 'tool-result';
      const given = canceled || failed ? [] : parseQuestionAnswers(parsed.text, step.questions);
      step.status = given.length ? 'answered' : 'dismissed';
      step.answers = given.length ? given : null;
      step.answeredAt = endedAt;
      log.touch(step);
      return 'tool-result';
    }

    step.startedAt = startedAt;
    step.endedAt = endedAt;
    step.durationMs = startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : null;
    step.status = running ? 'running' : canceled ? 'denied' : failed ? 'error' : 'ok';
    const body = parsed.text || (str(o.error) ? `Error: ${str(o.error)}` : '');
    const c = clip(body, OUTPUT);
    step.output = { text: c.text, chars: c.chars, truncated: c.truncated };
    const images = countImages(o.media);
    if (images) step.output.images = images;

    if (step.file && step.status === 'ok') {
      const stats = step[REF].fileStats || {};
      if (step.file.op === 'write') {
        const created = /^Created file\b/.test(parsed.text);
        if (created) step.file.op = 'create';
        if ((created || stats.append) && stats.contentLines !== null && stats.contentLines !== undefined) {
          step.file.added = stats.contentLines;
          step.file.removed = 0;
        }
      } else if (step.file.op === 'edit') {
        const m = RE_EDIT_DELTA.exec(parsed.text);
        if (m) {
          step.file.added = Number(m[1]);
          step.file.removed = Number(m[2]);
        } else if (stats.editDelta) {
          step.file.added = stats.editDelta.added;
          step.file.removed = stats.editDelta.removed;
        }
      }
    }
    log.touch(step);
    return 'tool-result';
  }

  function applyTaskCompletion(sender, msgTime, content, ref, log) {
    const m = RE_TASK_SENDER.exec(sender);
    if (!m) return;
    const step = log.get(`t${m[1]}`);
    if (!step || step.type !== 'tool') return;
    const bodyMatch = RE_TASK_RESULT.exec(content);
    const body = cleanCr(bodyMatch ? bodyMatch[1] : content);
    const exitMatch = RE_EXIT_LINE.exec(body);
    const exitCode = exitMatch ? Number(exitMatch[1]) : 0;
    const endedAt = msgTime !== null ? msgTime : step.endedAt;
    step.status = exitCode !== 0 || /\bfailed\b/i.test(content.split('\n')[0]) ? 'error' : 'ok';
    step.endedAt = endedAt;
    if (step.startedAt !== null && endedAt !== null) step.durationMs = Math.max(0, endedAt - step.startedAt);
    const c = clip(body, OUTPUT);
    step.output = { text: c.text, chars: c.chars, truncated: c.truncated };
    step[REF].result = { line: ref, kind: 'task-message' };
    log.touch(step);
  }

  function systemMessage(o, ref, log) {
    const raw = cleanCr(o.content);
    const inner = (RE_SYS_TAG.exec(raw) || [null, raw])[1].trim();
    const msg = RE_SYS_MSG.exec(inner);
    const at = time(o.created_at);
    const id = baseIdOf(o, ref);
    if (msg) {
      const msgTime = time(msg[1]) ?? at;
      const sender = msg[2];
      const body = msg[3].trim();
      if (RE_TASK_SENDER.test(sender)) {
        applyTaskCompletion(sender, msgTime, body, ref, log);
        log.turn++;
        const c = clip(body, TEXT);
        log.add({
          id, type: 'user', at: msgTime, kind: 'notification', origin: 'task-notification',
          text: c.text, chars: c.chars, truncated: c.truncated
        }, { line: ref, part: 'sys-msg' });
        return 'user';
      }
      if (sender !== 'system' && UUID_RE.test(sender)) {
        log.turn++;
        const c = clip(body, TEXT);
        log.add({
          id, type: 'user', at: msgTime, kind: 'message', origin: 'peer',
          text: c.text, chars: c.chars, truncated: c.truncated
        }, { line: ref, part: 'sys-msg' });
        return 'user';
      }
      log.add({ id, type: 'system', at: msgTime, kind: 'informational', level: 'info', text: clip(body, TEXT).text },
        { line: ref, part: 'sys-msg' });
      return 'system';
    }
    log.add({ id, type: 'system', at, kind: 'informational', level: 'info', text: clip(inner, TEXT).text },
      { line: ref, part: 'sys-raw' });
    return 'system';
  }

  function parse(o, ref, log) {
    switch (o.type) {
      case 'USER_INPUT': return userInput(o, ref, log);
      case 'PLANNER_RESPONSE': return planner(o, ref, log);
      case 'GENERIC': return generic(o, ref, log);
      case 'SYSTEM_MESSAGE': return systemMessage(o, ref, log);
      default:
        return unknown(log, ref, 'unknown-type', {
          at: time(o.created_at),
          lineType: line(typeof o.type === 'string' ? o.type : typeof o.type, 40)
        });
    }
  }

  function lineOf(buffer, ref, log) {
    if (buffer === null) return unknown(log, ref, 'oversized');
    let o;
    try { o = JSON.parse(buffer.toString('utf8')); }
    catch (e) { return buffer.toString('latin1', 0, 64).trim() ? unknown(log, ref, 'invalid-json') : 'blank'; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return unknown(log, ref, 'not-an-object');
    try { return parse(o, ref, log); }
    catch (e) { return unknown(log, ref, 'unreadable', { lineType: line(typeof o.type === 'string' ? o.type : '', 40) }); }
  }

  return { line: lineOf };
}

// ---- the whole of one step, read again from its lines ----------------------

const parseLine = (buffer) => { try { return obj(JSON.parse(buffer.toString('utf8'))); } catch (e) { return null; } };

function extractSysBody(raw) {
  const clean = cleanCr(raw);
  const inner = (RE_SYS_TAG.exec(clean) || [null, clean])[1].trim();
  const msg = RE_SYS_MSG.exec(inner);
  return msg ? msg[3].trim() : inner;
}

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
  let toolArgs = null;
  if (o) {
    if (src.part === 'user') out.text = full(cleanCr(unwrapUserInput(o.content)));
    else if (src.part === 'thinking') out.text = full(cleanCr(o.thinking).trimEnd());
    else if (src.part === 'content') out.text = full(cleanCr(o.content));
    else if (src.part === 'sys-msg' || src.part === 'sys-raw') out.text = full(extractSysBody(o.content));
    else if (src.part === 'tool') {
      const tc = obj((Array.isArray(o.tool_calls) ? o.tool_calls : [])[src.index]);
      toolArgs = obj(tc.args);
      const state = { truncated: false, budget: 2000 };
      out.input = scrub(toolArgs, max, state);
      out.inputTruncated = state.truncated;
    }
  }
  if (src.result) {
    const second = await read(src.result.line);
    const r = second ? parseLine(second) : null;
    if (r) {
      if (src.result.kind === 'task-message') {
        const msgBody = extractSysBody(r.content);
        const m = RE_TASK_RESULT.exec(msgBody);
        out.output = full(m ? m[1] : msgBody);
      } else {
        const parsed = parseGenericContent(r.content);
        const body = parsed.text || (str(r.error) ? `Error: ${str(r.error)}` : '');
        out.output = full(body);
        const images = countImages(r.media);
        if (images) out.output.images = images;
      }
    }
  }
  if (toolArgs && step.file && step.status === 'ok') {
    const diff = synthesizeDiff(step.tool, toolArgs, step.file.op);
    if (diff) out.diff = full(diff);
  }
  return out;
}

// ---- the state of the session, from the same lines (lib/agent-logs.js) -----------
// A response with tool calls goes on; one without them ends the turn. Requests for permission
// are not written before they are answered (docs/research/antigravity-cli.md).

function createState() {
  const s = { state: null, detail: '', at: null, asked: false, turnAt: null, limit: false, model: null, contextPct: null, limits: null };
  const to = (state, detail, at) => Object.assign(s, { state, detail: line(detail, 200), at, asked: state === 'perms', quiet: false });
  return {
    get: () => s,
    line(buffer) {
      const o = buffer && parseLine(buffer);
      if (!o) return;
      const at = time(o.created_at);
      if (o.type === 'USER_INPUT') { to('busy', '', at); s.turnAt = at; }
      else if (o.type === 'PLANNER_RESPONSE') {
        if (str(o.model)) s.model = line(o.model, 80);
        const calls = (Array.isArray(o.tool_calls) ? o.tool_calls : []).map(obj);
        if (o.status === 'ERROR') return void to('error', str(o.error), at);
        if (o.status === 'CANCELED') { to('input', '', at); s.quiet = true; return; }
        const question = calls.find((c) => QUESTION_TOOLS[str(c.name)]);
        if (question) to('perms', (questionsOf(question.args)[0] || {}).question || 'Question', at);
        else if (calls.length) to('busy', [str(calls[0].name), subject(obj(calls[0].args))].filter(Boolean).join(': '), at);
        else to('input', str(o.content).split('\n').find((l) => l.trim()) || '', at);
      } else if (o.type === 'GENERIC') to('busy', '', at);
      // A background task that ends, or a message from another conversation, starts a turn.
      else if (o.type === 'SYSTEM_MESSAGE' && !/sender=system\b/.test(str(o.content).slice(0, 300))) to('busy', '', at);
    }
  };
}

module.exports = {
  id: 'antigravity',
  source: 'Session transcript (JSONL) under <app data dir>/brain/<id>/.system_generated/logs/, located from workspace cache',
  appDir,
  root,
  fromHook: () => null,
  locate,
  meta,
  createParser,
  createState,
  detail,
  callKey
};
