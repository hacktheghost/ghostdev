'use strict';
// Small helpers shared by the server modules.
const crypto = require('crypto');
const fs = require('fs');

const fsp = fs.promises;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Cache an async producer for `ttl` ms; concurrent callers share the in-flight promise.
function cached(ttl, produce) {
  let value, at = 0, pending = null, gen = 0;
  const get = () => {
    if (at && Date.now() - at < ttl) return Promise.resolve(value);
    if (!pending) {
      const g = gen;
      pending = Promise.resolve().then(produce).then((v) => {
        if (g === gen) { value = v; at = Date.now(); pending = null; }
        return v;
      }, (e) => { if (g === gen) pending = null; throw e; });
    }
    return pending;
  };
  get.invalidate = () => { gen++; at = 0; pending = null; };
  return get;
}

const lastLog = new Map();
function logLimited(tag, err) {
  if (Date.now() - (lastLog.get(tag) || 0) < 60000) return;
  lastLog.set(tag, Date.now());
  console.error(`[${tag}] ${(err && err.message) || err}`);
}

function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Returns `locked(key, task)`: tasks with the same key run one at a time, in order.
function createMutex() {
  const tails = new Map();
  return (key, task) => {
    const previous = tails.get(key) || Promise.resolve();
    const run = previous.then(() => task());
    const tail = run.catch(() => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

// 8 lowercase base36 characters.
const newId = () => crypto.randomInt(36 ** 8).toString(36).padStart(8, '0');

function truncate(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  return (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut) + '…';
}

const nonEmptyLines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
const firstLine = (text) => nonEmptyLines(text)[0] || '';
const lastLine = (text) => nonEmptyLines(text).pop() || '';

async function readText(path) {
  try { return await fsp.readFile(path, 'utf8'); } catch (e) { return ''; }
}
async function exists(path) {
  try { await fsp.lstat(path); return true; } catch (e) { return false; }
}

// Open a file for reading without following a symbolic link in its last component: ELOOP for
// a link. O_NOFOLLOW does that in one step where it exists. Windows has no such flag (the
// constant is undefined and a link would simply be followed), so the name is looked at first;
// a link put there between the look and the open is followed, which narrows the gap without
// closing it.
async function openNoFollow(file, { constants = fs.constants, lstat = fsp.lstat, open = fsp.open } = {}) {
  if (constants.O_NOFOLLOW) return open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  if ((await lstat(file)).isSymbolicLink()) throw Object.assign(new Error(`ELOOP: symbolic link not followed, open '${file}'`), { code: 'ELOOP' });
  return open(file, constants.O_RDONLY);
}

// On Windows a rename fails while another process (an antivirus, an indexer, a reader) has the
// file open, and works a moment later: up to ten more tries over about a second. One attempt
// elsewhere, where these errors mean what they say.
const RENAME_BUSY = ['EPERM', 'EBUSY', 'EACCES'];
const RENAME_WAITS = [10, 20, 40, 80, 100, 150, 150, 150, 150, 150];
async function renameRetry(from, to, { platform = process.platform, rename = fsp.rename, wait = sleep } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await rename(from, to); }
    catch (e) {
      if (platform !== 'win32' || !RENAME_BUSY.includes(e.code) || attempt >= RENAME_WAITS.length) throw e;
      await wait(RENAME_WAITS[attempt]);
    }
  }
}
// For the one writer that cannot wait (the last save of a stopping server): it blocks.
function renameRetrySync(from, to, { platform = process.platform, rename = fs.renameSync } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return rename(from, to); }
    catch (e) {
      if (platform !== 'win32' || !RENAME_BUSY.includes(e.code) || attempt >= RENAME_WAITS.length) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAITS[attempt]);
    }
  }
}

module.exports = {
  renameRetry, renameRetrySync,
  sleep, cached, logLimited, withTimeout, createMutex, newId, truncate, firstLine, lastLine, readText, exists, openNoFollow
};
