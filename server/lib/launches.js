'use strict';
// One record per session ghostdev started: what runs there, its hook token, how it ended.
const fsp = require('fs').promises;
const P = require('path');

const SESSION_RE = /^gw-([a-z0-9]{8})-([1-9]\d{0,5})$/;
// A tmux session created this long after the record was written is somebody else's.
const SAME_SESSION_MS = 15000;
const GRACE_MS = 10000; // a record never seen in tmux is not dropped before this

function createLaunches({ cfg, store, hookSettings }) {
  const records = new Map(Object.entries(store.get('launches') || {}));
  const seen = new Set(); // sessions tmux has listed at least once
  // session -> when a listing first came back without it. A session whose agent has not
  // reported its end is dropped only after it stayed missing for GRACE_MS: one listing that
  // comes back empty (tmux failing to answer on a machine out of memory) must not take every
  // record, hook token and run directory with it.
  const missing = new Map();
  let held = false; // while the records of a previous run are still being looked at
  const runDir = (session) => P.join(cfg.stateDir, 'run', session);
  const persist = () => store.set('launches', Object.fromEntries(records));

  async function readStatus(session, name) {
    try {
      const code = parseInt(await fsp.readFile(P.join(runDir(session), name), 'utf8'), 10);
      return Number.isInteger(code) ? code : null;
    } catch (e) { return null; }
  }

  async function discard(session) {
    await Promise.all([hookSettings.remove(session), fsp.rm(runDir(session), { recursive: true, force: true }).catch(() => {})]);
  }

  return {
    runDir,
    // Between hold() and release() no record is dropped for having no tmux session.
    hold() { held = true; },
    release() { held = false; },
    get: (session) => records.get(session),
    all: () => [...records.values()],
    ofWorkspace: (id) => [...records.values()].filter((r) => r.workspaceId === id),

    // The next gw-<workspace>-<n> name; `taken` are the existing tmux sessions. Numbers are
    // never reused, so an old browser tab or notice cannot point at an unrelated new session.
    reserve(workspaceId, taken) {
      const counters = store.get('counters') || {};
      let max = counters[workspaceId] || 0;
      for (const name of taken) {
        const m = SESSION_RE.exec(name);
        if (m && m[1] === workspaceId) max = Math.max(max, Number(m[2]));
      }
      store.set('counters', Object.assign(counters, { [workspaceId]: max + 1 }));
      return `gw-${workspaceId}-${max + 1}`;
    },

    put(record) {
      records.set(record.session, record);
      persist();
      return record;
    },
    patch(session, fields) {
      const record = records.get(session);
      if (record) {
        Object.assign(record, fields);
        persist();
      }
      return record;
    },
    async remove(session) {
      seen.delete(session);
      if (records.delete(session)) persist();
      await discard(session);
    },

    setupStatus: (session) => readStatus(session, 'setup-exit'),
    // Pick up exit statuses written by run-agent.sh.
    async refreshExits() {
      await Promise.all([...records.values()].filter((r) => r.exitCode === null && r.argc).map(async (r) => {
        const code = await readStatus(r.session, 'exit');
        if (code === null) return;
        r.exitCode = code;
        persist();
      }));
    },
    // `live`: Map session name -> created (epoch seconds) of the sessions tmux has now.
    async collect(live, now = Date.now()) {
      if (held) return [];
      const gone = [...records.values()].filter((r) => {
        const created = live.get(r.session);
        if (created === undefined) {
          if (!seen.has(r.session)) return now - r.created >= GRACE_MS;
          if (r.exitCode !== null) return true; // the agent ended: nothing to wait for
          if (!missing.has(r.session)) missing.set(r.session, now);
          return now - missing.get(r.session) >= GRACE_MS;
        }
        missing.delete(r.session);
        seen.add(r.session);
        return created * 1000 > r.created + SAME_SESSION_MS;
      });
      for (const r of gone) {
        records.delete(r.session);
        seen.delete(r.session);
        missing.delete(r.session);
      }
      if (gone.length) persist();
      await Promise.all(gone.map((r) => discard(r.session)));
      return gone.map((r) => r.session);
    }
  };
}

module.exports = { createLaunches, SESSION_RE, SAME_SESSION_MS };
