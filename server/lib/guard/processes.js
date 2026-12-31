'use strict';
/*
 * The processes of the machine, by terminal session: what each session uses, and which heavy
 * jobs (compilers, test suites, headless browsers, container builds) run in it.
 *
 * On Linux one pass over /proc; where there is none (Windows, macOS) the session host says which
 * processes a session has, without what they use.
 */
const { defaultSource } = require('./readings');

const PAGE = 4096;
const HZ = 100; // USER_HZ, the unit of /proc: 100 on every Linux Node runs on

// "pid (comm) state ppid pgrp session tty_nr ... utime stime cutime cstime priority nice
// num_threads itrealvalue starttime vsize rss": comm may hold spaces and parentheses.
function parseStat(text) {
  const open = text.indexOf('('), close = text.lastIndexOf(')');
  if (open < 0 || close < 0) return null;
  const f = text.slice(close + 2).split(' ');
  return {
    pid: Number(text.slice(0, open)), comm: text.slice(open + 1, close), state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]), sid: Number(f[3]),
    ticks: Number(f[11]) + Number(f[12]), nice: Number(f[16]), start: f[19], rss: Number(f[21]) * PAGE
  };
}

// Programs whose name alone says little are looked at by their arguments.
const DIRECT = [
  [/^(cargo|rustc|clippy-driver)$/, 'rust'], [/^(cc1|cc1plus|collect2|ld|ld\.lld|lld|mold|clang(\+\+)?(-\d+)?|g\+\+|gcc|make|gmake|ninja|cmake|bazel)$/, 'build'],
  [/^(chrome(?!_crashpad)|chromium|chromium-browse|headless_shell|chrome-headless|firefox)/, 'browser'],
  [/^(tsc|esbuild|webpack|gradle|mvn|swift-build|xcodebuild|go-build)/, 'build'], [/^(pytest|py\.test|jest|vitest|playwright)/, 'tests'],
  [/^(docker-buildx|buildkitd|buildah)$/, 'containers']
];
const BY_ARGS = [
  [/^docker(-buildx)?$|^podman$/, /\b(build|buildx|bake)\b|\bcompose\b.*\b(build|up)\b/, 'containers'],
  [/^go$/, /\b(build|test|install|vet)\b/, 'build'],
  [/^(java|kotlin.*)$/, /gradle|maven|bazel|sbt/i, 'build'],
  [/^(node|MainThread|npm.*|pnpm.*|yarn.*|bun|deno)/, /--test\b|\b(vitest|jest|mocha|playwright|webpack|next build|vite build|tsc)\b/, 'tests'],
  [/^python[\d.]*$/, /-m (pytest|unittest|tox)|\/pytest\b/, 'tests']
];
const needsArgs = (comm) => BY_ARGS.some(([name]) => name.test(comm));
function heavyKind(comm, args = '') {
  for (const [re, kind] of DIRECT) if (re.test(comm)) return kind;
  for (const [name, what, kind] of BY_ARGS) if (name.test(comm) && what.test(args)) return kind;
  return null;
}

function createProcessTable({ source = {} } = {}) {
  const s = Object.assign({}, defaultSource, source);
  let before = new Map(), beforeAt = 0; // "pid start" -> ticks
  const argsOf = new Map();             // "pid start" -> command line, only of programs that need it
  const key = (p) => `${p.pid} ${p.start}`;

  // Map pid -> { ..., cpu } (percent of one core since the last pass; 0 the first time)
  async function scan() {
    const at = s.now();
    const names = (await s.readdir('/proc')).filter((n) => /^\d+$/.test(n));
    const table = new Map();
    // In portions: a thousand reads at once would be a load of their own.
    for (let i = 0; i < names.length; i += 64) {
      const texts = await Promise.all(names.slice(i, i + 64).map((n) => s.read(`/proc/${n}/stat`)));
      for (const text of texts) { const p = text && parseStat(text); if (p) table.set(p.pid, p); }
    }
    const seconds = (at - beforeAt) / 1000;
    const next = new Map();
    for (const p of table.values()) {
      const k = key(p);
      next.set(k, p.ticks);
      p.cpu = before.has(k) && seconds > 0 ? Math.max(0, (p.ticks - before.get(k)) / HZ / seconds * 100) : 0;
    }
    before = next;
    beforeAt = at;
    const wanted = [...table.values()].filter((p) => needsArgs(p.comm));
    for (const p of wanted) {
      if (!argsOf.has(key(p))) argsOf.set(key(p), (await s.read(`/proc/${p.pid}/cmdline`)).split('\0').join(' ').trim().slice(0, 300));
      p.args = argsOf.get(key(p));
    }
    for (const k of argsOf.keys()) if (!next.has(k)) argsOf.delete(k);
    for (const p of table.values()) p.heavy = heavyKind(p.comm, p.args);
    return table;
  }

  return { scan };
}

function childrenOf(table) {
  const children = new Map();
  for (const p of table.values()) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  return children;
}

// The processes of a session, parents before children: everything below its panes, and what
// kept the panes' kernel session after its parent ended (a server left in the background).
function treeOf(table, panes, children = childrenOf(table)) {
  const roots = panes.map(Number).filter((pid) => pid > 1 && table.has(pid));
  const found = new Set(roots);
  const queue = [...roots];
  const sids = new Set(roots);
  for (const p of table.values()) if (sids.has(p.sid) && !found.has(p.pid) && p.ppid <= 1) { found.add(p.pid); queue.push(p.pid); }
  while (queue.length) for (const kid of children.get(queue.shift()) || []) if (!found.has(kid)) { found.add(kid); queue.push(kid); }
  return [...found].map((pid) => table.get(pid)).filter(Boolean);
}

// The heavy jobs of a tree: the topmost heavy process of each branch, with what it all uses.
function heavyJobs(tree) {
  const byPid = new Map(tree.map((p) => [p.pid, p]));
  const top = (p) => {
    let found = p.heavy ? p : null;
    for (let up = byPid.get(p.ppid), n = 0; up && n < 64; up = byPid.get(up.ppid), n++) if (up.heavy) found = up;
    return found;
  };
  const jobs = new Map();
  for (const p of tree) {
    const root = top(p);
    if (!root) continue;
    const job = jobs.get(root.pid) || { pid: root.pid, kind: root.heavy, command: root.args || root.comm, rss: 0, cpu: 0, processes: 0 };
    job.rss += p.rss;
    job.cpu += p.cpu;
    job.processes++;
    jobs.set(root.pid, job);
  }
  return [...jobs.values()];
}

const sumOf = (tree) => ({ rss: tree.reduce((n, p) => n + p.rss, 0), cpu: Math.round(tree.reduce((n, p) => n + (p.cpu || 0), 0)), processes: tree.length });

module.exports = { createProcessTable, parseStat, treeOf, childrenOf, heavyJobs, heavyKind, sumOf };
