'use strict';
// Module wide state: the child environment, mutation queues, shared reads, change events and caches.
const { childEnv } = require('./run');
const { openRepo } = require('./repo');

const NOTIFY_MS = 100;
const REUSE_MS = 250; // how long the result of a finished read may answer the next request

// Calls with the same key run one after another, whatever the previous one did.
function createMutex() {
  const tails = new Map();
  return (key, fn) => {
    const next = (tails.get(key) || Promise.resolve()).then(fn);
    const tail = next.catch(() => {}).then(() => { if (tails.get(key) === tail) tails.delete(key); });
    tails.set(key, tail);
    return next;
  };
}

// Identical reads share one computation, and its result for a moment after. `invalidate` drops
// everything known about a repository (without one: about all of them), reads still running
// included: a request made after a change must not join a computation that started before it.
function createReadCache(keepMs) {
  const entries = new Map(); // key -> { repository, started, value: Promise }
  let clock = 0; // orders requests and computations
  return {
    now: () => ++clock,
    // With `since`, a value of now(), only a computation started after it will do.
    share(repository, key, compute, since = 0) {
      const id = JSON.stringify(key);
      const hit = entries.get(id);
      if (hit && hit.started > since) return hit.value;
      const entry = { repository, started: ++clock, value: compute() };
      const forget = () => { if (entries.get(id) === entry) entries.delete(id); };
      entries.set(id, entry);
      entry.value.then(() => setTimeout(forget, keepMs).unref(), forget); // failures are not kept
      return entry.value;
    },
    invalidate(repository) {
      for (const [id, entry] of entries) {
        if (repository === undefined || entry.repository === repository) entries.delete(id);
      }
    }
  };
}

// One `git` event per workspace for a burst of mutations.
function createNotifier(events) {
  const pending = new Set();
  return (ws) => {
    if (pending.has(ws)) return;
    pending.add(ws);
    setTimeout(() => { pending.delete(ws); events.emit('git', { ws }); }, NOTIFY_MS);
  };
}

function createContext(app) {
  const exclusive = createMutex();
  const notify = createNotifier(app.events);
  const reads = createReadCache(REUSE_MS);
  // After anything that may have changed the repository, even a failure: drop what was read
  // before answering, then tell the UI to refresh. Worktrees share refs, hence per repository.
  const changed = (repo) => () => { reads.invalidate(repo.commonDir); notify(repo.id); };
  // Agents and terminals change repositories too, announced by `git` {ws} and `workspace` {id}
  // events. A workspace not opened yet may be a worktree of any repository: then all is dropped.
  const repositories = new Map(); // workspace id -> git common directory, filled by openRepo
  const changedOutside = (id) => reads.invalidate(repositories.get(id));
  app.events.on('git', (event) => changedOutside(event && event.ws));
  app.events.on('workspace', (event) => changedOutside(event && event.id));
  const ctx = {
    app,
    env: childEnv(app.cfg.env),
    // `extra` fields are added to the JSON error body.
    fail: (status, message, extra) => new app.HttpError(status, message, extra),
    open: (id, since) => openRepo(ctx, id, since),
    reads,
    repositories,
    // Index and worktree changes are serialised per worktree, ref traffic per repository.
    mutate: (repo, fn) => exclusive(`work:${repo.root}`, fn).finally(changed(repo)),
    network: (repo, fn) => exclusive(`net:${repo.commonDir}`, fn).finally(changed(repo)),
    prCache: new Map(),
    aiRuns: new Map()
  };
  return ctx;
}

module.exports = { createContext };
