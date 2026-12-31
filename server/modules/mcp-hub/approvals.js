'use strict';
// Calls that change something wait here for the user. In memory: a call does not outlive the
// server, and an answer is good once, for that very call.
const crypto = require('crypto');

const PENDING_MS = 30 * 60 * 1000, ALLOWED_MS = 10 * 60 * 1000;
const PER_WORKSPACE = 5;

function createApprovals({ refuse, changed, now = Date.now }) {
  const items = new Map();
  const wakes = new Set();
  const wake = () => { for (const fn of [...wakes]) fn(); };
  function sweep() {
    for (const [id, a] of items) if (now() > a.until) { items.delete(id); if (a.state === 'pending') changed(a.ws); }
  }
  const sorted = (key, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
  const digest = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts, sorted)).digest('hex');

  return {
    sweep,
    // The same call again is the same request: an agent that stopped waiting comes back to it.
    ask({ ws, session, server, tool, args, version, preview }) {
      sweep();
      const key = digest([session, server, tool, args, version]);
      const found = [...items.values()].find((a) => a.key === key);
      if (found) return { item: found, fresh: false };
      if ([...items.values()].filter((a) => a.ws === ws && a.state === 'pending').length >= PER_WORKSPACE) {
        throw refuse(429, 'mcpHub.tooManyWaiting', `${PER_WORKSPACE} calls of this workspace are waiting for the user already`, { max: PER_WORKSPACE });
      }
      const item = { id: crypto.randomBytes(8).toString('hex'), key, ws, session, server, tool, args, preview, at: now(), until: now() + PENDING_MS, state: 'pending', reason: '', waiters: 0 };
      items.set(item.id, item);
      changed(ws);
      return { item, fresh: true };
    },
    known: (call) => { sweep(); const key = digest([call.session, call.server, call.tool, call.args, call.version]); return [...items.values()].find((a) => a.key === key) || null; },
    decide(id, allow, reason) {
      sweep();
      const a = items.get(id);
      if (!a) throw refuse(404, 'mcpHub.gone', 'this call is not waiting any more');
      if (a.state !== 'pending') throw refuse(409, 'mcpHub.decided', 'this call was answered already');
      Object.assign(a, { state: allow ? 'allowed' : 'denied', reason, until: now() + ALLOWED_MS });
      changed(a.ws);
      wake();
      return a;
    },
    // -> 'allowed' or 'denied' (and it is used up), or 'pending' after `ms`.
    async wait(item, ms, res) {
      const until = now() + ms;
      item.waiters += 1;
      while (items.has(item.id) && item.state === 'pending' && now() < until && !res.destroyed) {
        await new Promise((resolve) => {
          const done = () => { clearTimeout(timer); wakes.delete(done); res.off('close', done); resolve(); };
          const timer = setTimeout(done, Math.max(1, Math.min(5000, until - now())));
          wakes.add(done);
          res.on('close', done);
        });
        sweep();
      }
      item.waiters -= 1;
      if (!items.has(item.id)) return 'gone';
      if (item.state === 'pending' || res.destroyed) return 'pending';
      items.delete(item.id);
      return item.state;
    },
    pending: () => { sweep(); return [...items.values()].filter((a) => a.state === 'pending'); },
    drop(match) { for (const [id, a] of items) if (match(a)) { items.delete(id); changed(a.ws); } wake(); }
  };
}

module.exports = { createApprovals };
