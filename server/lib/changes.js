'use strict';
// `git` {ws}: files in a workspace may have changed, so open views should read the repository
// again. Agents with hooks tell after their tools; for other sessions it is output that stops.

const SETTLE_MS = 300;    // let a burst of changes finish
const INTERVAL_MS = 1000; // at most one event per workspace in this long

function createChanges(events, { exists = () => true, settleMs = SETTLE_MS, intervalMs = INTERVAL_MS } = {}) {
  const pending = new Map();  // workspace id -> { first, timer }
  const sent = new Map();     // workspace id -> when its last event went out
  const printing = new Map(); // session without hooks -> workspace id

  function send(id) {
    pending.delete(id);
    if (!exists(id)) return void sent.delete(id);
    sent.set(id, Date.now());
    events.emit('git', { ws: id });
  }

  // Announced once things settle, though never put off for longer than an interval. A change
  // is always followed by an event.
  function changed(id) {
    if (!id) return;
    const now = Date.now();
    let entry = pending.get(id);
    if (entry) clearTimeout(entry.timer);
    else pending.set(id, entry = { first: now });
    const settled = Math.min(now + settleMs, entry.first + intervalMs);
    entry.timer = setTimeout(send, Math.max(settled, (sent.get(id) || 0) + intervalMs) - now, id).unref();
  }

  return {
    changed,
    // Whether a session without hooks is printing now; having stopped counts as a change.
    output(session, id, busy) {
      if (busy) printing.set(session, id);
      else if (printing.delete(session)) changed(id);
    },
    // The session's hooks have taken over.
    forget: (session) => { printing.delete(session); },
    // A session that ended while printing has stopped too.
    prune(names) {
      for (const [session, id] of printing) {
        if (names.has(session)) continue;
        printing.delete(session);
        changed(id);
      }
    },
    stop() {
      for (const { timer } of pending.values()) clearTimeout(timer);
      pending.clear();
    }
  };
}

module.exports = { createChanges };
