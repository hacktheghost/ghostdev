'use strict';
/*
 * Builds, whole test suites and headless browsers, one at a time on the whole machine.
 * `ghostdev run-heavy -- <command>` asks here for its turn, runs the command itself and says
 * when it is over. A place is held by the process that asked: one that is gone, however it
 * ended, holds nothing. One that is frozen still does.
 */
const { newId } = require('../util');

const KEEP_WAITING_MS = 90000; // whoever waits asks again well within this
const DONE = 20;

const clean = (text, max) => String(text || '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, max);

/*
 * slots(): how many may run at once. room() -> { ok, code?, message?, params? }: whether one may
 * start now. alive(pid, start) -> boolean; startOf(pid) names the process behind a pid.
 * saved/save: the running ones, so that a restarted server still counts them.
 */
function createHeavyQueue({ now = Date.now, slots, room, alive, startOf, saved = [], save = () => {}, changed = () => {} }) {
  let waiting = [], waiters = new Set(), stopped = false;
  let running = saved.filter((j) => j && j.pid && alive(j.pid, j.start));
  const recent = [];
  const persist = () => save(running.map((j) => Object.assign({}, j)));

  const wake = () => { const all = waiters; waiters = new Set(); for (const fn of all) fn(); };

  function sweep() {
    const at = now();
    const before = running.length + waiting.length;
    for (const j of running) if (!alive(j.pid, j.start)) recent.push({ id: j.id, command: j.command, workspaceId: j.workspaceId, startedAt: j.startedAt, endedAt: at, code: null });
    running = running.filter((j) => alive(j.pid, j.start));
    waiting = waiting.filter((j) => alive(j.pid, j.start) && at - j.seen < KEEP_WAITING_MS);
    recent.splice(0, Math.max(0, recent.length - DONE));
    return before !== running.length + waiting.length;
  }

  // Whose turn it is. In the order they came; the first one that has to wait holds the others.
  function pump() {
    let moved = sweep();
    while (waiting.length && running.length < slots()) {
      const allowed = room(waiting[0]);
      waiting[0].why = allowed.ok ? null : { code: allowed.code, message: allowed.message, params: allowed.params };
      if (!allowed.ok) break;
      const job = waiting.shift();
      running.push(Object.assign(job, { startedAt: now(), why: undefined }));
      moved = true;
    }
    if (moved) { persist(); wake(); changed(); }
  }

  const view = (job) => {
    const place = waiting.indexOf(job);
    return {
      id: job.id, state: place < 0 ? 'running' : 'waiting', place: place + 1, command: job.command, workspaceId: job.workspaceId, session: job.session,
      since: job.createdAt, startedAt: job.startedAt || null, pid: job.pid, why: place >= 0 && job.why ? job.why : null,
      behind: place >= 0 ? running.concat(waiting.slice(0, place)).map((j) => j.command).slice(0, 5) : []
    };
  };
  const find = (id) => running.concat(waiting).find((j) => j.id === id) || null;

  return {
    // A new place. { command, cwd, pid, workspaceId, session }
    ask({ command, cwd, pid, workspaceId = null, session = null }) {
      const start = startOf(pid);
      const job = { id: newId(), command: clean(command, 200), cwd: clean(cwd, 300), pid, start, workspaceId, session, createdAt: now(), seen: now() };
      waiting.push(job);
      pump();
      return view(job);
    },
    // Answers as soon as it is this one's turn, or after `ms` with its place. null: not known.
    async wait(id, ms = 20000) {
      const until = now() + ms;
      for (;;) {
        const job = find(id);
        if (!job) return null;
        job.seen = now();
        pump();
        const seen = view(job);
        const left = until - now();
        if (seen.state === 'running' || left <= 0 || stopped) return seen;
        await new Promise((resolve) => {
          const timer = setTimeout(() => { waiters.delete(done); resolve(); }, left);
          const done = () => { clearTimeout(timer); resolve(); };
          waiters.add(done);
        });
      }
    },
    done(id, code = null, workspaceId) {
      const job = find(id);
      if (!job || (workspaceId !== undefined && job.workspaceId !== workspaceId)) return false;
      recent.push({ id, command: job.command, workspaceId: job.workspaceId, startedAt: job.startedAt || null, endedAt: now(), code });
      running = running.filter((j) => j !== job);
      waiting = waiting.filter((j) => j !== job);
      persist();
      pump();
      changed();
      return true;
    },
    pump,
    find,
    view: () => ({ slots: slots(), running: running.map(view), waiting: waiting.map(view), recent: recent.slice(-DONE).reverse() }),
    pids: () => new Set(running.map((j) => j.pid)),
    stop() { stopped = true; wake(); }
  };
}

module.exports = { createHeavyQueue };
