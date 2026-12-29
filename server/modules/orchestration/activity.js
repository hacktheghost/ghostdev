'use strict';
// What really happened in each mission: one JSON line per fact, appended to
// <stateDir>/crews/<mission>.jsonl. `seq` orders the entries of a mission.
const fs = require('fs');
const P = require('path');
const { renameRetrySync } = require('../../lib/util');

const KEEP = 2000;
const SLACK = 500;
const NOISE = new Set(['tool', 'member-state']); // the first to go when a log grows too long
const PAGE = 200;
const MAX_PAGE = 1000;

function createActivity(app) {
  const dir = P.join(app.cfg.stateDir, 'crews');
  const logs = new Map(); // mission -> { entries, next, torn }
  let stopped = false;
  const file = (mission) => P.join(dir, `${mission}.jsonl`);
  const report = (e) => console.error(`[crews] activity log: ${e.message}`);
  const lines = (entries) => entries.map((e) => JSON.stringify(e) + '\n').join('');

  function load(mission) {
    let log = logs.get(mission);
    if (log) return log;
    let text = '';
    try { text = fs.readFileSync(file(mission), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') report(e); }
    const entries = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { entries.push(JSON.parse(line)); } catch (e) { /* a write cut short */ }
    }
    log = { entries, next: entries.length ? entries[entries.length - 1].seq + 1 : 1, torn: !!text && !text.endsWith('\n') };
    logs.set(mission, log);
    return log;
  }

  function compact(mission, log) {
    let excess = log.entries.length - KEEP;
    log.entries = log.entries.filter((e) => !(excess > 0 && NOISE.has(e.type) && excess--));
    if (excess > 0) log.entries.splice(0, excess);
    const tmp = `${file(mission)}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, lines(log.entries), { mode: 0o600 });
    renameRetrySync(tmp, file(mission));
    log.torn = false;
  }

  return {
    add(mission, type, data) {
      if (stopped) return null;
      const log = load(mission);
      const entry = Object.assign({ seq: log.next++, at: Date.now(), mission, type }, data);
      log.entries.push(entry);
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.appendFileSync(file(mission), (log.torn ? '\n' : '') + lines([entry]), { mode: 0o600 });
        log.torn = false;
        if (log.entries.length > KEEP + SLACK) compact(mission, log);
      } catch (e) { report(e); }
      app.events.emit('mission-activity', entry);
      return entry;
    },

    // With `since` (a seq) the entries after it, oldest first; without, the latest ones.
    list(mission, { since, limit } = {}) {
      const log = load(mission);
      const max = Math.max(1, Math.min(MAX_PAGE, Number(limit) || PAGE));
      const paging = since !== null && since !== undefined && since !== '';
      const after = paging ? Number(since) || 0 : 0;
      const newer = log.entries.filter((e) => e.seq > after);
      const entries = paging ? newer.slice(0, max) : newer.slice(-max);
      return {
        entries,
        last: log.next - 1,                              // seq of the newest entry there is
        more: paging && newer.length > entries.length,   // ask again with since=<last one received>
        truncated: log.entries.length < log.next - 1     // old entries were dropped
      };
    },

    all: (mission) => load(mission).entries,

    remove(mission) {
      logs.delete(mission);
      try { fs.rmSync(file(mission), { force: true }); } catch (e) { report(e); }
    },

    stop() { stopped = true; }
  };
}

module.exports = { createActivity };
