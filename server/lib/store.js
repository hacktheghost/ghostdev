'use strict';
// Persistent state: state.json (namespaced, atomic, debounced) and events.jsonl (capped log).
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { renameRetry, renameRetrySync } = require('./util');

const fsp = fs.promises;
const SCHEMA = 1;
const MIGRATIONS = {}; // MIGRATIONS[n] upgrades the data object from schema n to n + 1

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const tmpName = (file) => `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

async function writeAtomic(file, text) {
  const tmp = tmpName(file);
  try {
    const handle = await fsp.open(tmp, 'wx', 0o600);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await renameRetry(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

// Keep a copy of a file we cannot use as it is, then report where it went.
function setAside(file, label) {
  const copy = `${file}.${label}-${Date.now()}`;
  fs.copyFileSync(file, copy);
  return copy;
}

function load(file, schema, migrations) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  let doc;
  try {
    doc = JSON.parse(text);
    if (!isObject(doc) || !Number.isInteger(doc.version) || !isObject(doc.data)) throw new Error('unexpected layout');
  } catch (e) {
    const copy = setAside(file, 'corrupt');
    console.error(`[store] ${file} is unreadable (${e.message}); kept as ${copy}, starting empty`);
    return {};
  }
  let { version, data } = doc;
  if (version > schema) {
    console.error(`[store] ${file} was written by a newer ghostdev; copy kept as ${setAside(file, `v${version}`)}`);
  } else if (version < schema) {
    setAside(file, `v${version}`);
    for (; version < schema; version++) data = (migrations[version] ? migrations[version](data) : data) || data;
  }
  return data;
}

function createStore(dir, { schema = SCHEMA, migrations = MIGRATIONS, delay = 150 } = {}) {
  ensureDir(dir);
  const file = P.join(dir, 'state.json');
  const data = new Map(Object.entries(load(file, schema, migrations)));
  let dirty = false, timer = null, writing = null, closed = false;

  const serialize = () => JSON.stringify({ version: schema, data: Object.fromEntries(data) });
  const schedule = () => {
    if (closed) return;
    dirty = true;
    if (!timer) timer = setTimeout(write, delay).unref();
  };
  function write() {
    clearTimeout(timer);
    timer = null;
    if (writing) return writing.then(() => (dirty ? write() : undefined));
    dirty = false;
    writing = writeAtomic(file, serialize())
      .catch((e) => { console.error(`[store] cannot write ${file}: ${e.message}`); dirty = true; })
      .finally(() => { writing = null; });
    return writing;
  }

  const get = (key) => structuredClone(data.get(String(key)));
  const set = (key, value) => {
    if (value === undefined) data.delete(String(key));
    else data.set(String(key), structuredClone(value));
    schedule();
  };
  // `fn` gets a copy; its return value (or the mutated copy) replaces the stored one.
  const update = (key, fn) => {
    const draft = get(key);
    const next = fn(draft);
    set(key, next === undefined ? draft : next);
    return get(key);
  };

  async function flush() {
    for (let attempt = 0; attempt < 3 && (dirty || writing); attempt++) await (writing || write());
  }

  return {
    file,
    get,
    set,
    update,
    flush,
    // The last write. Whatever still runs changes the copy in memory only: the file may
    // belong to the next server by then.
    async close() {
      await flush();
      closed = true;
      clearTimeout(timer);
    },
    flushSync() {
      if (!dirty || closed) return;
      const tmp = tmpName(file);
      fs.writeFileSync(tmp, serialize(), { mode: 0o600 });
      renameRetrySync(tmp, file);
      dirty = false;
    }
  };
}

// Append-only JSON lines, trimmed to the newest `keep` entries.
function createEventLog(dir, { keep = 5000 } = {}) {
  ensureDir(dir);
  const file = P.join(dir, 'events.jsonl');
  let entries = [], lines = 0;
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      lines++;
      try { entries.push(JSON.parse(line)); } catch (e) { /* torn last write */ }
    }
  } catch (e) { if (e.code !== 'ENOENT') console.error(`[events] ${e.message}`); }
  entries = entries.slice(-keep);
  let chain = Promise.resolve();
  const queue = (task) => { chain = chain.then(task).catch((e) => console.error(`[events] ${e.message}`)); return chain; };

  return {
    file,
    append(entry) {
      entries.push(entry);
      if (entries.length > keep) entries.splice(0, entries.length - keep);
      const compact = ++lines > keep * 1.2;
      if (compact) lines = entries.length;
      return queue(() => (compact
        ? writeAtomic(file, entries.map((e) => JSON.stringify(e) + '\n').join(''))
        : fsp.appendFile(file, JSON.stringify(entry) + '\n', { mode: 0o600 })));
    },
    since: (ts, limit) => entries.filter((e) => e.ts > ts).slice(-limit),
    flush: () => chain
  };
}

module.exports = { createStore, createEventLog, SCHEMA };
