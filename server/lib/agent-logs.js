'use strict';
// The state of agents without hooks, from the conversation record they keep themselves (Codex's
// rollout file, Antigravity's transcript). The chat adapter of the agent knows where that file
// is and what its lines mean (modules/chat/adapters.js: locate, createState); here: which file
// belongs to which session, and following it. Nothing is written anywhere.
const fsp = require('fs').promises;
const { createTail } = require('../modules/chat/reader');
const { logLimited } = require('./util');

const READ_MS = 700;     // a file is looked at no more often than this
const LOCATE_MS = 1500;  // and looked for no more often than this
const CLOCK_MS = 2000;   // file times and ours may differ by this

// adapterFor(agentId) -> adapter with locate and createState, or null
// cwdOf(workspaceId) -> folder; found(record, { id, path }) once a session's record is known;
// onPrompt(session) when a turn starts.
function createAgentLogs({ env, adapterFor, cwdOf, found = () => {}, onPrompt = () => {}, now = Date.now }) {
  const open = new Map(); // session -> { adapter, path, id, tail, parser, triedAt, readAt, turnAt }

  // The session's own file. A record names a folder, not a session, so with several sessions of
  // one agent in a folder each keeps the file it got first; alone, a session follows the folder
  // (the user may start a new conversation in it).
  async function attach(entry, record, peers) {
    const at = now();
    if (at - entry.triedAt < LOCATE_MS) return;
    entry.triedAt = at;
    if (entry.path && peers.length) return;
    const cwd = cwdOf(record.workspaceId);
    if (!cwd) return;
    const held = new Set(peers.map((p) => (open.get(p.session) || {}).path).filter(Boolean));
    // Written to since the session started: what is older is a conversation of the past.
    const where = await entry.adapter.locate({ env, cwd, since: record.created - CLOCK_MS, held });
    if (!where || where.path === entry.path || held.has(where.path)) return;
    const changed = await fsp.stat(where.path).then((s) => s.mtimeMs, () => 0);
    if (changed < record.created - CLOCK_MS) return;
    Object.assign(entry, { path: where.path, id: where.id, tail: createTail(where.path), parser: entry.adapter.createState() });
    found(record, where);
  }

  async function read(entry, record) {
    const at = now();
    if (!entry.tail || at - entry.readAt < READ_MS) return;
    entry.readAt = at;
    const result = await entry.tail.read({
      onLine: (buffer) => entry.parser.line(buffer),
      onReset: () => { entry.parser = entry.adapter.createState(); }
    });
    if (!result) { Object.assign(entry, { path: null, tail: null, parser: null }); return; }
    const { turnAt } = entry.parser.get();
    if (turnAt && turnAt !== entry.turnAt) {
      entry.turnAt = turnAt;
      if (turnAt >= record.created - CLOCK_MS) onPrompt(record.session);
    }
  }

  return {
    // Bring the sessions of `records` (running agents) up to date. Never throws.
    async refresh(records) {
      const mine = records.map((record) => ({ record, adapter: adapterFor(record.agent) })).filter((m) => m.adapter);
      // One after another: which file a session holds decides what the next one may take.
      for (const { record, adapter } of mine) {
        let entry = open.get(record.session);
        if (!entry) open.set(record.session, entry = { adapter, path: null, id: null, tail: null, parser: null, triedAt: 0, readAt: 0, turnAt: null });
        const peers = mine.filter((m) => m.adapter === adapter && m.record !== record && m.record.workspaceId === record.workspaceId).map((m) => m.record);
        try {
          await attach(entry, record, peers);
          await read(entry, record);
        } catch (e) { logLimited('agent-logs', e); }
      }
    },
    // { state, detail, at, asked, quiet, limit, model, contextPct, limits } or null while unknown.
    get(session) {
      const entry = open.get(session);
      const seen = entry && entry.parser && entry.parser.get();
      return seen && seen.state ? seen : null;
    },
    // The file of a session: { path, id, adapter } or null (the chat view reads the same one).
    where(session) {
      const entry = open.get(session);
      return entry && entry.path ? { path: entry.path, id: entry.id, adapter: entry.adapter.id } : null;
    },
    // The newest account limits any session of `adapterId` wrote down: { primary, secondary, at, plan }.
    limits(adapterId) {
      let best = null;
      for (const e of open.values()) {
        const seen = e.adapter.id === adapterId && e.parser && e.parser.get().limits;
        if (seen && (!best || (seen.at || 0) > (best.at || 0))) best = seen;
      }
      return best;
    },
    prune(names) { for (const name of open.keys()) if (!names.has(name)) open.delete(name); }
  };
}

module.exports = { createAgentLogs };
