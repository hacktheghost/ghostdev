'use strict';
// File-backed outbox between the ghostdev server and ghostdev-telegram.
// Lives in <stateDir>/telegram-outbox (mode 0700). Every read and write refuses symlinks so a
// hostile agent session cannot redirect writes or trick either process into reading arbitrary files.
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { HttpError } = require('../../lib/http');
const { renameRetry } = require('../../lib/util');

const fsp = fs.promises;

const OUTBOX_DIR = 'telegram-outbox';
const HEARTBEAT_FILE = 'bot.json';
const HEARTBEAT_STALE_MS = 45 * 1000;
const ENTRY_TTL_MS = 60 * 60 * 1000;
const MAX_JSON_BYTES = 64 * 1024;
const ID_RE = /^[a-z0-9]{8,24}$/;
const ENTRY_RE = /^[a-z0-9]{8,24}\.(req|proc|res)\.json$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const outboxPath = (stateDir) => P.join(stateDir, OUTBOX_DIR);
const newRequestId = () => crypto.randomBytes(8).toString('hex');

async function ensureOutboxDir(stateDir) {
  const dir = outboxPath(stateDir);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fsp.lstat(dir);
  if (!st.isDirectory()) {
    throw new HttpError(500, 'telegram outbox path is not a directory', { code: 'notify.outboxInvalid', params: {} });
  }
  await fsp.chmod(dir, 0o700).catch(() => {});
  return dir;
}

// Read a regular, non-symlink JSON file bounded by maxBytes. Returns null when missing.
async function readSafeJson(file, maxBytes = MAX_JSON_BYTES) {
  let lst;
  try { lst = await fsp.lstat(file); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!lst.isFile()) return null;
  let handle;
  try {
    handle = await fsp.open(file, fs.constants.O_RDONLY | NOFOLLOW);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ELOOP') return null;
    throw e;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    const raw = await handle.readFile('utf8');
    if (Buffer.byteLength(raw) > maxBytes) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    return null;
  } finally {
    await handle.close();
  }
}

// Atomic write via an exclusive temp file so a pre-planted symlink at `name` is replaced, never followed.
async function writeAtomicJson(dir, name, obj) {
  const tmp = P.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const text = JSON.stringify(obj);
  try {
    const handle = await fsp.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameRetry(tmp, P.join(dir, name));
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

// Remove only regular outbox files past their TTL; never follow or remove symlinks or other files.
async function pruneOutbox(dir, now = Date.now(), ttlMs = ENTRY_TTL_MS) {
  let names;
  try { names = await fsp.readdir(dir); } catch (e) { return; }
  for (const name of names) {
    if (!ENTRY_RE.test(name)) continue;
    const full = P.join(dir, name);
    try {
      const st = await fsp.lstat(full);
      if (st.isFile() && now - st.mtimeMs > ttlMs) await fsp.unlink(full);
    } catch (e) { /* removed meanwhile */ }
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

async function botStatus(stateDir, { now = Date.now(), staleMs = HEARTBEAT_STALE_MS, checkPid = true } = {}) {
  const dir = outboxPath(stateDir);
  let lst;
  try { lst = await fsp.lstat(dir); } catch (e) { return { running: false, reason: 'not_running' }; }
  if (!lst.isDirectory()) return { running: false, reason: 'invalid' };
  const hb = await readSafeJson(P.join(dir, HEARTBEAT_FILE));
  if (!hb || typeof hb.updatedAt !== 'number') return { running: false, reason: 'not_running' };
  if (hb.agentNotify === false) return { running: false, reason: 'disabled' };
  if (now - hb.updatedAt > staleMs) return { running: false, reason: 'stale' };
  if (checkPid && !pidAlive(hb.pid)) return { running: false, reason: 'stale' };
  return {
    running: true,
    pid: hb.pid,
    bot: typeof hb.bot === 'string' ? hb.bot : '',
    privateChats: Number.isInteger(hb.privateChats) ? hb.privateChats : 0,
    updatedAt: hb.updatedAt
  };
}

async function writeRequest(stateDir, request, { now = Date.now(), ttlMs = ENTRY_TTL_MS } = {}) {
  if (!request || !ID_RE.test(String(request.id || ''))) {
    throw new HttpError(500, 'invalid notification id', { code: 'notify.badId', params: {} });
  }
  const dir = await ensureOutboxDir(stateDir);
  await pruneOutbox(dir, now, ttlMs);
  const name = `${request.id}.req.json`;
  await writeAtomicJson(dir, name, request);
  return { dir, path: P.join(dir, name) };
}

async function readResult(stateDir, id) {
  if (!ID_RE.test(String(id || ''))) return null;
  const dir = outboxPath(stateDir);
  let lst;
  try { lst = await fsp.lstat(dir); } catch (e) { return null; }
  if (!lst.isDirectory()) return null;

  const res = await readSafeJson(P.join(dir, `${id}.res.json`));
  if (res && (res.status === 'sent' || res.status === 'failed')) {
    return {
      id,
      workspaceId: typeof res.workspaceId === 'string' ? res.workspaceId : null,
      status: res.status,
      sentTo: Number.isInteger(res.sentTo) ? res.sentTo : 0,
      sent: Array.isArray(res.sent) ? res.sent : [],
      error: typeof res.error === 'string' ? res.error : null,
      warning: typeof res.warning === 'string' ? res.warning : null,
      finishedAt: typeof res.finishedAt === 'number' ? res.finishedAt : null
    };
  }

  for (const suffix of ['proc', 'req']) {
    try {
      const st = await fsp.lstat(P.join(dir, `${id}.${suffix}.json`));
      if (st.isFile()) return { id, status: 'pending' };
    } catch (e) { /* absent */ }
  }
  return null;
}

module.exports = {
  OUTBOX_DIR, HEARTBEAT_FILE, HEARTBEAT_STALE_MS, ENTRY_TTL_MS, MAX_JSON_BYTES, ID_RE, ENTRY_RE,
  outboxPath, newRequestId, ensureOutboxDir, readSafeJson, writeAtomicJson, pruneOutbox, botStatus, writeRequest, readResult
};
