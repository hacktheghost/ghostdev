'use strict';
// Grouping, so a burst of notices is a few pushes and not one each.
//
// Notices are held for a short window and merged per key (a session, a workspace); a key that
// was pushed a moment ago waits until its gap is over, and then says only the most urgent thing
// that happened meanwhile. A flush with many keys becomes one summary.
const WINDOW_MS = 1500;
const GAP_MS = 15000;
const MAX_KEYS = 4;
const RANK = { attention: 3, error: 2, info: 1 };

function createBatcher({ send, windowMs = WINDOW_MS, gapMs = GAP_MS, maxKeys = MAX_KEYS, now = Date.now }) {
  const pending = new Map(); // key -> { item, count }
  const sentAt = new Map();  // key -> when its last push left
  let timer = null, due = 0;

  function schedule(ms) {
    const at = now() + Math.max(0, ms);
    if (timer && due <= at) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(flush, Math.max(0, ms));
    timer.unref();
  }

  function flush() {
    timer = null;
    const at = now();
    for (const [key, when] of sentAt) if (at - when >= gapMs) sentAt.delete(key);
    const ready = [...pending].filter(([key]) => !sentAt.has(key));
    for (const [key] of ready) { pending.delete(key); sentAt.set(key, at); }
    if (ready.length > maxKeys) {
      const worst = ready.reduce((a, [, b]) => (RANK[b.item.level] > RANK[a.level] ? b.item : a), ready[0][1].item);
      send({ summary: true, level: worst.level, count: ready.reduce((sum, [, group]) => sum + group.count, 0), key: 'summary' });
    } else {
      for (const [key, group] of ready) send(Object.assign({}, group.item, { count: group.count, key }));
    }
    if (pending.size) schedule(Math.min(...[...pending.keys()].map((key) => sentAt.get(key) + gapMs - at)));
  }

  return {
    // `item` needs a `level`; the rest travels to send() untouched.
    add(key, item) {
      const group = pending.get(key);
      if (!group) pending.set(key, { item, count: 1 });
      else {
        group.count++;
        if (RANK[item.level] >= RANK[group.item.level]) group.item = item;
      }
      const held = sentAt.has(key) ? sentAt.get(key) + gapMs - now() : 0;
      schedule(Math.max(windowMs, held));
    },
    size: () => pending.size,
    close() { clearTimeout(timer); timer = null; pending.clear(); }
  };
}

module.exports = { createBatcher, WINDOW_MS, GAP_MS, MAX_KEYS };
