'use strict';
// Small helpers shared by the server modules.
const crypto = require('crypto');
const fsp = require('fs').promises;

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

module.exports = {
  sleep, cached, logLimited, withTimeout, createMutex, newId, truncate, firstLine, lastLine, readText, exists
};
