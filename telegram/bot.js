'use strict';
/*
 * ghostdev-telegram: Telegram <-> Claude Code bridge.
 *
 * Text, photos and documents sent to the bot run through the Claude Code CLI in headless
 * mode (`claude -p`) and the answer comes back as a reply. The conversation continues
 * across messages (`--resume`) until /new. It can also list and peek at the tmux sessions
 * of the web terminal and, if enabled, notify you when one of them needs you or fails (and,
 * if you also ask for it, when one finishes).
 *
 * SECURITY: this is remote command execution on your machine by design. Only allowlisted
 * chats are served (in groups, the sender must be allowlisted too). Keep the bot token
 * secret and read docs/telegram-bridge.md before relaxing the permission mode.
 *
 * No external dependencies (Node >= 18). Configured through env, see .env.example.
 */
const os = require('os');
const fs = require('fs');
const P = require('path');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { createOutboxWatcher, privateChatIds } = require('./outbox');
const { createFileRequests } = require('./requests');

const CHUNK = 4000;                        // Telegram's limit is 4096
const MAX_CHUNKS = 8;                      // longer replies are also attached as a file
const MAX_LINE = 32 * 1024 * 1024;         // longest stream-json line we buffer
const MAX_ATTACHMENT = 20 * 1024 * 1024;   // Bot API download limit
const INBOX = '.ghostdev-inbox';
const INBOX_TTL_MS = 24 * 3600 * 1000;
const NOTIFY_POLL_MS = 10000;
const PERMISSION_MODES = ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'];
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/;
const SECRET_ENV = ['GHOSTDEV_TELEGRAM_TOKEN', 'TELEGRAM_BOT_TOKEN', 'GHOSTDEV_BASIC_AUTH', 'GHOSTDEV_PROXMOX_TOKEN_SECRET', 'GHOSTDEV_RELAY_TOKEN', 'GHOSTDEV_AUTH_PROXY_SECRET'];

// ---------------------------------------------------------------------------
// Bot strings (Claude itself answers in whatever language you write)
// ---------------------------------------------------------------------------
const STR = {
  en: {
    ack: '🤔 Working…',
    working: (m) => `🤔 Working… ${m} min`,
    queued: (n) => `⏳ Queued (#${n} in line).`,
    fresh: '🆕 New conversation.',
    stoppedNote: '🛑 Run aborted.',
    queueCleared: '🛑 Queue cleared.',
    nothing: 'Nothing is running.',
    unsupported: 'I only understand text, photos and documents.',
    tooBig: 'That file is over the 20 MB limit for bots.',
    downloadFailed: (e) => `Could not download the file: ${e}`,
    filePrompt: 'Look at the attached file.',
    attached: (p) => `[Attached file: ${p}]`,
    errPrefix: '❌ Claude run failed',
    noClaude: (b) => `❌ Cannot run "${b}". Install Claude Code for this user or set GHOSTDEV_TELEGRAM_CLAUDE_BIN.`,
    denied: (t) => `⚠️ Blocked by the permission mode: ${t}`,
    timeout: (m) => `⏱ Timed out after ${m} min (/status, or raise GHOSTDEV_TELEGRAM_TIMEOUT_MIN).`,
    retrying: '♻️ Previous session not found, retrying with a new one…',
    interrupted: (t) => `⚠️ The bridge restarted while running "${t}". It was not run again.`,
    badDir: (p) => `Not a directory: ${p}`,
    cwdSet: (p) => `📂 cwd set to ${p} (new conversation).`,
    attachedFull: 'Full reply attached.',
    stBusy: (s) => `state: busy (${s}s)`,
    stIdle: 'state: idle',
    unknownCmd: 'Unknown command. /help',
    noSessions: 'No tmux sessions.',
    statsDown: (e) => `Cannot reach the ghostdev stats service: ${e}`,
    peekUsage: 'Usage: /peek <session>',
    peekFailed: (n, e) => `Cannot read session ${n}: ${e}`,
    states: { busy: 'working', input: 'idle', finished: 'finished', error: 'stopped with an error', perms: 'needs permission', shell: 'shell' },
    needsPerms: (n) => `🔐 ${n} is asking for permission`,
    needsInput: (n) => `✅ ${n} is waiting for you`,
    finished: (n) => `${n} finished`,
    failed: (n) => `⚠️ ${n} stopped with an error`,
    peekButton: 'Peek',
    sent: 'Sent.',
    stale: 'That prompt is no longer waiting.',
    sendFailed: 'Could not send.',
    askTitle: (n) => `📎 ${n} asks you for files`,
    askAccept: (l) => `Accepted: ${l}`,
    askMax: (n) => (n === 1 ? 'One file at most.' : `At most ${n} files.`),
    askHow: 'Reply to that message with the photo or document (a caption goes along as a note). Send a picture as a file to keep it as it is.',
    inApp: (url) => (url ? `In the app: ${url}` : 'You can also answer in the app.'),
    askGiven: (n, f) => `✅ Given to ${n}: ${f}`,
    askWrong: (l) => `Not given: that is not the kind of file asked for (${l}).`,
    askClosed: 'That request is no longer waiting. Nothing was given.',
    askFailed: (e) => `Could not give the file: ${e}`,
    help: [
      'ghostdev-telegram: Claude Code on this machine, from Telegram.',
      '',
      'Send text, a photo or a document and it runs in a Claude Code session. The conversation continues between messages.',
      '',
      '/new - start a new conversation',
      '/cwd <path> - set the working directory (also starts a new conversation)',
      '/stop - abort the current run and clear the queue',
      '/status - bridge status',
      '/sessions - tmux sessions of the web terminal',
      '/peek <session> - last lines of a session',
      '/help - this message'
    ].join('\n')
  },
  es: {
    ack: '🤔 Trabajando…',
    working: (m) => `🤔 Trabajando… ${m} min`,
    queued: (n) => `⏳ En cola (#${n}).`,
    fresh: '🆕 Conversación nueva.',
    stoppedNote: '🛑 Ejecución abortada.',
    queueCleared: '🛑 Cola vaciada.',
    nothing: 'No hay nada corriendo.',
    unsupported: 'Solo entiendo texto, fotos y documentos.',
    tooBig: 'Ese archivo pasa del límite de 20 MB para bots.',
    downloadFailed: (e) => `No pude descargar el archivo: ${e}`,
    filePrompt: 'Revisa el archivo adjunto.',
    attached: (p) => `[Archivo adjunto: ${p}]`,
    errPrefix: '❌ Falló la ejecución de Claude',
    noClaude: (b) => `❌ No puedo ejecutar "${b}". Instala Claude Code para este usuario o define GHOSTDEV_TELEGRAM_CLAUDE_BIN.`,
    denied: (t) => `⚠️ Bloqueado por el modo de permisos: ${t}`,
    timeout: (m) => `⏱ Se agotó el tiempo (${m} min). /status, o sube GHOSTDEV_TELEGRAM_TIMEOUT_MIN.`,
    retrying: '♻️ No encontré la sesión anterior, reintento con una nueva…',
    interrupted: (t) => `⚠️ El puente se reinició mientras ejecutaba "${t}". No se volvió a ejecutar.`,
    badDir: (p) => `No es un directorio: ${p}`,
    cwdSet: (p) => `📂 cwd cambiado a ${p} (conversación nueva).`,
    attachedFull: 'Respuesta completa adjunta.',
    stBusy: (s) => `estado: ocupado (${s}s)`,
    stIdle: 'estado: libre',
    unknownCmd: 'Comando desconocido. /help',
    noSessions: 'No hay sesiones de tmux.',
    statsDown: (e) => `No puedo contactar al servicio de estadísticas de ghostdev: ${e}`,
    peekUsage: 'Uso: /peek <sesión>',
    peekFailed: (n, e) => `No pude leer la sesión ${n}: ${e}`,
    states: { busy: 'trabajando', input: 'en espera', finished: 'terminó', error: 'se detuvo con un error', perms: 'pide permiso', shell: 'shell' },
    needsPerms: (n) => `🔐 ${n} está pidiendo permiso`,
    needsInput: (n) => `✅ ${n} te está esperando`,
    finished: (n) => `${n} terminó`,
    failed: (n) => `⚠️ ${n} se detuvo con un error`,
    peekButton: 'Ver',
    sent: 'Enviado.',
    stale: 'Ese aviso ya no está esperando respuesta.',
    sendFailed: 'No se pudo enviar.',
    askTitle: (n) => `📎 ${n} te pide archivos`,
    askAccept: (l) => `Acepta: ${l}`,
    askMax: (n) => (n === 1 ? 'Un archivo como máximo.' : `${n} archivos como máximo.`),
    askHow: 'Responde a ese mensaje con la foto o el documento (el texto que lo acompaña va como nota). Envía una imagen como archivo para conservarla tal cual.',
    inApp: (url) => (url ? `En la aplicación: ${url}` : 'También puedes responder en la aplicación.'),
    askGiven: (n, f) => `✅ Entregado a ${n}: ${f}`,
    askWrong: (l) => `No se entregó: no es el tipo de archivo que pidió (${l}).`,
    askClosed: 'Esa petición ya no está esperando. No se entregó nada.',
    askFailed: (e) => `No se pudo entregar el archivo: ${e}`,
    help: [
      'ghostdev-telegram: Claude Code en esta máquina, desde Telegram.',
      '',
      'Manda texto, una foto o un documento y se ejecuta en una sesión de Claude Code. La conversación continúa entre mensajes.',
      '',
      '/new - conversación nueva',
      '/cwd <ruta> - cambia el directorio de trabajo (también reinicia la conversación)',
      '/stop - aborta la ejecución en curso y vacía la cola',
      '/status - estado del puente',
      '/sessions - sesiones de tmux de la terminal web',
      '/peek <sesión> - últimas líneas de una sesión',
      '/help - esta ayuda'
    ].join('\n')
  }
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
function loadConfig(env, home = os.homedir()) {
  const warnings = [];
  const positive = (name, fallback) => {
    if (!env[name]) return fallback;
    const n = Number(env[name]);
    if (Number.isFinite(n) && n > 0) return n;
    warnings.push(`${name}="${env[name]}" is not a positive number, using ${fallback}`);
    return fallback;
  };
  let permissionMode = (env.GHOSTDEV_TELEGRAM_PERMISSION_MODE || '').trim() || 'default';
  if (!PERMISSION_MODES.includes(permissionMode)) {
    warnings.push(`unknown GHOSTDEV_TELEGRAM_PERMISSION_MODE "${permissionMode}", using default`);
    permissionMode = 'default';
  }
  const stateDir = P.resolve(env.GHOSTDEV_STATE_DIR || P.join(home, '.ghostdev'));
  const rawRoot = env.GHOSTDEV_FILES_ROOT || home;
  let filesRoot;
  try { filesRoot = fs.realpathSync(rawRoot); } catch (e) { filesRoot = P.resolve(rawRoot); }
  const maxFileMb = Math.min(positive('GHOSTDEV_TELEGRAM_MAX_FILE_MB', 20), 50);
  let appUrl = (env.GHOSTDEV_TELEGRAM_APP_URL || '').trim().replace(/[#?].*$/, '').replace(/\/+$/, '');
  if (appUrl && !/^https?:\/\/[^\s/]+/i.test(appUrl)) {
    warnings.push('GHOSTDEV_TELEGRAM_APP_URL is not a web address, messages carry no link');
    appUrl = '';
  }
  const agentNotify = !['false', 'off', '0'].includes(
    String(env.GHOSTDEV_TELEGRAM_AGENT_NOTIFY === undefined ? 'true' : env.GHOSTDEV_TELEGRAM_AGENT_NOTIFY).trim().toLowerCase()
  );
  return {
    token: env.GHOSTDEV_TELEGRAM_TOKEN || env.TELEGRAM_BOT_TOKEN || '',
    // Tolerates inline comments after each id ("123456 # me").
    chatIds: String(env.GHOSTDEV_TELEGRAM_CHAT_IDS || env.TELEGRAM_CHAT_ID || '')
      .split(',').map((s) => s.trim().split(/\s+/)[0]).filter((s) => /^-?\d+$/.test(s)),
    claudeBin: env.GHOSTDEV_TELEGRAM_CLAUDE_BIN || 'claude',
    permissionMode,
    model: env.GHOSTDEV_TELEGRAM_MODEL || '',
    systemPrompt: env.GHOSTDEV_TELEGRAM_SYSTEM_PROMPT || '',
    // Capped so the value stays within what setTimeout accepts.
    timeoutMin: Math.min(positive('GHOSTDEV_TELEGRAM_TIMEOUT_MIN', 30), 7 * 24 * 60),
    workdir: env.GHOSTDEV_TELEGRAM_WORKDIR || home,
    stateDir,
    filesRoot,
    outboxDir: P.join(stateDir, 'telegram-outbox'),
    agentNotify,
    maxFileBytes: Math.round(maxFileMb * 1024 * 1024),
    stateFile: env.GHOSTDEV_TELEGRAM_STATE || P.join(home, '.ghostdev-telegram.json'),
    lang: (env.GHOSTDEV_TELEGRAM_LANG || 'en').toLowerCase().startsWith('es') ? 'es' : 'en',
    statsUrl: `http://127.0.0.1:${env.GHOSTDEV_STATS_PORT || 9090}`,
    appUrl,
    notify: env.GHOSTDEV_TELEGRAM_NOTIFY === 'true',
    notifyFinished: env.GHOSTDEV_TELEGRAM_NOTIFY_FINISHED === 'true',
    notifyAfterMs: positive('GHOSTDEV_TELEGRAM_NOTIFY_AFTER_SEC', 60) * 1000,
    warnings
  };
}

function childEnv(env, token) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_ENV.includes(k) || (token && String(v).includes(token))) continue;
    out[k] = v;
  }
  return out;
}

function loadState(file, log = () => {}) {
  const state = { offset: 0, chats: {}, queue: [], running: null };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') log(`cannot read ${file}: ${e.message}`);
    return state;
  }
  try {
    const j = JSON.parse(raw);
    const job = (q) => q && typeof q.chatId === 'string' && typeof q.text === 'string';
    if (Number.isInteger(j.offset)) state.offset = j.offset;
    if (j.chats && typeof j.chats === 'object') state.chats = j.chats;
    if (Array.isArray(j.queue)) state.queue = j.queue.filter(job);
    if (job(j.running)) state.running = j.running;
    const ask = (a) => a && typeof a.session === 'string' && Array.isArray(a.accept) && Number.isFinite(a.expires) && a.messages && typeof a.messages === 'object';
    if (j.asks && typeof j.asks === 'object') state.asks = Object.fromEntries(Object.entries(j.asks).filter(([, a]) => ask(a)));
  } catch (e) {
    log(`state file ${file} is corrupt, moved to ${file}.corrupt`);
    try { fs.renameSync(file, file + '.corrupt'); } catch (err) { log(err.message); }
  }
  return state;
}

// Atomic and owner-only: a crash leaves either the old file or the new one.
function saveState(file, state) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const isFence = (line) => /^\s*```/.test(line);

// Split on line boundaries; a code block cut in two is closed and reopened.
function splitMessage(text, max = CHUNK) {
  const source = String(text == null ? '' : text).trim() || '(empty)';
  const width = max - 50;                  // leaves room for a reopened and a closing fence
  const lines = [];
  for (let line of source.split('\n')) {
    while (line.length > width) {
      let cut = width;
      const c = line.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut -= 1;    // keep surrogate pairs together
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
    lines.push(line);
  }
  const out = [];
  let cur = [], len = 0, fence = null;
  for (const line of lines) {
    const openAfter = isFence(line) ? !fence : !!fence;
    if (cur.length && len + line.length + (openAfter ? 4 : 0) > max) {
      out.push(cur.join('\n') + (fence ? '\n```' : ''));
      cur = fence ? [fence] : [];
      len = fence ? fence.length + 1 : 0;
    }
    cur.push(line);
    len += line.length + 1;
    if (isFence(line)) fence = fence ? null : line.trim().slice(0, 40);
  }
  out.push(cur.join('\n'));
  return out.filter((c) => c.trim());
}

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The Markdown subset Claude mostly uses (code blocks, inline code, bold, headings) as
// Telegram HTML. Everything else is shown literally.
function toHtml(text) {
  const out = [];
  let code = null, lang = '';
  const flush = () => {
    const attr = /^[\w+-]+$/.test(lang) ? ` class="language-${lang}"` : '';
    if (code.length) out.push(`<pre><code${attr}>${escapeHtml(code.join('\n'))}</code></pre>`);
    code = null;
  };
  for (const line of String(text).split('\n')) {
    if (isFence(line)) {
      if (code) flush(); else { code = []; lang = line.trim().slice(3).trim(); }
    } else if (code) {
      code.push(line);
    } else {
      const heading = line.match(/^#{1,6}\s+(.+)$/);
      const parts = (heading ? heading[1].replace(/\*\*/g, '') : line).split(/(`[^`]+`)/);
      const html = parts.map((p, i) => (i % 2
        ? `<code>${escapeHtml(p.slice(1, -1))}</code>`
        : escapeHtml(p).replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '<b>$1</b>'))).join('');
      out.push(heading ? `<b>${html}</b>` : html);
    }
  }
  if (code) flush();
  return out.join('\n');
}

function isAllowed(chatIds, chat, from) {
  if (!chat || !chatIds.includes(String(chat.id))) return false;
  // An allowlisted group does not let every member run commands.
  return chat.type === 'private' || !!(from && chatIds.includes(String(from.id)));
}

// null if the text is not a command (a path such as /etc/hosts is a normal prompt);
// cmd is null for a command addressed to another bot.
function parseCommand(text, botName) {
  const m = String(text).trim().match(/^(\/[A-Za-z0-9_]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  if (m[2] && botName && m[2].toLowerCase() !== botName.toLowerCase()) return { cmd: null, arg: '' };
  return { cmd: m[1].toLowerCase(), arg: (m[3] || '').trim() };
}

function describeTool(block) {
  const input = block.input || {};
  const detail = input.command || input.file_path || input.pattern || input.url || input.description || '';
  return `${block.name}${detail ? ': ' + String(detail).split('\n')[0].slice(0, 100) : ''}`;
}

// Feeds `--output-format stream-json` output, one JSON object per line.
function createLineReader(onEvent, maxLine = MAX_LINE) {
  const decoder = new StringDecoder('utf8');
  let buf = '', skipping = false;
  const emit = (line) => {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch (e) { return; }
    onEvent(event);
  };
  return {
    push(chunk) {
      const parts = (buf + decoder.write(chunk)).split('\n');
      buf = parts.pop();
      if (skipping && parts.length) { parts.shift(); skipping = false; }
      parts.forEach(emit);
      if (skipping) buf = '';
      else if (buf.length > maxLine) { buf = ''; skipping = true; }
    },
    end() { if (!skipping) emit(buf + decoder.end()); buf = ''; }
  };
}

// What a session wants from the user: 'needs-you', 'error', 'finished' or null.
const wants = (s) => s.attention !== undefined ? s.attention
  : s.claude === 'perms' ? 'needs-you' : s.claude === 'input' ? 'finished' : null;
const SETTLE_MS = 20000; // for the server to tell a finished turn from an interrupted one

// One polling step of the notifier. A session is announced once when it goes from at least
// `afterMs` of "busy" to needing the user (or failing) and is still there on the next poll. A
// turn that merely finished is announced only if `finished` is set.
function notifyStep(tracker, sessions, now, afterMs, { finished = false } = {}) {
  const events = [];
  const seen = new Set();
  const idle = { busyFrom: null, pending: null, pendingAt: 0, watch: false };
  for (const s of sessions) {
    seen.add(s.name);
    const t = tracker.get(s.name) || Object.assign({}, idle);
    tracker.set(s.name, t);
    if (s.claude === 'busy') {
      if (t.busyFrom === null) t.busyFrom = s.since || now;
      t.pending = null;
    } else if (s.claude === 'perms' || s.claude === 'input') {
      if (t.busyFrom === null && !t.watch) continue;
      const kind = wants(s);
      if (!kind) {
        if (now - (s.since || now) > SETTLE_MS) Object.assign(t, idle);
        continue;
      }
      if (t.pending !== kind) {
        t.pending = kind;
        t.pendingAt = s.since || now;
        continue;
      }
      const news = kind !== 'finished' || (finished && !s.quietFinish);
      if (news && (t.watch || t.pendingAt - t.busyFrom >= afterMs)) events.push(s);
      Object.assign(t, idle);
    } else {
      Object.assign(t, idle);
    }
  }
  for (const name of tracker.keys()) if (!seen.has(name)) tracker.delete(name);
  return events;
}

const safeFileName = (name) => P.basename(String(name || 'file'))
  .replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').slice(-80) || 'file';

class TgError extends Error {
  constructor(method, code, description, retryAfter) {
    super(`${method}: ${description || 'http ' + code}`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

// ---------------------------------------------------------------------------
// The bot
// ---------------------------------------------------------------------------
function createBot(cfg, deps = {}) {
  const fetchFn = deps.fetch || ((...a) => fetch(...a));
  // apiBase is a test hook only, never read from the environment so nothing can redirect the token.
  const apiBase = String(deps.apiBase || 'https://api.telegram.org').replace(/\/+$/, '');
  const env = deps.env || process.env;
  const output = deps.log || ((m) => console.log(m));
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const killGraceMs = deps.killGraceMs || 10000;
  const S = STR[cfg.lang];

  const redact = (s) => (cfg.token ? String(s).split(cfg.token).join('<token>') : String(s));
  const log = (m) => output(redact(m));
  const state = loadState(cfg.stateFile, log);
  const tracker = new Map();
  const answered = new Set();
  let current = null;
  let working = null;
  let botName = '';
  let stopping = false;
  let pollAbort = null;

  function save() {
    try { saveState(cfg.stateFile, state); } catch (e) { log('state save failed: ' + e.message); }
  }
  function chatState(id) {
    if (!state.chats[id]) state.chats[id] = { sessionId: null, workdir: cfg.workdir };
    return state.chats[id];
  }

  // ---- Telegram API ----
  async function apiOnce(method, payload, { timeoutMs = 30000, abort = new AbortController() } = {}) {
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const form = payload instanceof FormData;
      const res = await fetchFn(`${apiBase}/bot${cfg.token}/${method}`, {
        method: 'POST',
        headers: form ? undefined : { 'Content-Type': 'application/json' },
        body: form ? payload : JSON.stringify(payload || {}),
        signal: abort.signal
      });
      let j;
      try { j = await res.json(); } catch (e) { throw new TgError(method, res.status, 'invalid response'); }
      if (!j.ok) throw new TgError(method, j.error_code || res.status, j.description, j.parameters && j.parameters.retry_after);
      return j.result;
    } finally { clearTimeout(timer); }
  }
  // Waits and retries when Telegram asks us to slow down.
  async function api(method, payload, options) {
    for (let attempt = 0; ; attempt++) {
      try { return await apiOnce(method, payload, options); } catch (e) {
        if (e.code !== 429 || attempt >= 3 || method === 'getUpdates') throw e;
        await sleep((e.retryAfter || 1) * 1000);
      }
    }
  }
  const quietly = (method, payload) => apiOnce(method, payload).catch(() => {});

  // Sends HTML, falling back to the plain text if Telegram rejects the markup.
  async function sendHtml(chatId, html, plain, extra) {
    const base = Object.assign({ chat_id: chatId, disable_web_page_preview: true }, extra);
    try {
      return await api('sendMessage', Object.assign({ text: html, parse_mode: 'HTML' }, base));
    } catch (e) {
      if (e.code !== 400 || !/entit|empty|too long/i.test(e.message)) throw e;
      return api('sendMessage', Object.assign({ text: plain.slice(0, 4096) }, base));
    }
  }
  async function sendText(chatId, text) {
    const parts = splitMessage(text);
    for (const part of parts.slice(0, MAX_CHUNKS)) await sendHtml(chatId, toHtml(part), part);
    if (parts.length > MAX_CHUNKS) {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', S.attachedFull);
      form.append('document', new Blob([String(text)], { type: 'text/markdown' }), 'reply.md');
      await api('sendDocument', form, { timeoutMs: 120000 });
    }
  }
  const trySend = (chatId, text) => sendText(chatId, text).catch((e) => log('send failed: ' + e.message));

  const outbox = createOutboxWatcher({
    cfg, api, sendHtml, sendText, toHtml, escapeHtml, log,
    photoMaxBytes: deps.photoMaxBytes,
    pollMs: deps.outboxPollMs,
    heartbeatMs: deps.heartbeatMs
  });

  // ---- Claude runner: one run at a time, FIFO across chats ----
  function signalGroup(child, signal) {
    if (!child || !child.pid) return;
    try { process.kill(-child.pid, signal); } catch (e) { /* already gone */ }
  }
  function terminate(run) {
    signalGroup(run.child, 'SIGTERM');
    clearTimeout(run.killTimer);
    run.killTimer = setTimeout(() => signalGroup(run.child, 'SIGKILL'), killGraceMs);
    run.killTimer.unref();
  }

  function runClaude(run, cs) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', cfg.permissionMode];
    if (run.resume) args.push('--resume', run.resume);
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.systemPrompt) args.push('--append-system-prompt', cfg.systemPrompt);

    return new Promise((resolve) => {
      const out = { code: null, signal: null, error: null, result: null, lastText: '', stderr: '' };
      let child;
      try {
        // detached: its own process group, so stopping it also stops whatever it started.
        child = spawn(cfg.claudeBin, args, { cwd: cs.workdir, env: childEnv(env, cfg.token), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) { out.error = e; return resolve(out); }
      run.child = child;
      const reader = createLineReader((ev) => {
        if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id && run.gen === (cs.gen || 0)) {
          cs.sessionId = ev.session_id;
          save();
        } else if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
          for (const block of ev.message.content) {
            if (block.type === 'tool_use') run.tool = describeTool(block);
            else if (block.type === 'text' && block.text) out.lastText = block.text;
          }
        } else if (ev.type === 'result') {
          out.result = ev;
        }
      });
      child.stdout.on('data', (c) => reader.push(c));
      child.stderr.on('data', (c) => { out.stderr = (out.stderr + c).slice(-4000); });
      child.stdin.on('error', () => {});
      // The prompt goes through stdin: as an argument, one starting with "-" would be a flag.
      child.stdin.end(run.job.text);

      let done = false, grace = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(grace);
        clearTimeout(run.killTimer);
        if (run.stopped || run.timedOut || stopping) signalGroup(child, 'SIGKILL');
        reader.end();
        resolve(out);
      };
      child.on('error', (e) => { out.error = e; finish(); });
      child.on('exit', (code, signal) => {
        out.code = code;
        out.signal = signal;
        // A background process started by the run may keep the pipes open.
        grace = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(); }, 3000);
      });
      child.on('close', finish);
    });
  }

  function replyFor(run, out) {
    const r = out.result;
    if (run.timedOut) return [S.timeout(cfg.timeoutMin), out.lastText].filter(Boolean).join('\n\n');
    if (run.stopped) return S.stoppedNote;
    if (out.error) return out.error.code === 'ENOENT' ? S.noClaude(cfg.claudeBin) : `${S.errPrefix}: ${out.error.message}`;
    if (!r) {
      const how = out.signal || `exit ${out.code}`;
      return `${S.errPrefix} (${how})\n${out.stderr.trim().slice(-1500) || out.lastText}`.trim();
    }
    let text = typeof r.result === 'string' && r.result
      ? r.result
      : (r.errors || []).join('\n') || out.lastText || `(${r.subtype || 'no result'})`;
    if (r.is_error) text = `${S.errPrefix}\n${text}`;
    const denied = [...new Set((r.permission_denials || []).map((d) => d.tool_name).filter(Boolean))];
    if (denied.length) text += `\n\n${S.denied(denied.join(', '))}`;
    return text;
  }

  const staleSession = (out) => (out.result && out.result.startup_failure_reason === 'resume_target_not_found')
    || /No conversation found with session ID/.test(out.stderr + ((out.result && out.result.errors) || []).join('\n'));

  async function runNext() {
    const job = state.queue.shift();
    const cs = chatState(job.chatId);
    const run = { job, child: null, startedAt: Date.now(), gen: cs.gen || 0, resume: cs.sessionId, tool: '', stopped: false, timedOut: false, killTimer: null };
    current = run;
    state.running = job;
    save();

    let ackId = null;
    try { ackId = (await api('sendMessage', { chat_id: job.chatId, text: S.ack })).message_id; } catch (e) { log('ack failed: ' + e.message); }

    let dirOk = false;
    try { dirOk = fs.statSync(cs.workdir).isDirectory(); } catch (e) { /* reported below */ }

    let out = null;
    if (dirOk && !run.stopped && !stopping) {
      log(`run chat=${job.chatId} cwd=${cs.workdir} resume=${run.resume ? run.resume.slice(0, 8) : '-'} prompt="${job.text.slice(0, 120)}"`);
      let shown = S.ack;
      const typing = setInterval(() => quietly('sendChatAction', { chat_id: job.chatId, action: 'typing' }), 5000);
      const progress = setInterval(() => {
        const min = Math.floor((Date.now() - run.startedAt) / 60000);
        const text = [min ? S.working(min) : S.ack, run.tool].filter(Boolean).join('\n');
        if (!ackId || text === shown) return;
        shown = text;
        quietly('editMessageText', { chat_id: job.chatId, message_id: ackId, text });
      }, 5000);
      const limit = setTimeout(() => { run.timedOut = true; terminate(run); }, cfg.timeoutMin * 60000);
      out = await runClaude(run, cs);
      clearInterval(typing);
      clearInterval(progress);
      clearTimeout(limit);
    }
    current = null;
    // On shutdown the job stays recorded as running, so the next start can report it.
    if (stopping) return;
    state.running = null;
    if (ackId) quietly('deleteMessage', { chat_id: job.chatId, message_id: ackId });

    let reply;
    if (!dirOk) reply = S.badDir(cs.workdir);
    else if (!out) reply = S.stoppedNote;
    else if (run.resume && !job.retried && !run.stopped && !run.timedOut && staleSession(out)) {
      if (run.gen === (cs.gen || 0)) cs.sessionId = null;
      state.queue.unshift(Object.assign({}, job, { retried: true }));
      reply = S.retrying;
    } else reply = replyFor(run, out);
    save();
    if (out) log(`done chat=${job.chatId} exit=${out.signal || out.code} ${Math.round((Date.now() - run.startedAt) / 1000)}s`);
    await trySend(job.chatId, reply);
  }

  // Starts the queue worker if it is idle. The promise resolves when the queue is drained.
  function processQueue() {
    if (!working) {
      working = (async () => {
        while (state.queue.length && !stopping) {
          try { await runNext(); } catch (e) { current = null; state.running = null; save(); log('run error: ' + e.stack); }
        }
      })().finally(() => { working = null; });
    }
    return working;
  }

  async function enqueue(chatId, text) {
    const busy = !!working;
    state.queue.push({ chatId, text, retried: false });
    save();
    if (busy) await trySend(chatId, S.queued(state.queue.length));
    processQueue();
  }

  // ---- Attachments ----
  // Only what saveAttachment made: regular files named "<time>-<name>".
  function pruneInbox(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (!/^\d+-/.test(name)) continue;
      try {
        const file = P.join(dir, name);
        const stat = fs.lstatSync(file);
        if (stat.isFile() && Date.now() - stat.mtimeMs > INBOX_TTL_MS) fs.unlinkSync(file);
      } catch (e) { /* removed meanwhile */ }
    }
  }
  // The inbox is a folder of the working directory itself. A repository can ship that name as a
  // link to any other folder, where pruning would delete files and the attachment would land.
  function inboxDir(workdir) {
    const dir = P.join(workdir, INBOX);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${INBOX} is a link, not a folder`);
    return dir;
  }
  async function download(file) {
    const info = await api('getFile', { file_id: file.file_id });
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 120000);
    try {
      const res = await fetchFn(`${apiBase}/file/bot${cfg.token}/${info.file_path}`, { signal: abort.signal });
      if (!res.ok) throw new Error('http ' + res.status);
      return { data: Buffer.from(await res.arrayBuffer()), path: info.file_path };
    } finally { clearTimeout(timer); }
  }
  async function saveAttachment(chatId, file, name) {
    const { data, path } = await download(file);
    // Inside the working directory, so Claude may read it in the default permission mode.
    const dir = inboxDir(chatState(chatId).workdir);
    try { fs.writeFileSync(P.join(dir, '.gitignore'), '*\n', { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    pruneInbox(dir);
    const dest = P.join(dir, `${Date.now()}-${safeFileName(name || path)}`);
    fs.writeFileSync(dest, data, { mode: 0o600, flag: 'wx' });
    return dest;
  }

  // ---- Web terminal sessions (stats service) ----
  const stats = (path, body) => server(body ? 'POST' : 'GET', path, body);
  // body: an object as JSON, or the bytes of a file.
  async function server(method, path, body) {
    const bytes = Buffer.isBuffer(body);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), path.startsWith('/drops/') ? 120000 : 5000);
    try {
      // With the server's own sign-in on (GHOSTDEV_AUTH=password), programs of this machine
      // and user show the token it leaves in its state directory instead of a session.
      const headers = {};
      try { headers['X-Ghostdev-Local'] = fs.readFileSync(P.join(cfg.stateDir, 'auth-local.token'), 'utf8').trim(); } catch (e) { /* sign-in is off */ }
      const res = await fetchFn(cfg.statsUrl + path, body
        ? { method, headers: { ...headers, 'Content-Type': bytes ? 'application/octet-stream' : 'application/json', 'X-Ghostdev': '1' }, body: bytes ? body : JSON.stringify(body), signal: abort.signal }
        : { headers, signal: abort.signal });
      const j = await res.json();
      if (!res.ok) throw Object.assign(new Error(j.error || 'http ' + res.status), { status: res.status, code: j.code });
      return j;
    } finally { clearTimeout(timer); }
  }

  const requests = createFileRequests({
    cfg, S, state, save, server, sendHtml, sendText, escapeHtml, albumMs: deps.albumMs,
    log, maxBytes: MAX_ATTACHMENT,
    download: async (file) => { try { return (await download(file)).data; } catch (e) { throw Object.assign(e, { message: redact(e.message) }); } },
    tooBig: (e) => e instanceof TgError && /too big/i.test(e.message),
    enqueue: (job) => { handlers = handlers.then(job).catch((e) => log('handle error: ' + e.message)); }
  });

  async function peek(name, lines) {
    const j = await stats(`/sessions/peek?s=${encodeURIComponent(name)}&lines=${lines}`);
    return String(j.text || '').slice(-3000) || '(empty)';
  }

  async function sendPeek(chatId, name) {
    if (!SESSION_RE.test(name)) return sendText(chatId, S.peekUsage);
    let text;
    try { text = await peek(name, 30); } catch (e) {
      return sendText(chatId, e.status ? S.peekFailed(name, e.message) : S.statsDown(e.message));
    }
    return sendHtml(chatId, `<b>${escapeHtml(name)}</b>\n<pre>${escapeHtml(text)}</pre>`, `${name}\n${text}`);
  }

  async function sendSessions(chatId) {
    let list;
    try { list = await stats('/sessions'); } catch (e) { return sendText(chatId, S.statsDown(e.message)); }
    if (!list.length) return sendText(chatId, S.noSessions);
    return sendText(chatId, list.map((s) => {
      const minutes = s.since && s.claude !== 'shell' ? ` (${Math.max(0, Math.round((Date.now() - s.since) / 60000))} min)` : '';
      const kind = wants(s);
      const state = s.claude === 'input' && (kind === 'finished' || kind === 'error') ? kind : s.claude;
      return `**${s.name}**: ${S.states[state] || state}${minutes}${s.cwd ? '\n  ' + s.cwd : ''}`;
    }).join('\n'));
  }

  async function announce(session) {
    if (!SESSION_RE.test(session.name)) return;
    const perms = session.claude === 'perms';
    const kind = wants(session);
    const say = kind === 'finished' ? S.finished : kind === 'error' ? S.failed
      : perms && !session.asked ? S.needsPerms : S.needsInput;
    const title = say(session.name);
    let tail = '';
    try { tail = (await peek(session.name, 20)).slice(-1500); } catch (e) { log('peek failed: ' + e.message); }
    const since = Number(session.since || 0).toString(36);
    const peekRow = [{ text: S.peekButton, callback_data: `p|${session.name}` }];
    const keyRow = ['1', '2', '3', 'Esc'].map((k) => ({ text: k, callback_data: `k|${k}|${since}|${session.name}` }));
    const markup = { inline_keyboard: perms ? [keyRow, peekRow] : [peekRow] };
    for (const chatId of cfg.chatIds) {
      await sendHtml(chatId, escapeHtml(title) + (tail ? `\n<pre>${escapeHtml(tail)}</pre>` : ''), `${title}\n${tail}`, { reply_markup: markup })
        .catch((e) => log('notify failed: ' + e.message));
    }
  }

  let statsFailing = false;
  async function notifyOnce() {
    let list;
    try { list = await stats('/sessions'); } catch (e) {
      if (!statsFailing) log('notifier: stats service unreachable: ' + e.message);
      statsFailing = true;
      return;
    }
    statsFailing = false;
    for (const s of notifyStep(tracker, list, Date.now(), cfg.notifyAfterMs, { finished: cfg.notifyFinished })) {
      if (s.waitingFor !== 'files') await announce(s); // the request itself is told below
    }
    // 404: a server without it; 403: files are off or read-only there.
    try { await requests.announce((await stats('/drops')).requests || []); } catch (e) { if (![403, 404].includes(e.status)) log('file requests: ' + e.message); }
  }

  // Inline button presses. A key is only sent if the prompt that was announced is still on
  // screen, so an old button cannot approve something else.
  async function pressKey(key, since, name) {
    if (!['1', '2', '3', 'Esc'].includes(key) || !SESSION_RE.test(name)) return S.stale;
    const id = `${name}|${since}`;
    try {
      const s = (await stats('/sessions')).find((x) => x.name === name);
      if (!s || s.claude !== 'perms' || Number(s.since || 0).toString(36) !== since || answered.has(id)) return S.stale;
      answered.add(id);
      await stats('/sessions/send', key === 'Esc' ? { s: name, keys: ['Escape'] } : { s: name, text: key });
      const t = tracker.get(name);
      if (t) t.watch = true;     // announce the next prompt even if it comes quickly
      return S.sent;
    } catch (e) {
      answered.delete(id);
      log('send keys failed: ' + e.message);
      return S.sendFailed;
    }
  }

  async function handleCallback(q) {
    const chat = q.message && q.message.chat;
    if (!isAllowed(cfg.chatIds, chat, q.from)) {
      log(`DENIED callback chat=${chat ? chat.id : '?'} from=${q.from ? q.from.id : '?'}`);
      return;
    }
    const [kind, a, b, c] = String(q.data || '').split('|');
    const text = kind === 'k' ? await pressKey(a, b, c || '') : undefined;
    await quietly('answerCallbackQuery', { callback_query_id: q.id, text });
    if (kind === 'p') await sendPeek(String(chat.id), a || '');
  }

  async function handleCommand(chatId, cmd, arg) {
    const cs = chatState(chatId);
    // gen makes a run that is still in progress keep its session id to itself.
    const reset = () => { cs.sessionId = null; cs.gen = (cs.gen || 0) + 1; save(); };
    switch (cmd) {
      case '/start':
      case '/help':
        return sendText(chatId, S.help);
      case '/new':
        reset();
        return sendText(chatId, S.fresh);
      case '/cwd': {
        if (!arg) return sendText(chatId, `cwd: ${cs.workdir}`);
        const abs = P.resolve(cs.workdir, arg.replace(/^~(?=\/|$)/, os.homedir()));
        let st = null;
        try { st = fs.statSync(abs); } catch (e) { /* reported below */ }
        if (!st || !st.isDirectory()) return sendText(chatId, S.badDir(abs));
        cs.workdir = abs;
        reset();
        return sendText(chatId, S.cwdSet(abs));
      }
      case '/stop': {
        const queued = state.queue.length;
        state.queue.length = 0;
        save();
        if (current) {                    // the run itself replies when it ends
          current.stopped = true;
          terminate(current);
          return;
        }
        return sendText(chatId, queued ? S.queueCleared : S.nothing);
      }
      case '/status':
        return sendText(chatId, [
          'ghostdev-telegram',
          current ? S.stBusy(Math.round((Date.now() - current.startedAt) / 1000)) : S.stIdle,
          `queue: ${state.queue.length}`,
          `cwd: ${cs.workdir}`,
          `session: ${cs.sessionId ? cs.sessionId.slice(0, 8) : '(new)'}`,
          `permission-mode: ${cfg.permissionMode}`,
          cfg.model ? `model: ${cfg.model}` : '',
          `notifications: ${cfg.notify ? (cfg.notifyFinished ? 'on, also when a turn finishes' : 'on') : 'off'}`,
          `agent-notify: ${cfg.agentNotify ? `on (${privateChatIds(cfg.chatIds).length} private chat(s))` : 'off'}`,
          `uptime: ${Math.round(process.uptime() / 60)} min`
        ].filter(Boolean).join('\n'));
      case '/sessions':
        return sendSessions(chatId);
      case '/peek':
        return arg ? sendPeek(chatId, arg) : sendText(chatId, S.peekUsage);
      default:
        return sendText(chatId, S.unknownCmd);
    }
  }

  async function handleMessage(msg) {
    const chat = msg.chat || {};
    const chatId = String(chat.id || '');
    if (!isAllowed(cfg.chatIds, chat, msg.from)) {
      const from = msg.from || {};
      log(`DENIED chat=${chatId} from=${from.username || from.id || '?'}`);
      return;
    }
    if (typeof msg.text === 'string' && msg.text.trim()) {
      const command = parseCommand(msg.text, botName);
      if (!command && await requests.answer(chatId, msg)) return undefined; // not a prompt for Claude
      if (!command) return enqueue(chatId, msg.text.trim());
      return command.cmd ? handleCommand(chatId, command.cmd, command.arg) : undefined;
    }
    const photo = msg.photo && msg.photo[msg.photo.length - 1];   // largest size is last
    const file = msg.document || photo;
    if (!file) return sendText(chatId, S.unsupported);
    if (await requests.answer(chatId, msg, file, msg.document ? msg.document.file_name || 'file' : 'photo.jpg')) return undefined;
    if (file.file_size > MAX_ATTACHMENT) return sendText(chatId, S.tooBig);
    let path;
    try {
      path = await saveAttachment(chatId, file, msg.document ? msg.document.file_name : 'photo.jpg');
    } catch (e) {
      log('download failed: ' + e.message);
      return sendText(chatId, S.downloadFailed(redact(e.message)));
    }
    return enqueue(chatId, `${(msg.caption || '').trim() || S.filePrompt}\n\n${S.attached(path)}`);
  }

  // Edited messages are not requested: an edit must not run a prompt again.
  async function handleUpdate(update) {
    if (update.message) return handleMessage(update.message);
    if (update.callback_query) return handleCallback(update.callback_query);
  }

  // ---- Main loop ----
  let handlers = Promise.resolve();
  async function pollOnce() {
    pollAbort = new AbortController();
    const updates = await api('getUpdates', { offset: state.offset, timeout: 50, allowed_updates: ['message', 'callback_query'] },
      { timeoutMs: 65000, abort: pollAbort });
    for (const u of updates) {
      // Saved before handling: after a crash an update may be lost, but never run twice.
      state.offset = u.update_id + 1;
      save();
      // In order, without holding up the poll loop. Claude runs are not awaited.
      handlers = handlers.then(() => handleUpdate(u)).catch((e) => log('handle error: ' + e.message));
    }
  }

  const backoff = (failures) => Math.min(60000, 1000 * 2 ** Math.min(failures, 6)) * (0.5 + Math.random() / 2);
  const fatal = (e) => e.code === 401 || e.code === 404;   // bad or revoked token

  async function run() {
    let failures = 0;
    let me = null;
    while (!me && !stopping) {
      try { me = await api('getMe'); } catch (e) {
        if (fatal(e)) throw e;
        log('getMe failed: ' + e.message);
        await sleep(backoff(failures++));
      }
    }
    if (stopping) return;
    botName = me.username;
    await quietly('deleteWebhook', {});       // long polling requires no webhook
    log(`ghostdev-telegram up as @${botName}, chats: ${cfg.chatIds.join(',')}, cwd: ${cfg.workdir}, permission-mode: ${cfg.permissionMode}, notify: ${cfg.notify}, lang: ${cfg.lang}`);
    if (cfg.chatIds.some((id) => id.startsWith('-'))) log('note: in allowlisted groups only senders whose own id is allowlisted are served');

    const interrupted = state.running;
    state.running = null;
    state.queue = state.queue.filter((q) => cfg.chatIds.includes(q.chatId));
    save();
    if (interrupted && cfg.chatIds.includes(interrupted.chatId)) {
      await trySend(interrupted.chatId, S.interrupted(interrupted.text.slice(0, 100)));
    }
    processQueue();
    outbox.start(botName);

    if (cfg.notify) {
      const tick = async () => {
        await notifyOnce().catch((e) => log('notifier error: ' + e.message));
        if (!stopping) setTimeout(tick, NOTIFY_POLL_MS);
      };
      tick();
    }

    failures = 0;
    while (!stopping) {
      try {
        await pollOnce();
        failures = 0;
      } catch (e) {
        if (stopping) break;
        if (fatal(e)) throw e;
        let wait = backoff(failures++);
        if (e.code === 429) wait = (e.retryAfter || 5) * 1000;
        if (e.code === 409) wait = 30000;
        const hint = e.code === 409 ? ' (another process is polling this bot token, or a webhook is set)' : '';
        log(`poll error: ${e.message}${hint}, retrying in ${Math.round(wait / 1000)}s`);
        if (e.code === 409) await quietly('deleteWebhook', {});
        await sleep(wait);
      }
    }
  }

  async function stop() {
    stopping = true;
    requests.stop();
    if (pollAbort) pollAbort.abort();
    if (current) terminate(current);
    await outbox.stop();
    await working;
    save();
  }

  return { run, stop, pollOnce, notifyOnce, outboxOnce: () => outbox.processOnce(), outbox, processQueue, idle: async () => { await handlers; await working; }, state };
}

async function main() {
  const cfg = loadConfig(process.env);
  cfg.warnings.forEach((w) => console.warn('warning: ' + w));
  if (!cfg.token) { console.error('GHOSTDEV_TELEGRAM_TOKEN (or TELEGRAM_BOT_TOKEN) is required'); process.exit(1); }
  if (!cfg.chatIds.length) { console.error('GHOSTDEV_TELEGRAM_CHAT_IDS (or TELEGRAM_CHAT_ID) is required'); process.exit(1); }
  const bot = createBot(cfg);
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => { bot.stop().finally(() => process.exit(0)); });
  }
  process.on('unhandledRejection', (e) => console.error('unhandled rejection: ' + String((e && e.message) || e).split(cfg.token).join('<token>')));
  try {
    await bot.run();
  } catch (e) {
    console.error(`fatal: ${e.message} (check the bot token)`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = {
  STR, loadConfig, childEnv, loadState, saveState, splitMessage, toHtml, isAllowed,
  parseCommand, describeTool, createLineReader, notifyStep, safeFileName, createBot
};
