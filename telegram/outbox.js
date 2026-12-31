'use strict';
// Agent-to-human outbox watcher for ghostdev-telegram.
// Self-contained (no imports from server/): ghostdev-telegram is installed on its own.
// Every directory, request, result and attachment path is checked without following symlinks
// (SEC-05 pattern) and re-verified against the bot's own configured filesRoot and the folders the server allows
// beside it, which it keeps in <stateDir>/roots/roots.json (server/lib/roots.js).
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');

const OUTBOX_DIR = 'telegram-outbox';
const HEARTBEAT_FILE = 'bot.json';
const HEARTBEAT_MS = 15 * 1000;
const POLL_MS = 1000;
const ENTRY_TTL_MS = 60 * 60 * 1000;
const MAX_REQ_BYTES = 64 * 1024;
const MAX_TEXT = 4000;
const MAX_FILES = 5;
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;      // Telegram Bot API limit for sendPhoto
const HARD_MAX_FILE_BYTES = 50 * 1024 * 1024;  // Telegram Bot API limit for sendDocument
const REQ_RE = /^([a-z0-9]{8,24})\.req\.json$/;
const PROC_RE = /^([a-z0-9]{8,24})\.proc\.json$/;
const PRUNE_RE = /^[a-z0-9]{8,24}\.(req|proc|res)\.json$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

// Formats Telegram accepts as compressed photos via sendPhoto.
const PHOTO_EXTS = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp'
};

const DOC_TYPES = Object.assign({
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.zip': 'application/zip'
}, PHOTO_EXTS);

// Private chats in Telegram always have positive numeric IDs; groups/channels are negative.
const privateChatIds = (chatIds) => (Array.isArray(chatIds) ? chatIds : [])
  .map((id) => String(id))
  .filter((id) => /^[1-9]\d*$/.test(id));

function normInside(p, win) {
  let s = String(p);
  if (win) {
    s = s.replace(/\//g, '\\');
    if (/^\\\\\?\\unc\\/i.test(s)) s = '\\\\' + s.slice(8);
    else if (/^\\\\\?\\[a-z]:/i.test(s)) s = s.slice(4);
    s = P.win32.normalize(s).toLowerCase();
    return s.length > 1 && !/^[a-z]:\\$/.test(s) && !/^\\+$/.test(s) ? s.replace(/\\+$/, '') : s;
  }
  s = P.posix.normalize(s);
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

function inside(root, abs) {
  const win = process.platform === 'win32';
  const sep = win ? '\\' : P.sep;
  root = normInside(root, win);
  abs = normInside(abs, win);
  return abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep);
}

function realpathSoft(path) {
  let cur = P.resolve(path);
  const missing = [];
  while (!fs.existsSync(cur) && cur !== P.dirname(cur)) {
    missing.unshift(P.basename(cur));
    cur = P.dirname(cur);
  }
  try { cur = fs.realpathSync(cur); } catch (e) { /* keep unresolved */ }
  return P.join(cur, ...missing);
}

function ensureRealDir(dir) {
  let lst = null;
  try { lst = fs.lstatSync(dir); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!lst) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    lst = fs.lstatSync(dir);
  }
  if (!lst.isDirectory()) {
    throw new Error(`${P.basename(dir)} is a link or not a directory`);
  }
  try { fs.chmodSync(dir, 0o700); } catch (e) { /* best effort */ }
  return dir;
}

// Read a regular, non-symlink file bounded by maxBytes without TOCTOU on the final component.
function openRegularRead(file, maxBytes) {
  const lst = fs.lstatSync(file);
  if (!lst.isFile()) throw new Error('not a regular file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > maxBytes) throw new Error('file exceeds size limit');
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(64 * 1024, Math.max(1, st.size || 1)));
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) throw new Error('file exceeds size limit');
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { data: Buffer.concat(chunks, total), size: total };
  } finally {
    fs.closeSync(fd);
  }
}

// Atomic JSON write via an exclusive temp file; rename replaces any pre-planted symlink instead of following it.
function writeAtomicJson(dir, name, obj) {
  ensureRealDir(dir);
  const tmp = P.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const text = JSON.stringify(obj);
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, P.join(dir, name));
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd); } catch (_) {}
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function pruneOutbox(dir, now = Date.now(), ttlMs = ENTRY_TTL_MS) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return; }
  for (const name of names) {
    if (!PRUNE_RE.test(name)) continue;
    const full = P.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isFile() && now - st.mtimeMs > ttlMs) fs.unlinkSync(full);
    } catch (e) { /* removed meanwhile */ }
  }
}

// The folders allowed beside the files root: the server's own list, never the request's word.
function extraRoots(stateDir) {
  if (!stateDir) return [];
  try {
    const data = JSON.parse(openRegularRead(P.join(realpathSoft(stateDir), 'roots', 'roots.json'), MAX_REQ_BYTES).data.toString('utf8'));
    return [...(data.user || []).map((r) => r.path), ...(data.config || [])].filter((p) => typeof p === 'string' && P.isAbsolute(p) && P.dirname(p) !== p);
  } catch (e) { return []; }
}

// Independently re-verify every attachment path against the bot's own trusted roots.
// Never trusts any root from the request JSON; refuses symlinks, protected state paths, and oversized files.
function readVerifiedFile(filePath, { filesRoot, stateDir, stateFile, maxFileBytes }) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !P.isAbsolute(filePath)) {
    throw new Error('attachment path must be an absolute path');
  }
  let lst;
  try { lst = fs.lstatSync(filePath); }
  catch (e) { throw new Error(`file not found: ${P.basename(filePath)}`); }
  if (!lst.isFile()) {
    throw new Error(`refused non-regular file or symlink: ${P.basename(filePath)}`);
  }
  const real = fs.realpathSync(filePath);
  const rootReal = realpathSoft(filesRoot);
  if (!inside(rootReal, real) && !extraRoots(stateDir).some((root) => inside(root, real))) {
    throw new Error(`file is outside allowed root: ${P.basename(filePath)}`);
  }
  if (stateDir) {
    const stateReal = realpathSoft(stateDir);
    for (const blocked of [P.join(stateReal, 'run'), P.join(stateReal, 'roots'), P.join(stateReal, OUTBOX_DIR), P.join(stateReal, 'state.json')]) {
      if (inside(blocked, real)) throw new Error(`file is inside a protected state path: ${P.basename(filePath)}`);
    }
  }
  if (stateFile && real === realpathSoft(stateFile)) {
    throw new Error('refused bot state file');
  }
  const cap = Math.min(maxFileBytes || HARD_MAX_FILE_BYTES, HARD_MAX_FILE_BYTES);
  const { data, size } = openRegularRead(real, cap);
  if (size === 0) throw new Error(`file is empty: ${P.basename(real)}`);
  return { path: real, name: P.basename(real), data, size };
}

function createOutboxWatcher({ cfg, api, sendHtml, sendText, toHtml, escapeHtml, log, photoMaxBytes = PHOTO_MAX_BYTES, pollMs = POLL_MS, heartbeatMs = HEARTBEAT_MS }) {
  const outboxDir = cfg.outboxDir || P.join(cfg.stateDir, OUTBOX_DIR);
  const photoLimit = Math.min(photoMaxBytes, PHOTO_MAX_BYTES);
  const startedAt = Date.now();
  let botName = '';
  let watcher = null;
  let pollTimer = null;
  let hbTimer = null;
  let running = null;
  let rerun = false;
  let stopped = false;

  function writeHeartbeat() {
    if (!cfg.agentNotify || stopped) return;
    try {
      writeAtomicJson(outboxDir, HEARTBEAT_FILE, {
        pid: process.pid,
        startedAt,
        updatedAt: Date.now(),
        bot: botName,
        privateChats: privateChatIds(cfg.chatIds).length,
        agentNotify: true
      });
    } catch (e) {
      log(`outbox heartbeat failed: ${e.message}`);
    }
  }

  function removeHeartbeat() {
    const file = P.join(outboxDir, HEARTBEAT_FILE);
    try {
      if (!fs.lstatSync(outboxDir).isDirectory()) return;
      const st = fs.lstatSync(file);
      if (st.isFile()) fs.unlinkSync(file);
    } catch (e) { /* already gone */ }
  }

  function writeResult(id, workspaceId, result) {
    writeAtomicJson(outboxDir, `${id}.res.json`, Object.assign({
      id,
      workspaceId: typeof workspaceId === 'string' ? workspaceId : null,
      finishedAt: Date.now()
    }, result));
  }

  function unlinkRegular(file) {
    try {
      const st = fs.lstatSync(file);
      if (st.isFile()) fs.unlinkSync(file);
    } catch (e) { /* already gone */ }
  }

  // Mark any leftover .proc.json from a previous crash as failed rather than sending it twice.
  function recoverInFlight() {
    let names;
    try {
      ensureRealDir(outboxDir);
      names = fs.readdirSync(outboxDir);
    } catch (e) { return; }
    for (const name of names) {
      const m = PROC_RE.exec(name);
      if (!m) continue;
      const id = m[1];
      const procPath = P.join(outboxDir, name);
      try {
        if (!fs.lstatSync(procPath).isFile()) continue;
        let wsId = null;
        try {
          const parsed = JSON.parse(openRegularRead(procPath, MAX_REQ_BYTES).data.toString('utf8'));
          if (parsed && typeof parsed.workspaceId === 'string') wsId = parsed.workspaceId;
        } catch (e) { /* corrupt */ }
        writeResult(id, wsId, { status: 'failed', sentTo: 0, sent: [], error: 'the Telegram service restarted while sending' });
        unlinkRegular(procPath);
      } catch (e) {
        log(`outbox recovery error for ${name}: ${e.message}`);
      }
    }
  }

  async function sendFileOnce(chatId, file, kind, captionHtml, captionPlain) {
    const ext = P.extname(file.name).toLowerCase();
    const mime = DOC_TYPES[ext] || 'application/octet-stream';
    const buildForm = (asKind, caption, parseMode) => {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      if (caption) {
        form.append('caption', caption);
        if (parseMode) form.append('parse_mode', parseMode);
      }
      form.append(asKind === 'photo' ? 'photo' : 'document', new Blob([file.data], { type: mime }), file.name);
      return form;
    };

    const call = async (asKind) => {
      const method = asKind === 'photo' ? 'sendPhoto' : 'sendDocument';
      if (!captionHtml) {
        await api(method, buildForm(asKind, null, null), { timeoutMs: 120000 });
        return asKind;
      }
      try {
        await api(method, buildForm(asKind, captionHtml, 'HTML'), { timeoutMs: 120000 });
        return asKind;
      } catch (e) {
        if (e.code === 400 && /entit|parse|caption/i.test(e.message)) {
          await api(method, buildForm(asKind, captionPlain.slice(0, 1024), null), { timeoutMs: 120000 });
          return asKind;
        }
        throw e;
      }
    };

    if (kind === 'photo') {
      try {
        return await call('photo');
      } catch (e) {
        // Dimensions, aspect ratio, or corrupt image rejected by sendPhoto: retry as a document.
        if (e.code === 400 && /photo|image|dimension|size|process/i.test(e.message)) {
          return await call('document');
        }
        throw e;
      }
    }
    return call('document');
  }

  async function deliverRequest(id, req) {
    const targets = privateChatIds(cfg.chatIds);
    if (!targets.length) {
      return { status: 'failed', sentTo: 0, sent: [], error: 'no allowed private chats configured (group chats are skipped)' };
    }

    const text = typeof req.text === 'string' ? req.text.trim() : '';
    if (Array.from(text).length > MAX_TEXT) {
      return { status: 'failed', sentTo: 0, sent: [], error: `text exceeds ${MAX_TEXT} characters` };
    }
    const rawFiles = Array.isArray(req.files) ? req.files : [];
    if (rawFiles.length > MAX_FILES) {
      return { status: 'failed', sentTo: 0, sent: [], error: `too many files (max ${MAX_FILES})` };
    }
    if (!text && !rawFiles.length) {
      return { status: 'failed', sentTo: 0, sent: [], error: 'notification has neither text nor files' };
    }

    // Re-check and read every file before sending anything so a refused file leaves nothing half-sent.
    const verified = [];
    for (const entry of rawFiles) {
      const filePath = typeof entry === 'string' ? entry : (entry && typeof entry.path === 'string' ? entry.path : '');
      try {
        const f = readVerifiedFile(filePath, {
          filesRoot: cfg.filesRoot,
          stateDir: cfg.stateDir,
          stateFile: cfg.stateFile,
          maxFileBytes: cfg.maxFileBytes
        });
        const ext = P.extname(f.name).toLowerCase();
        const kind = PHOTO_EXTS[ext] && f.size <= photoLimit ? 'photo' : 'document';
        verified.push(Object.assign(f, { kind }));
      } catch (e) {
        return { status: 'failed', sentTo: 0, sent: [], error: e.message };
      }
    }

    const label = [req.projectName, req.workspaceName].filter((s) => typeof s === 'string' && s.trim()).join(' / ')
      || (typeof req.workspaceId === 'string' && req.workspaceId) || 'ghostdev';
    const plainHeader = `[${label}]`;
    const htmlHeader = `<b>[${escapeHtml(label)}]</b>`;
    const fullPlain = text ? `${plainHeader}\n${text}` : plainHeader;
    const fullHtml = text ? `${htmlHeader}\n${toHtml(text)}` : htmlHeader;

    let sentTo = 0;
    const errors = [];
    let sentSummary = [];

    for (const chatId of targets) {
      try {
        const deliveredFiles = [];
        if (!verified.length) {
          if (fullHtml.length <= 4096) await sendHtml(chatId, fullHtml, fullPlain);
          else await sendText(chatId, fullPlain);
        } else if (verified.length === 1 && fullHtml.length <= 1024 && fullPlain.length <= 1024) {
          const actualKind = await sendFileOnce(chatId, verified[0], verified[0].kind, fullHtml, fullPlain);
          deliveredFiles.push({ name: verified[0].name, kind: actualKind, size: verified[0].size });
        } else {
          if (fullHtml.length <= 4096) await sendHtml(chatId, fullHtml, fullPlain);
          else await sendText(chatId, fullPlain);
          for (const file of verified) {
            const actualKind = await sendFileOnce(chatId, file, file.kind, null, null);
            deliveredFiles.push({ name: file.name, kind: actualKind, size: file.size });
          }
        }
        sentTo++;
        if (!sentSummary.length) sentSummary = deliveredFiles;
      } catch (e) {
        errors.push(`chat ${chatId}: ${e.message}`);
        log(`outbox send failed id=${id} chat=${chatId}: ${e.message}`);
      }
    }

    if (sentTo === 0) {
      return { status: 'failed', sentTo: 0, sent: [], error: errors.join('; ') || 'failed to send to Telegram' };
    }
    const result = { status: 'sent', sentTo, sent: sentSummary, error: null };
    if (errors.length) result.warning = errors.join('; ');
    log(`outbox sent id=${id} chats=${sentTo} files=${sentSummary.length}`);
    return result;
  }

  async function processOne(name) {
    const m = REQ_RE.exec(name);
    if (!m) return;
    const id = m[1];
    const reqPath = P.join(outboxDir, name);
    const procPath = P.join(outboxDir, `${id}.proc.json`);

    let lst;
    try { lst = fs.lstatSync(reqPath); }
    catch (e) { return; }
    if (!lst.isFile()) {
      log(`outbox refused non-regular request entry: ${name}`);
      return;
    }

    // Claim the request atomically so concurrent scans never send it twice.
    try { fs.renameSync(reqPath, procPath); }
    catch (e) { return; }

    let req = null;
    try {
      const raw = openRegularRead(procPath, MAX_REQ_BYTES).data.toString('utf8');
      req = JSON.parse(raw);
      if (!req || typeof req !== 'object' || Array.isArray(req)) throw new Error('invalid request payload');
    } catch (e) {
      writeResult(id, null, { status: 'failed', sentTo: 0, sent: [], error: `invalid outbox request: ${e.message}` });
      unlinkRegular(procPath);
      return;
    }

    try {
      const result = await deliverRequest(id, req);
      writeResult(id, req.workspaceId, result);
    } catch (e) {
      log(`outbox delivery error id=${id}: ${e.message}`);
      writeResult(id, req.workspaceId, { status: 'failed', sentTo: 0, sent: [], error: e.message });
    } finally {
      unlinkRegular(procPath);
    }
  }

  async function processOnce() {
    if (!cfg.agentNotify) return;
    let dirOk = false;
    try {
      const lst = fs.lstatSync(outboxDir);
      dirOk = lst.isDirectory();
    } catch (e) {
      if (e.code === 'ENOENT') return;
      log(`outbox stat failed: ${e.message}`);
      return;
    }
    if (!dirOk) {
      log('outbox refused: path is a link or not a directory');
      return;
    }

    pruneOutbox(outboxDir);
    let names;
    try { names = fs.readdirSync(outboxDir).filter((n) => REQ_RE.test(n)).sort(); }
    catch (e) { return; }
    for (const name of names) {
      if (stopped) break;
      await processOne(name);
    }
  }

  function drain() {
    if (stopped || !cfg.agentNotify) return Promise.resolve();
    if (running) { rerun = true; return running; }
    running = (async () => {
      do {
        rerun = false;
        await processOnce().catch((e) => log(`outbox error: ${e.message}`));
      } while (rerun && !stopped);
    })().finally(() => { running = null; });
    return running;
  }

  function start(name = '') {
    botName = name;
    if (!cfg.agentNotify) return;
    try {
      ensureRealDir(outboxDir);
    } catch (e) {
      log(`outbox disabled: ${e.message}`);
      return;
    }
    recoverInFlight();
    writeHeartbeat();
    hbTimer = setInterval(writeHeartbeat, heartbeatMs);
    if (hbTimer.unref) hbTimer.unref();
    try {
      watcher = fs.watch(outboxDir, (ev, filename) => {
        if (!filename || REQ_RE.test(String(filename))) drain();
      });
      watcher.on('error', (e) => log(`outbox watch error: ${e.message}`));
    } catch (e) {
      log(`outbox fs.watch unavailable (${e.message}), relying on polling`);
    }
    pollTimer = setInterval(() => drain(), pollMs);
    if (pollTimer.unref) pollTimer.unref();
    drain();
  }

  async function stop() {
    stopped = true;
    clearInterval(hbTimer);
    clearInterval(pollTimer);
    if (watcher) { try { watcher.close(); } catch (e) {} watcher = null; }
    if (running) await running;
    removeHeartbeat();
  }

  return { start, stop, drain, processOnce, writeHeartbeat };
}

module.exports = {
  OUTBOX_DIR, HEARTBEAT_FILE, HEARTBEAT_MS, POLL_MS, ENTRY_TTL_MS, MAX_REQ_BYTES, MAX_TEXT, MAX_FILES,
  PHOTO_MAX_BYTES, HARD_MAX_FILE_BYTES, PHOTO_EXTS,
  privateChatIds, inside, realpathSoft, ensureRealDir, openRegularRead, writeAtomicJson, pruneOutbox,
  readVerifiedFile, createOutboxWatcher
};
