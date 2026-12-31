'use strict';
/*
 * What happened to the machine, kept in <stateDir>/machine:
 *   incidents.json  every excursion above normal: readings over time, who used the most, what
 *                   the guard did, when it was over. The newest KEEP.
 *   last.json       the last readings, written while the server runs and marked when it stops
 *                   cleanly. Found unmarked at the next start, it is what is known of a crash.
 */
const fs = require('fs');
const P = require('path');
const { protect } = require('../paths');
const crypto = require('crypto');
const { newId, renameRetry, logLimited } = require('../util');
const { rank } = require('./levels');

const fsp = fs.promises;
const KEEP = 50;
const POINTS = 180;       // of one timeline; then every other one goes
const ACTIONS = 200;
const TAIL = 40;          // readings in last.json
const TOP = 8;
const CALM_MS = 60000;    // how often last.json is written while all is well

const point = (r, level) => ({
  at: r.at, level, cpu: r.cpu, load: r.load1 === null ? null : Math.round(r.load1 * 10) / 10, mem: r.memAvailable, swap: r.swapUsed,
  stall: r.psi && r.psi.memory ? r.psi.memory.some : null
});

// uptime(): seconds since this machine (or container) started.
function createIncidents({ stateDir, now = Date.now, uptime = () => require('os').uptime(), log = (l) => console.error(l) }) {
  const dir = P.join(stateDir, 'machine');
  const file = P.join(dir, 'incidents.json'), lastFile = P.join(dir, 'last.json');
  let list = [], current = null, tail = [], top = [], writing = null, queued = null, lastAt = -Infinity, level = 'normal', closed = false;
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); protect(dir); /* command lines are in it */ } catch (e) { log(`[guard] ${e.message}`); }
  const load = (path) => { try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch (e) { return null; } };
  const kept = load(file);
  if (Array.isArray(kept)) list = kept.filter((i) => i && i.id && i.startedAt).slice(-KEEP);
  const bootAt = () => Math.round(now() - uptime() * 1000);

  // On the disk itself before it counts: a machine that goes down keeps nothing in memory.
  async function put(path, value) {
    const tmp = `${path}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    try {
      const handle = await fsp.open(tmp, 'w', 0o600);
      try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
      await renameRetry(tmp, path);
    } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); logLimited('guard', e); }
  }
  // One write at a time; a disk that does not answer must not pile them up.
  function write(what) {
    queued = Object.assign(queued || {}, what);
    if (!writing) {
      writing = (async () => {
        while (queued) {
          const next = queued;
          queued = null;
          if (next.last) await put(lastFile, next.last());
          if (next.list) await put(file, list);
        }
      })().finally(() => { writing = null; });
    }
    return writing;
  }
  const lastState = (clean) => ({ clean, at: now(), bootAt: bootAt(), pid: process.pid, level, incident: current ? current.id : null, tail, top });

  function thin(incident) {
    if (incident.timeline.length > POINTS) incident.timeline = incident.timeline.filter((p, i, all) => i % 2 === 0 || i > all.length - 20);
  }

  return {
    // Called once at start, before anything is written: how the last run ended.
    // -> null, or the incident made of it: { unclean: 'machine' | 'server', ... }
    recover() {
      const last = load(lastFile);
      for (const i of list) if (!i.endedAt) Object.assign(i, { endedAt: last && last.at ? last.at : i.timeline.length ? i.timeline[i.timeline.length - 1].at : i.startedAt, cut: true });
      if (!last || last.clean !== false || !Array.isArray(last.tail) || !last.tail.length) return null;
      const rebooted = Math.abs(bootAt() - (last.bootAt || 0)) > 60000;
      const unclean = rebooted ? 'machine' : 'server';
      let found = list.find((i) => i.id === last.incident);
      if (!found) {
        found = { id: newId(), startedAt: last.tail[0].at, endedAt: last.at, level: last.level || 'normal', reasons: [], timeline: [], top: [], actions: [] };
        list.push(found);
        list = list.slice(-KEEP);
      }
      const known = new Set(found.timeline.map((p) => p.at));
      found.timeline.push(...last.tail.filter((p) => !known.has(p.at)));
      thin(found);
      if (Array.isArray(last.top) && last.top.length) found.top = last.top;
      Object.assign(found, { unclean, lastSeenAt: last.at, backAt: now() });
      write({ list: true });
      return found;
    },

    // Every reading, with the level it led to and the heaviest sessions now.
    observe(reading, state, heaviest = null) {
      if (closed) return null;
      level = state.level;
      const p = point(reading, state.level);
      tail.push(p);
      tail = tail.slice(-TAIL);
      if (heaviest) top = heaviest.slice(0, TOP);
      let ended = null;
      if (state.level !== 'normal' && !current) {
        current = { id: newId(), startedAt: reading.at, endedAt: null, level: state.level, reasons: state.reasons, timeline: tail.slice(-6, -1), top, actions: [] };
        list.push(current);
        list = list.slice(-KEEP);
      }
      if (current) {
        current.timeline.push(p);
        thin(current);
        if (rank(state.level) > rank(current.level) || (state.level === current.level && heaviest)) {
          if (rank(state.level) > rank(current.level)) current.reasons = state.reasons;
          current.level = state.level;
          current.top = top;
        }
        if (state.level === 'normal') { current.endedAt = reading.at; ended = current; current = null; }
      }
      const tight = state.level !== 'normal' || (state.raw && state.raw !== 'normal');
      if (tight || ended || reading.at - lastAt >= CALM_MS) {
        lastAt = reading.at;
        write(Object.assign({ last: () => lastState(false) }, state.changed || ended ? { list: true } : {}));
      }
      return ended;
    },

    // What the guard did: { type, session?, ... }, with the time.
    act(action) {
      const entry = Object.assign({ at: now() }, action);
      if (current) {
        current.actions.push(entry);
        if (current.actions.length > ACTIONS) current.actions.splice(20, 1);
        write({ list: true });
      }
      return entry;
    },
    current: () => current,
    list: () => list.slice().reverse(),
    get: (id) => list.find((i) => i.id === id) || null,
    // Nobody watches from here on: what follows is no crash.
    rest() { if (current) Object.assign(current, { endedAt: now(), cut: true }); current = null; write({ last: () => lastState(true), list: true }); },
    // The server stops as it should.
    async close() {
      closed = true;
      if (current) Object.assign(current, { endedAt: now(), cut: true });
      write({ last: () => lastState(true), list: true });
      await writing;
    },
    flush: async () => { await writing; }
  };
}

module.exports = { createIncidents, KEEP };
