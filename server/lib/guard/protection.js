'use strict';
/*
 * Which protections this machine gives the server's user, found out by trying at start:
 *
 *   scope   systemd user scopes: each agent runs in a cgroup of its own with a memory limit and
 *           a CPU share, and can be frozen by the kernel. Needs the user's systemd manager
 *           (`loginctl enable-linger USER`, once, as root).
 *   none    everything else still works: admission, priority, oom_score_adj and SIGSTOP.
 *
 * Nothing here needs root, and an agent is never kept from starting: a scope that cannot be
 * made at start time is skipped (run-agent.sh).
 */
const fs = require('fs');
const P = require('path');
const { MB } = require('./levels');

const TRY_MS = 5000;
const unitOf = (session) => `ghostdev-${session}.scope`;

// One agent may use most of the machine, never all of it: past `high` it is slowed down and
// swapped, at `max` the kernel ends something inside it.
function scopeLimits({ memTotal, limits }) {
  const total = memTotal / MB;
  const high = Math.max(512, Math.round(Math.min(total * 0.5, total - limits.memWarning)));
  return { high, max: Math.max(768, Math.round(Math.min(total * 0.65, total - limits.memContain))), weight: 50 };
}

// exec(cmd, args, { env, timeout }) -> { code }
function createProtection({ env = process.env, platform = process.platform, uid = process.getuid ? process.getuid() : -1, exec, exists = fs.existsSync, read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } }, access = (p) => { try { fs.accessSync(p, fs.constants.W_OK); return true; } catch (e) { return false; } } } = {}) {
  let mode = 'none', why = platform === 'linux' ? 'unchecked' : 'platform';
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const wanted = String(env.GHOSTDEV_GUARD_SCOPES || 'auto').toLowerCase() !== 'off';

  async function detect() {
    if (platform !== 'linux') return mode;
    if (!wanted) { why = 'off'; return mode; }
    if (!exists(P.join(runtime, 'bus'))) { why = 'noManager'; return mode; }
    try {
      // The very thing an agent is started with, around a program that does nothing.
      const r = await exec('systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=ghostdev-probe-${process.pid}.scope`,
        '-p', 'MemoryHigh=256M', '-p', 'CPUWeight=50', 'true'], { env: { XDG_RUNTIME_DIR: runtime }, timeout: TRY_MS });
      if (r.code === 0) { mode = 'scope'; why = null; } else why = 'refused';
    } catch (e) { why = 'refused'; }
    return mode;
  }

  // The words before the agent's own command line, or null.
  function prefix(session, sizes) {
    if (mode !== 'scope') return null;
    return ['env', `XDG_RUNTIME_DIR=${runtime}`, 'systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=${unitOf(session)}`,
      '-p', `MemoryHigh=${sizes.high}M`, '-p', `MemoryMax=${sizes.max}M`, '-p', `CPUWeight=${sizes.weight}`, '--'];
  }

  // The cgroup of a session's agent, when it is one of ours and may be written.
  function cgroupOf(session, pids) {
    for (const pid of pids) {
      const path = (/^0::(.*)$/m.exec(read(`/proc/${pid}/cgroup`)) || [])[1];
      if (!path || P.posix.basename(path) !== unitOf(session)) continue;
      const dir = P.posix.join('/sys/fs/cgroup', path);
      return access(P.posix.join(dir, 'cgroup.freeze')) ? dir : null;
    }
    return null;
  }

  // What is active, for Settings. `oom`: the score of this process and of the tmux server.
  function view() {
    const own = parseInt(read('/proc/self/oom_score_adj'), 10);
    return {
      platform, mode, why,
      freeze: platform !== 'linux' ? 'none' : mode === 'scope' ? 'cgroup' : 'signal',
      priority: true, limits: mode === 'scope',
      oom: platform === 'linux' ? { server: Number.isNaN(own) ? null : own, agents: true } : null
    };
  }

  return { detect, prefix, cgroupOf, view, mode: () => mode };
}

module.exports = { createProtection, scopeLimits, unitOf };
