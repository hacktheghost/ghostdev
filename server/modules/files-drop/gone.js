'use strict';
// Sessions that ended take their requests along. One missing for a moment may be one that is
// being started again, so it has to stay away for `goneMs`. The list of sessions is announced
// only when it changes, and at most once a second: after the one announcement that a session is
// missing nothing may follow for hours, so the second look is this timer's; and a session that
// began and ended between two announcements was in neither. So look() is also to be called now
// and then without one, which covers a list that could not be read as well.
//   sessions()  -> the names of the live ones; when it fails nothing is concluded
//   pending()   -> the requests that wait: [{ session }]
//   ended(gone) withdraws those for which gone(request) is true
function createGone({ sessions, pending, ended, goneMs, now = Date.now }) {
  const missing = new Map(); // session -> since when
  let timer = null, stopped = false;

  async function look() {
    if (stopped || !pending().length) { missing.clear(); return; }
    let live;
    try { live = new Set(await sessions()); } catch (e) { live = null; }
    if (stopped) return;
    const waiting = new Set(pending().map((r) => r.session));
    if (live) {
      for (const name of missing.keys()) if (live.has(name) || !waiting.has(name)) missing.delete(name);
      for (const name of waiting) if (!live.has(name) && !missing.has(name)) missing.set(name, now());
      const over = new Set([...missing].filter(([, since]) => now() - since >= goneMs).map(([name]) => name));
      if (over.size) ended((r) => over.has(r.session));
      for (const name of over) missing.delete(name);
    }
    clearTimeout(timer);
    timer = missing.size ? setTimeout(look, goneMs + 10).unref() : null;
  }

  return { look, stop() { stopped = true; clearTimeout(timer); } };
}

module.exports = { createGone };
