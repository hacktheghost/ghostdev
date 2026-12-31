'use strict';
// Per-workspace change counters and checked-out branch, computed lazily and only while
// somebody is looking.
const P = require('path');
const { logLimited, exists } = require('./util');

const FRESH_MS = 5000;
const WATCHED_MS = 30000;     // refresh on changes only if listed this recently (or streaming)
const SETTLE_MS = 200;        // let a burst of changes finish
const ACTIVITY_GAP_MS = 2000; // agents flip between busy and idle quickly
const PARALLEL = 4;

// Entries of `status --porcelain=v2 -z`; a rename is followed by its old path.
function countChanges(out) {
  let changed = 0;
  const fields = out.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const kind = fields[i].slice(0, 2);
    if (kind === '2 ') i++;
    if (kind === '1 ' || kind === '2 ' || kind === 'u ' || kind === '? ') changed++;
  }
  return changed;
}

// { branch (null when detached), stats }, or null when `dir` is not the root of a work tree.
async function readStats(git, dir, base) {
  if (!await exists(P.join(dir, '.git'))) return null;
  const read = (args) => git.text(dir, ['--no-optional-locks', ...args], { timeout: 10000 });
  const status = await read(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal']);
  const head = /(?:^|\0)# branch\.head (?!\(detached\))([^\0]+)/.exec(status);
  const stats = { ahead: 0, behind: 0, changed: countChanges(status), insertions: 0, deletions: 0 };
  const result = { branch: head ? head[1] : null, stats };

  if (await git.query(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']) === null) return result;
  let against = 'HEAD';
  if (base && await git.isCommit(dir, base)) {
    const counts = (await read(['rev-list', '--left-right', '--count', `${base}...HEAD`, '--'])).split(/\s+/).map(Number);
    [stats.behind, stats.ahead] = counts;
    against = (await git.query(dir, ['merge-base', base, 'HEAD'])) || 'HEAD';
  } else {
    const upstream = /# branch\.ab \+(\d+) -(\d+)/.exec(status);
    if (upstream) [stats.ahead, stats.behind] = [Number(upstream[1]), Number(upstream[2])];
  }
  const shortstat = await read(['diff', '--no-ext-diff', '--shortstat', against, '--']);
  stats.insertions = Number((/(\d+) insertion/.exec(shortstat) || [])[1] || 0);
  stats.deletions = Number((/(\d+) deletion/.exec(shortstat) || [])[1] || 0);
  return result;
}

// lookup(id) -> { dir, base } or null. onChange(id, { branch, changed }) after every run.
function createGitStats({ git, lookup, onChange, clients = () => 0 }) {
  const cache = new Map(); // workspace id -> entry
  const queue = [];
  let active = 0, listedAt = 0;

  const watched = () => clients() > 0 || Date.now() - listedAt < WATCHED_MS;
  function entryOf(id) {
    let entry = cache.get(id);
    if (!entry) cache.set(id, entry = { stats: null, at: 0, ran: 0, pending: null, again: null, timer: null, due: 0 });
    return entry;
  }

  function pump() {
    while (active < PARALLEL && queue.length) {
      const job = queue.shift();
      active++;
      job().finally(() => { active--; pump(); });
    }
  }

  async function compute(id, entry) {
    const before = JSON.stringify(entry.stats);
    let read = null;
    try {
      const target = lookup(id);
      read = target && await readStats(git, target.dir, target.base);
    } catch (e) { logLimited('git-stats', e); }
    entry.stats = read ? read.stats : null;
    entry.at = entry.ran = Date.now();
    entry.pending = null;
    const again = entry.again;
    entry.again = null;
    if (cache.get(id) !== entry) return;
    onChange(id, { branch: read && read.branch, changed: JSON.stringify(entry.stats) !== before });
    if (again !== null) schedule(id, again); // something changed while this run was reading
  }

  function refresh(id) {
    const entry = entryOf(id);
    if (entry.pending) return entry.pending;
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.pending = new Promise((resolve) => {
      queue.push(() => compute(id, entry).then(() => resolve(entry.stats)));
      pump();
    });
    return entry.pending;
  }

  // Recompute soon, at least `gap` ms after the last run. A trigger is never dropped.
  function schedule(id, gap) {
    const entry = entryOf(id);
    entry.at = 0; // outdated, even if nobody is looking right now
    if (entry.pending) {
      entry.again = entry.again === null ? gap : Math.min(entry.again, gap);
      return;
    }
    if (!watched()) return;
    const due = Math.max(Date.now() + SETTLE_MS, entry.ran + gap);
    if (entry.timer && entry.due <= due) return;
    clearTimeout(entry.timer);
    entry.due = due;
    entry.timer = setTimeout(() => { entry.timer = null; refresh(id); }, due - Date.now()).unref();
  }

  return {
    get: (id) => (cache.has(id) ? cache.get(id).stats : null),
    forget(id) {
      const entry = cache.get(id);
      if (entry) clearTimeout(entry.timer);
      cache.delete(id);
    },
    // For a listing: refresh what is old, and wait (briefly) only for what was never computed.
    async listed(ids, wait = 1000) {
      listedAt = Date.now();
      const missing = [];
      for (const id of ids) {
        const entry = cache.get(id);
        if (entry && Date.now() - entry.at < FRESH_MS) continue;
        const pending = refresh(id);
        if (!entry || entry.stats === null) missing.push(pending);
      }
      if (!missing.length) return;
      let timer;
      await Promise.race([Promise.all(missing), new Promise((r) => { timer = setTimeout(r, wait); })]);
      clearTimeout(timer);
    },
    // An agent in the workspace did something.
    touched: (id) => schedule(id, ACTIVITY_GAP_MS),
    // The repository itself changed (a git action): recompute right away.
    invalidate: (id) => schedule(id, 0)
  };
}

module.exports = { createGitStats, readStats, countChanges };
