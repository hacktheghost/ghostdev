'use strict';
/*
 * ghostdev-telegram — Telegram ↔ Claude Code bridge.
 *
 * Talk to Claude Code on this machine from your phone: any text you send to your bot
 * runs through the Claude Code CLI in headless mode (`claude -p`), and the answer comes
 * back as a Telegram reply. The conversation continues across messages (`--resume`)
 * until you send /new.
 *
 * Commands:
 *   /new          start a fresh conversation
 *   /cwd <path>   change the working directory (also starts a fresh conversation)
 *   /stop         abort the current run and clear the queue
 *   /status       bridge status (busy/idle, queue, session, workdir)
 *   /help /start  usage
 *
 * SECURITY: this is remote command execution on your machine *by design*. Access is
 * restricted to the chat ids in the allowlist; every other chat is ignored and
 * audit-logged. Keep the bot token secret and read docs/telegram-bridge.md before
 * enabling bypassPermissions. The bot token is stripped from the Claude session's
 * environment.
 *
 * No external dependencies (Node >= 18: global fetch). Config via env — see .env.example.
 */
const os = require('os');
const fs = require('fs');
const P = require('path');
const { spawn } = require('child_process');

// ---------------------------------------------------------------------------
// Config (all via env)
// ---------------------------------------------------------------------------
const TOKEN = process.env.GHOSTDEV_TELEGRAM_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
// Tolerates inline comments / trailing junk after each id ("123456 # me" → "123456").
const CHAT_IDS = String(process.env.GHOSTDEV_TELEGRAM_CHAT_IDS || process.env.TELEGRAM_CHAT_ID || '')
  .split(',').map((s) => s.trim().split(/\s+/)[0]).filter((s) => /^-?\d+$/.test(s));
const CLAUDE_BIN = process.env.GHOSTDEV_TELEGRAM_CLAUDE_BIN || 'claude';
const PERMISSION_MODE = process.env.GHOSTDEV_TELEGRAM_PERMISSION_MODE || '';
const MODEL = process.env.GHOSTDEV_TELEGRAM_MODEL || '';
const SYSTEM_PROMPT = process.env.GHOSTDEV_TELEGRAM_SYSTEM_PROMPT || '';
const TIMEOUT_MIN = parseInt(process.env.GHOSTDEV_TELEGRAM_TIMEOUT_MIN || '30', 10);
const DEFAULT_WORKDIR = process.env.GHOSTDEV_TELEGRAM_WORKDIR || os.homedir();
const STATE_FILE = process.env.GHOSTDEV_TELEGRAM_STATE || P.join(os.homedir(), '.ghostdev-telegram.json');
const LANG = (process.env.GHOSTDEV_TELEGRAM_LANG || 'en').toLowerCase().startsWith('es') ? 'es' : 'en';

const CHUNK = 4000;      // Telegram hard limit is 4096
const MAX_CHUNKS = 8;    // cap a single reply at ~32k chars
const MAX_OUT = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Fixed bot strings (Claude itself answers in whatever language you write)
// ---------------------------------------------------------------------------
const STR = {
  en: {
    ack: '🤔 Working…',
    working: (m) => `🤔 Still working… ${m} min`,
    queued: (n) => `⏳ Queued (#${n} in line).`,
    fresh: '🆕 New conversation.',
    stoppedNote: '🛑 Run aborted.',
    nothing: 'Nothing is running.',
    textOnly: 'I only understand text messages.',
    errPrefix: '❌ Claude run failed',
    timeout: (m) => `⏱ Timed out after ${m} min (/status, or raise GHOSTDEV_TELEGRAM_TIMEOUT_MIN).`,
    retrying: '♻️ Previous session expired — retrying with a fresh one…',
    badDir: (p) => `Not a directory: ${p}`,
    cwdSet: (p) => `📂 cwd set to ${p} (new conversation).`,
    truncated: (n) => `[… output truncated, ${n} more chunk(s) — see the terminal for the full text]`,
    stBusy: (s) => `state: busy (${s}s)`,
    stIdle: 'state: idle',
    unknownCmd: 'Unknown command. /help',
    help: [
      'ghostdev-telegram — Claude Code on this machine, from Telegram.',
      '',
      'Send any text → it runs in a Claude Code session (the conversation continues between messages).',
      '',
      '/new — start a fresh conversation',
      '/cwd <path> — set the working directory (also starts fresh)',
      '/stop — abort the current run and clear the queue',
      '/status — bridge status',
      '/help — this message'
    ].join('\n')
  },
  es: {
    ack: '🤔 Trabajando…',
    working: (m) => `🤔 Sigo en ello… ${m} min`,
    queued: (n) => `⏳ En cola (#${n}).`,
    fresh: '🆕 Conversación nueva.',
    stoppedNote: '🛑 Ejecución abortada.',
    nothing: 'No hay nada corriendo.',
    textOnly: 'Solo entiendo mensajes de texto.',
    errPrefix: '❌ Falló la ejecución de Claude',
    timeout: (m) => `⏱ Se agotó el tiempo (${m} min). /status, o sube GHOSTDEV_TELEGRAM_TIMEOUT_MIN.`,
    retrying: '♻️ La sesión anterior expiró — reintento con una nueva…',
    badDir: (p) => `No es un directorio: ${p}`,
    cwdSet: (p) => `📂 cwd cambiado a ${p} (conversación nueva).`,
    truncated: (n) => `[… salida truncada, ${n} bloque(s) más — el texto completo está en la terminal]`,
    stBusy: (s) => `estado: ocupado (${s}s)`,
    stIdle: 'estado: libre',
    unknownCmd: 'Comando desconocido. /help',
    help: [
      'ghostdev-telegram — Claude Code en esta máquina, desde Telegram.',
      '',
      'Mándame cualquier texto → se ejecuta en una sesión de Claude Code (la conversación continúa entre mensajes).',
      '',
      '/new — conversación nueva',
      '/cwd <ruta> — cambia el directorio de trabajo (también reinicia la conversación)',
      '/stop — aborta la ejecución en curso y vacía la cola',
      '/status — estado del puente',
      '/help — esta ayuda'
    ].join('\n')
  }
}[LANG];

function log(msg) { console.log(msg); }

// ---------------------------------------------------------------------------
// Persistent state: getUpdates offset + per-chat session id / workdir
// ---------------------------------------------------------------------------
let state = { offset: 0, chats: {} };
try { state = Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch (e) {}
function saveState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch (e) { log('state save failed: ' + e.message); }
}
function chatState(id) {
  if (!state.chats[id]) state.chats[id] = { sessionId: null, workdir: DEFAULT_WORKDIR };
  return state.chats[id];
}

// ---------------------------------------------------------------------------
// Telegram API (long polling; no webhook)
// ---------------------------------------------------------------------------
async function tg(method, payload, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 30000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
      signal: ctl.signal
    });
    const j = await res.json();
    if (!j.ok) throw new Error(`${method}: ${j.description || 'http ' + res.status}`);
    return j.result;
  } finally { clearTimeout(t); }
}

function chunks(text) {
  let s = String(text == null ? '' : text).trim() || '(empty)';
  const out = [];
  while (s.length > CHUNK) {
    let cut = s.lastIndexOf('\n', CHUNK);
    if (cut < CHUNK / 2) cut = CHUNK;
    out.push(s.slice(0, cut));
    s = s.slice(cut);
  }
  out.push(s);
  if (out.length > MAX_CHUNKS) {
    const dropped = out.length - MAX_CHUNKS;
    out.length = MAX_CHUNKS;
    out[MAX_CHUNKS - 1] += '\n\n' + STR.truncated(dropped);
  }
  return out;
}
async function sendText(chatId, text) {
  for (const c of chunks(text)) {
    await tg('sendMessage', { chat_id: chatId, text: c, disable_web_page_preview: true });
  }
}

// ---------------------------------------------------------------------------
// Claude runner — one run at a time, FIFO queue across chats
// ---------------------------------------------------------------------------
let current = null;   // { chatId, child, startedAt, ackId, stopped, timedOut }
const queue = [];     // { chatId, text, retried }

function childEnv() {
  const env = Object.assign({}, process.env);
  delete env.GHOSTDEV_TELEGRAM_TOKEN;   // the session must never see the bot token
  delete env.TELEGRAM_BOT_TOKEN;
  return env;
}

async function processQueue() {
  if (current || !queue.length) return;
  const job = queue.shift();
  const cs = chatState(job.chatId);
  const usedResume = !!cs.sessionId;
  current = { chatId: job.chatId, child: null, startedAt: Date.now(), ackId: null, stopped: false, timedOut: false };
  try {
    const m = await tg('sendMessage', { chat_id: job.chatId, text: STR.ack });
    current.ackId = m.message_id;
  } catch (e) {}

  const args = ['-p', job.text, '--output-format', 'json'];
  if (usedResume) args.push('--resume', cs.sessionId);
  if (PERMISSION_MODE) args.push('--permission-mode', PERMISSION_MODE);
  if (MODEL) args.push('--model', MODEL);
  if (SYSTEM_PROMPT) args.push('--append-system-prompt', SYSTEM_PROMPT);
  log(`run chat=${job.chatId} cwd=${cs.workdir} resume=${usedResume ? cs.sessionId.slice(0, 8) : '-'} prompt="${job.text.slice(0, 120)}"`);

  const child = spawn(CLAUDE_BIN, args, { cwd: cs.workdir, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  current.child = child;
  let out = '', err = '';
  child.stdout.on('data', (c) => { out += c; if (out.length > MAX_OUT) child.kill('SIGKILL'); });
  child.stderr.on('data', (c) => { err += c; });

  const typing = setInterval(() => tg('sendChatAction', { chat_id: job.chatId, action: 'typing' }).catch(() => {}), 5000);
  const progress = setInterval(() => {
    if (!current || !current.ackId) return;
    const min = Math.round((Date.now() - current.startedAt) / 60000);
    tg('editMessageText', { chat_id: job.chatId, message_id: current.ackId, text: STR.working(min) }).catch(() => {});
  }, 120000);
  const killer = setTimeout(() => {
    if (!current) return;
    current.timedOut = true;
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, 10000);
  }, TIMEOUT_MIN * 60 * 1000);

  let done = false;
  const finish = async (code, spawnErr) => {
    if (done) return;
    done = true;
    clearInterval(typing); clearInterval(progress); clearTimeout(killer);
    const cur = current;
    current = null;
    if (cur.ackId) tg('deleteMessage', { chat_id: job.chatId, message_id: cur.ackId }).catch(() => {});

    let reply, isErr = false;
    try {
      if (spawnErr) throw spawnErr;
      const j = JSON.parse(out);
      if (j.session_id) { cs.sessionId = j.session_id; saveState(); }
      isErr = !!j.is_error;
      reply = j.result || `(${j.subtype || 'no result'})`;
    } catch (e) {
      isErr = true;
      if (cur.timedOut) reply = STR.timeout(TIMEOUT_MIN);
      else if (cur.stopped) reply = STR.stoppedNote;
      else if (usedResume && !job.retried) {
        // stale/lost session — retry the same prompt once on a fresh one
        cs.sessionId = null; saveState();
        queue.unshift({ chatId: job.chatId, text: job.text, retried: true });
        log(`retry-fresh chat=${job.chatId} (resume failed: exit=${code})`);
        sendText(job.chatId, STR.retrying).catch(() => {});
        processQueue();
        return;
      }
      else reply = `${STR.errPrefix} (exit ${code})\n${(err || out || String(spawnErr || '')).trim().slice(-1500)}`;
    }
    log(`done chat=${job.chatId} exit=${code} ${Math.round((Date.now() - cur.startedAt) / 1000)}s err=${isErr}`);
    try { await sendText(job.chatId, reply); } catch (e) { log('send failed: ' + e.message); }
    processQueue();
  };
  child.on('close', (code) => finish(code, null));
  child.on('error', (e) => finish(-1, e));
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------
async function handleCommand(chatId, text) {
  const parts = text.trim().split(/\s+/);
  const cmd = (parts[0] || '').split('@')[0].toLowerCase();
  const arg = parts.slice(1).join(' ');
  const cs = chatState(chatId);
  switch (cmd) {
    case '/start':
    case '/help':
      return sendText(chatId, STR.help);
    case '/new':
      cs.sessionId = null; saveState();
      return sendText(chatId, STR.fresh);
    case '/cwd': {
      if (!arg) return sendText(chatId, `cwd: ${cs.workdir}`);
      const abs = P.resolve(cs.workdir, arg.replace(/^~(?=\/|$)/, os.homedir()));
      let st = null;
      try { st = fs.statSync(abs); } catch (e) {}
      if (!st || !st.isDirectory()) return sendText(chatId, STR.badDir(abs));
      cs.workdir = abs; cs.sessionId = null; saveState();
      return sendText(chatId, STR.cwdSet(abs));
    }
    case '/stop': {
      queue.length = 0;
      if (current && current.child) { current.stopped = true; current.child.kill('SIGTERM'); return; }
      return sendText(chatId, STR.nothing);
    }
    case '/status': {
      const busy = current ? STR.stBusy(Math.round((Date.now() - current.startedAt) / 1000)) : STR.stIdle;
      return sendText(chatId, [
        'ghostdev-telegram',
        busy,
        `queue: ${queue.length}`,
        `cwd: ${cs.workdir}`,
        `session: ${cs.sessionId ? cs.sessionId.slice(0, 8) : '(new)'}`,
        `permission-mode: ${PERMISSION_MODE || 'default'}`,
        MODEL ? `model: ${MODEL}` : '',
        `uptime: ${Math.round(process.uptime() / 60)} min`
      ].filter(Boolean).join('\n'));
    }
    default:
      return sendText(chatId, STR.unknownCmd);
  }
}

async function handleMessage(msg) {
  const chatId = String((msg.chat || {}).id || '');
  if (!CHAT_IDS.includes(chatId)) {
    const from = msg.from || {};
    log(`DENIED chat=${chatId} from=${from.username || from.id || '?'}`);
    return;
  }
  const text = msg.text;
  if (typeof text !== 'string' || !text.trim()) return sendText(chatId, STR.textOnly);
  if (text.trim().startsWith('/')) return handleCommand(chatId, text);
  queue.push({ chatId, text: text.trim(), retried: false });
  if (current) await sendText(chatId, STR.queued(queue.length)).catch(() => {});
  return processQueue();
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------
async function main() {
  if (!TOKEN) { console.error('GHOSTDEV_TELEGRAM_TOKEN (or TELEGRAM_BOT_TOKEN) is required'); process.exit(1); }
  if (!CHAT_IDS.length) { console.error('GHOSTDEV_TELEGRAM_CHAT_IDS (or TELEGRAM_CHAT_ID) is required'); process.exit(1); }
  let me;
  try { me = await tg('getMe'); } catch (e) { console.error('getMe failed: ' + e.message); process.exit(1); }
  await tg('deleteWebhook', {}).catch(() => {});   // long polling requires no webhook
  log(`ghostdev-telegram up as @${me.username} — allowlist: ${CHAT_IDS.join(',')} — cwd: ${DEFAULT_WORKDIR} — permission-mode: ${PERMISSION_MODE || 'default'} — lang: ${LANG}`);

  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset: state.offset, timeout: 50, allowed_updates: ['message'] }, 65000);
      for (const u of updates) {
        state.offset = u.update_id + 1;
        saveState();
        if (u.message) handleMessage(u.message).catch((e) => log('handle error: ' + e.message));
      }
    } catch (e) {
      const hint = /409|conflict/i.test(String(e.message)) ? ' (another process is polling this bot token)' : '';
      log('poll error: ' + e.message + hint + ' — retrying in 5s');
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
main();
