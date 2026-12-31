'use strict';
/*
 * What the guard does to processes: priority, the kernel's order of victims (oom_score_adj),
 * freezing and thawing. Only ever to what runs below the panes of a session ghostdev started,
 * and never to the pane's first process: tmux wakes that one up again when it is stopped, and
 * it is what brings the agent back to the foreground (lib/run-agent.sh).
 *
 * Freezing is SIGSTOP from the parents down, thawing SIGCONT from the children up, each process
 * named by pid and start time so that a pid that was used again is left alone. A session with a
 * cgroup of its own (protection.js) is frozen by the kernel in one step instead.
 */
const fs = require('fs');
const os = require('os');
const P = require('path');
const { parseStat, treeOf, childrenOf } = require('./processes');
const { logLimited } = require('../util');

const AGENT_NICE = 5;    // from the start (run-agent.sh)
const HEAVY_NICE = 15;   // compilers, tests and browsers while the machine is under pressure
const AGENT_OOM = 500, HEAVY_OOM = 700;
const HOLD_S = 600;      // a frozen session whose server never comes back wakes up after this
// Never stopped, wherever they are found.
const NEVER = /^(tmux(: .*)?|ttyd|nginx|ghostdev-host|systemd|sshd|init)$/;

const defaultOps = {
  kill: (pid, signal) => process.kill(pid, signal),
  setPriority: (pid, nice) => os.setPriority(pid, nice),
  read: (path) => { try { return fs.readFileSync(path, 'utf8'); } catch (e) { return ''; } },
  write: (path, text) => fs.writeFileSync(path, text),
  list: (path) => { try { return fs.readdirSync(path); } catch (e) { return []; } },
  exists: (path) => fs.existsSync(path),
  remove: (path) => fs.rmSync(path, { force: true }),
  rename: (from, to) => fs.renameSync(from, to),
  now: Date.now,
  self: process.pid
};

// runDir(session): where run-agent.sh looks. cgroupOf(session): its own cgroup, or null.
function createControl({ ops = {}, runDir, cgroupOf = () => null, platform = process.platform }) {
  const o = Object.assign({}, defaultOps, ops);
  const done = new Map(); // "pid start" -> the oom score given
  const attempt = (fn) => { try { fn(); return true; } catch (e) { return false; } };
  const alive = ({ pid, start }) => { const p = parseStat(o.read(`/proc/${pid}/stat`)); return !!p && p.start === start ? p : null; };

  function writeAtomic(path, text) {
    o.write(`${path}.tmp`, text);
    o.rename(`${path}.tmp`, path);
  }

  // This server and everything above it.
  function above(table) {
    const pids = new Set([o.self]);
    for (let p = table.get(o.self), n = 0; p && n < 64; p = table.get(p.ppid), n++) pids.add(p.pid);
    return pids;
  }

  // ---- priority ---------------------------------------------------------------

  function renice(p, nice) {
    if (p.nice >= nice) return false;
    let any = false;
    // Every thread has its own on Linux.
    const tids = platform === 'linux' ? o.list(`/proc/${p.pid}/task`).map(Number) : [];
    for (const tid of tids.length ? tids : [p.pid]) any = attempt(() => o.setPriority(tid, nice)) || any;
    return any;
  }

  // Under pressure the terminals and the user's typing come first. `on` false gives back what
  // can be given back: a nice value cannot be lowered again without root, so only the heavy,
  // short-lived jobs get one.
  function favourUser({ session, tree, panes }, on) {
    // Windows has priority classes, which go both ways: below normal, and normal again.
    if (platform === 'win32') { for (const p of tree) attempt(() => o.setPriority(p.pid, on ? 10 : 0)); return on ? tree.length : 0; }
    const group = cgroupOf(session);
    if (group) attempt(() => o.write(P.join(group, 'cpu.weight'), on ? '10' : '50'));
    else if (platform === 'linux') for (const pane of panes) attempt(() => o.write(`/proc/${pane}/autogroup`, on ? '10' : '0'));
    if (!on) return 0;
    return tree.filter((p) => p.heavy && !NEVER.test(p.comm)).filter((p) => renice(p, HEAVY_NICE)).length;
  }

  // ---- the kernel's order of victims -------------------------------------------

  // An agent's processes go before the server, tmux and the terminals. What the units give the
  // server (a negative score) is inherited by every terminal it starts: that is taken back.
  function shield({ agent, tree, panes }, table) {
    if (platform !== 'linux') return 0;
    const first = new Set(panes), mine = above(table);
    let changed = 0;
    for (const p of tree) {
      const key = `${p.pid} ${p.start}`;
      const want = first.has(p.pid) || !agent || mine.has(p.pid) ? 0 : p.heavy ? HEAVY_OOM : AGENT_OOM;
      if (done.get(key) === want) continue;
      const path = `/proc/${p.pid}/oom_score_adj`;
      const now = parseInt(o.read(path), 10);
      if (Number.isNaN(now)) continue;
      if (now < want) { if (!attempt(() => o.write(path, String(want)))) continue; changed++; }
      done.set(key, want);
    }
    return changed;
  }
  const forget = (table) => { for (const key of done.keys()) { const [pid, start] = key.split(' '); const p = table.get(Number(pid)); if (!p || p.start !== start) done.delete(key); } };

  // ---- freezing -----------------------------------------------------------------

  // Which processes of a session may be stopped, parents first. Without a run-agent.sh that
  // knows about it (a session from before an update) the agent itself stays awake and only what
  // it started is stopped: stopped, it would be woken up at once.
  function freezable({ session, tree, panes }, table) {
    const first = new Set(panes), mine = above(table);
    if (tree.some((p) => mine.has(p.pid))) return { targets: [], leaders: [], whole: false };
    const whole = o.exists(P.join(runDir(session), 'freezable'));
    const leaders = tree.filter((p) => first.has(p.ppid));
    const lead = new Set(leaders.map((p) => p.pid));
    return { targets: tree.filter((p) => !first.has(p.pid) && !NEVER.test(p.comm) && (whole || !lead.has(p.pid))), leaders, whole };
  }

  const markers = (session) => ['frozen', 'frozen.pids'].map((name) => P.join(runDir(session), name));
  const until = () => String(Math.floor(o.now() / 1000) + HOLD_S);

  // rescan() -> a fresh table: what was started while the others were being stopped is found
  // by looking again. -> what thaw() needs, or null when there was nothing to stop.
  async function freeze(target, table, rescan) {
    const { session, panes } = target;
    const group = cgroupOf(session);
    if (group && attempt(() => o.write(P.join(group, 'cgroup.freeze'), '1'))) return { session, mode: 'cgroup', group, whole: true, pids: [], at: o.now() };
    if (platform !== 'linux') return null;
    const stopped = new Map();
    let whole = false, leaders = [];
    let tree = target.tree;
    for (let round = 0; round < 3; round++) {
      const found = freezable({ session, tree, panes }, table);
      whole = found.whole;
      if (!round) {
        leaders = found.leaders.map((p) => p.pid);
        if (!found.targets.length) return null;
        // Before the first signal: the wrapper looks for it as soon as its agent stops.
        if (whole) writeAtomic(markers(session)[0], until());
      }
      const fresh = found.targets.filter((p) => !stopped.has(p.pid));
      if (round && !fresh.length) break;
      for (const p of fresh) {
        if (!alive(p)) continue;
        if (p.state === 'T' || attempt(() => o.kill(p.pid, 'SIGSTOP'))) stopped.set(p.pid, { pid: p.pid, start: p.start, already: p.state === 'T' });
      }
      table = await rescan();
      tree = treeOf(table, panes, childrenOf(table));
    }
    // What was stopped before the guard came (a debugger, the user) stays as it was.
    const pids = [...stopped.values()].filter((p) => !p.already).map(({ pid, start }) => ({ pid, start }));
    if (whole) attempt(() => writeAtomic(markers(session)[1], pids.map((p) => p.pid).join(' ')));
    if (!pids.length) { for (const m of markers(session)) o.remove(m); return null; }
    return { session, mode: 'signal', whole, leaders, pids, at: o.now() };
  }

  // The wrapper wakes the agent itself: it has to be put in the foreground of its terminal too.
  function thaw(frozen) {
    if (frozen.mode === 'cgroup') return attempt(() => o.write(P.join(frozen.group, 'cgroup.freeze'), '0'));
    const leaders = new Set(frozen.whole ? frozen.leaders : []);
    for (const p of [...frozen.pids].reverse()) if (!leaders.has(p.pid) && alive(p)) attempt(() => o.kill(p.pid, 'SIGCONT'));
    for (const m of markers(frozen.session)) attempt(() => o.remove(m));
    return true;
  }
  // A while after thaw(): whoever is still stopped, the agent included, gets the signal itself.
  function settle(frozen) {
    if (frozen.mode === 'cgroup') return 0;
    let left = 0;
    for (const p of [...frozen.pids].reverse()) { const now = alive(p); if (now && now.state === 'T' && attempt(() => o.kill(p.pid, 'SIGCONT'))) left++; }
    return left;
  }
  // Whether it still is: the wrapper takes the marker away when it wakes everything up itself.
  const holds = (frozen) => frozen.mode === 'cgroup' || !frozen.whole || o.exists(markers(frozen.session)[0]);
  // The wrapper wakes everything up by itself when this stops being renewed.
  function renew(frozen) {
    if (frozen.mode === 'signal' && frozen.whole) { try { writeAtomic(markers(frozen.session)[0], until()); } catch (e) { logLimited('guard', e); } }
  }

  return { favourUser, shield, forget, freeze, thaw, holds, settle, renew, freezable, renice };
}

module.exports = { createControl, AGENT_NICE, HEAVY_NICE, AGENT_OOM, HEAVY_OOM, HOLD_S, NEVER };
