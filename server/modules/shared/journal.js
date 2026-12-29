'use strict';
// Bounded lists of records kept on disk, one JSON-lines file per key. A record written again
// under the same id replaces the earlier one. A file is read on first use and rewritten once it
// holds much more than what is kept.
const fsp = require('fs').promises;
const { renameRetry } = require('../../lib/util');
const P = require('path');
const crypto = require('crypto');

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

async function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fsp.writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
    await renameRetry(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

// keep: records per key; maxAgeMs: older ones (by `at`) go; group: { field, max } also caps the
// records sharing a field value; repair(records) may adjust what was read back.
function createJournal(dir, { keep = 1000, maxAgeMs = 0, group = null, repair = null } = {}) {
  const logs = new Map(); // key -> Promise of its log
  const file = (key) => {
    if (!KEY_RE.test(key)) throw new Error(`invalid journal key ${key}`);
    return P.join(dir, `${key}.jsonl`);
  };

  function createLog(path, items, lines) {
    let chain = Promise.resolve();
    let pending = []; // serialised records not yet appended
    let closed = false;
    const counts = new Map();
    const groupOf = (record) => (group ? record[group.field] : undefined);
    for (const record of items) counts.set(groupOf(record), (counts.get(groupOf(record)) || 0) + 1);
    const forget = (record) => counts.set(groupOf(record), counts.get(groupOf(record)) - 1);

    function trim(now = Date.now()) {
      const limit = maxAgeMs ? now - maxAgeMs : -Infinity;
      while (items.length && (items.length > keep || items[0].at < limit)) forget(items.shift());
    }
    function trimGroup(value) {
      if (!group) return;
      for (let i = 0; i < items.length && counts.get(value) > group.max; i++) {
        if (groupOf(items[i]) !== value) continue;
        forget(items[i]);
        items.splice(i--, 1);
      }
    }
    trim();
    for (const value of [...counts.keys()]) trimGroup(value);

    const queue = (task) => {
      chain = chain.then(task).catch((e) => { if (!closed) console.error(`[journal] ${path}: ${e.message}`); });
      return chain;
    };
    function append() {
      const text = pending.join('');
      pending = [];
      if (!text || closed) return;
      return fsp.mkdir(dir, { recursive: true, mode: 0o700 }).then(() => fsp.appendFile(path, text, { mode: 0o600 }));
    }
    function compact() {
      lines = items.length;
      pending = [];
      const text = items.map((r) => `${JSON.stringify(r)}\n`).join('');
      queue(() => (closed ? null : fsp.mkdir(dir, { recursive: true, mode: 0o700 }).then(() => writeAtomic(path, text))));
    }

    // Updates usually concern recent records: look from the end.
    const indexOf = (id) => {
      for (let i = items.length - 1; i >= 0; i--) if (items[i].id === id) return i;
      return -1;
    };

    return {
      items, // oldest first; read only
      get(id) {
        const i = indexOf(id);
        return i < 0 ? null : items[i];
      },
      put(record) {
        const i = indexOf(record.id);
        if (i >= 0) items[i] = record;
        else {
          items.push(record);
          counts.set(groupOf(record), (counts.get(groupOf(record)) || 0) + 1);
          trimGroup(groupOf(record));
          trim();
        }
        if (++lines > items.length * 1.5 + 200) return compact();
        if (!pending.length) queue(append);
        pending.push(`${JSON.stringify(record)}\n`);
      },
      prune: trim,
      flush: () => chain,
      close() { closed = true; }
    };
  }

  async function read(key) {
    const path = file(key);
    let text = '';
    try { text = await fsp.readFile(path, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const records = new Map();
    let lines = 0;
    for (const line of text.split('\n')) {
      if (!line) continue;
      lines++;
      try {
        const record = JSON.parse(line);
        if (record && typeof record.id === 'string') records.set(record.id, record);
      } catch (e) { /* a torn last write */ }
    }
    const items = [...records.values()];
    if (repair) repair(items);
    return createLog(path, items, lines);
  }

  return {
    open(key) {
      let log = logs.get(key);
      if (!log) {
        log = read(key);
        logs.set(key, log);
        log.catch(() => { if (logs.get(key) === log) logs.delete(key); });
      }
      return log;
    },
    // Keys that have a file or are in use.
    async keys() {
      let names = [];
      try { names = await fsp.readdir(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const found = names.filter((n) => n.endsWith('.jsonl')).map((n) => n.slice(0, -6)).filter((n) => KEY_RE.test(n));
      return [...new Set([...found, ...logs.keys()])];
    },
    async drop(key) {
      const log = logs.get(key);
      logs.delete(key);
      if (log) {
        const opened = await log.catch(() => null);
        if (opened) {
          opened.close();
          await opened.flush();
        }
      }
      await fsp.rm(file(key), { force: true });
    },
    async flush() {
      await Promise.all([...logs.values()].map((log) => log.then((l) => l.flush()).catch(() => {})));
    }
  };
}

module.exports = { createJournal, writeAtomic };
