'use strict';
// Recomputes the session list on a timer and after hooks, and pushes changes to SSE clients.
const { logLimited } = require('./util');

const PUBLISH_MS = 1000; // at most one "sessions" event per second

function createMonitor({ sessions, events, observers = [], activeMs = 1000, idleMs = 3000 }) {
  let timer = null, soon = null, later = null, signature = null, publishedAt = 0, busy = null, again = false, stopped = false;

  function publish(list) {
    // `activity` changes with every byte of output; it alone is not news.
    const next = JSON.stringify(list, (key, value) => (key === 'activity' ? undefined : value));
    if (next === signature) return;
    const wait = publishedAt + PUBLISH_MS - Date.now();
    if (wait > 0) {
      if (!later) later = setTimeout(() => { later = null; run(); }, wait);
      return;
    }
    signature = next;
    publishedAt = Date.now();
    events.emit('sessions', list);
  }

  async function tick() {
    const list = await sessions.list();
    for (const observe of observers) observe(list);
    publish(list);
  }

  function run() {
    if (stopped) return Promise.resolve();
    if (busy) { again = true; return busy; }
    clearTimeout(timer);
    busy = tick().catch((e) => logLimited('monitor', e)).finally(() => {
      busy = null;
      if (stopped) return;
      if (again) { again = false; return void run(); }
      timer = setTimeout(run, events.clientCount() ? activeMs : idleMs).unref();
    });
    return busy;
  }

  return {
    start: run,
    // Something just changed (a hook, a user action): look again without waiting.
    poke() {
      if (stopped || soon) return;
      soon = setTimeout(() => {
        soon = null;
        sessions.refresh();
        run();
      }, 30);
    },
    async stop() {
      stopped = true;
      for (const t of [timer, soon, later]) clearTimeout(t);
      await busy;
    }
  };
}

module.exports = { createMonitor };
