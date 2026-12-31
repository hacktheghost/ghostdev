'use strict';
/*
 * From a reading to a level: normal, warning, contain or emergency, with the reasons in plain
 * words. Pure functions and one small state machine that keeps the level from flapping: it
 * rises after the reading has held for a moment, and falls one step at a time, only when the
 * reading is clearly better than what raised it and has been for a while.
 */
const LEVELS = ['normal', 'warning', 'contain', 'emergency'];
const rank = (level) => LEVELS.indexOf(level);

const MB = 1024 * 1024, GB = 1024 * MB;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundTo = (v, step) => Math.round(v / step) * step;

// What the user may set, with the range each may have. Everything else follows the machine.
const RANGES = {
  memWarning: [64, 1 << 22], memContain: [64, 1 << 22], memEmergency: [32, 1 << 22], // MB available
  loadWarning: [0.2, 20], loadContain: [0.2, 40], loadEmergency: [0.2, 80],         // per core
  diskWarning: [64, 1 << 24], diskContain: [32, 1 << 24]                            // MB free
};
const TIERS = [['memWarning', 'memContain', 'memEmergency', -1], ['loadWarning', 'loadContain', 'loadEmergency', 1], ['diskWarning', 'diskContain', null, -1]];

// The thresholds of this machine: MB, load per core.
function defaultLimits({ memTotal, disks = [] }) {
  const total = memTotal / MB;
  const mem = (share, lo, hi) => roundTo(Math.min(clamp(total * share, lo, hi), total * share * 1.6), 16);
  const smallest = disks.length ? Math.min(...disks.map((d) => d.total)) / MB : 100 * 1024;
  return {
    memWarning: mem(0.20, 1024, 8192), memContain: mem(0.12, 640, 5120), memEmergency: mem(0.06, 320, 2560),
    loadWarning: 1.1, loadContain: 1.6, loadEmergency: 2.4,
    diskWarning: roundTo(clamp(smallest * 0.05, 512, 10240), 16), diskContain: roundTo(clamp(smallest * 0.015, 256, 3072), 16)
  };
}

// The problems of a set of thresholds, as [key, message]; empty when it can be used.
function limitProblems(limits) {
  const problems = [];
  for (const [key, [lo, hi]] of Object.entries(RANGES)) {
    if (!(typeof limits[key] === 'number' && limits[key] >= lo && limits[key] <= hi)) problems.push([key, `${key} must be a number from ${lo} to ${hi}`]);
  }
  for (const [a, b, c, way] of TIERS) {
    for (const [first, second] of [[a, b], [b, c]]) if (second && (limits[second] - limits[first]) * way <= 0) problems.push([second, `${second} must be ${way > 0 ? 'above' : 'below'} ${first}`]);
  }
  return problems;
}

const gb = (bytes) => Math.round(bytes / GB * 10) / 10;

// The reasons of a reading, worst first. `ease` > 1 makes every threshold stricter: that is how
// far the reading has to have recovered before a level is left.
function assess(reading, limits, ease = 1) {
  const reasons = [];
  const add = (level, code, params) => reasons.push({ level, code, params });
  const { psi, cpu, cores } = reading;
  const available = reading.memAvailable / MB;
  const psiMem = psi && psi.memory, psiIo = psi && psi.io, psiCpu = psi && psi.cpu;

  const below = (value, warning, contain, emergency) => (emergency !== null && value < emergency * ease ? 'emergency' : value < contain * ease ? 'contain' : value < warning * ease ? 'warning' : null);
  const above = (value, warning, contain, emergency) => (value === null || value === undefined ? null
    : emergency !== null && value >= emergency / ease ? 'emergency' : contain !== null && value >= contain / ease ? 'contain' : value >= warning / ease ? 'warning' : null);

  const swapUsed = reading.swapTotal ? reading.swapUsed / reading.swapTotal : 0;
  const memory = below(available, limits.memWarning, limits.memContain, limits.memEmergency);
  if (memory) add(memory, 'memory', { available: gb(reading.memAvailable), total: gb(reading.memTotal) });

  // Swap matters while memory is short; pages of idle programs that sit there harm nobody.
  if (available < limits.memWarning * 1.5 * ease) {
    const full = above(swapUsed * 100, 70, 88, 97);
    if (full && reading.swapTotal) add(full, 'swap', { used: gb(reading.swapUsed), total: gb(reading.swapTotal) });
    const back = above(reading.swapInRate === null ? null : reading.swapInRate / MB, 20, 80, null);
    if (back) add(back, 'swapping', { rate: Math.round(reading.swapInRate / MB) });
  }
  // The share of the last ten seconds in which some (or all) programs waited for memory.
  const stalled = psiMem && [above(psiMem.some, 15, 40, null), above(psiMem.full, 8, 20, 45)].filter(Boolean).sort((a, b) => rank(b) - rank(a))[0];
  if (stalled) add(stalled, 'stall', { pct: Math.round(Math.max(psiMem.full, psiMem.some)) });

  // A load average may be that of the whole host (a container), and it counts programs that
  // wait for a disk: past the first step this machine has to be busy itself.
  if (reading.load1 !== null && reading.load1 !== undefined) {
    const busy = (cpu !== null && cpu >= 80 / ease) || (psiCpu && psiCpu.some >= 40 / ease) || (psiIo && psiIo.full >= 25 / ease) || !!stalled;
    let level = above(reading.load1 / cores, limits.loadWarning, limits.loadContain, limits.loadEmergency);
    if (level && !busy) level = null;
    if (level) add(level, 'load', { load: Math.round(reading.load1 * 10) / 10, cores });
  } else if (cpu !== null && cpu >= 97 / ease) add('warning', 'cpu', { pct: cpu });
  const waiting = psiIo && above(psiIo.full, 40, 70, null);
  if (waiting) add(waiting, 'io', { pct: Math.round(psiIo.full) });

  // A full disk is not helped by freezing anybody: it stops new work and says so.
  for (const disk of reading.disks || []) {
    const level = below(disk.free / MB, limits.diskWarning, limits.diskContain, null);
    if (level) add(level, 'disk', { disk: disk.id, free: gb(disk.free), total: gb(disk.total) });
  }
  if (reading.pids && reading.pids.max) {
    const level = above(reading.pids.used / reading.pids.max * 100, 80, 92, null);
    if (level) add(level, 'pids', { used: reading.pids.used, max: reading.pids.max });
  }
  reasons.sort((a, b) => rank(b.level) - rank(a.level));
  return { level: reasons.length ? reasons[0].level : 'normal', reasons };
}

const RISE_MS = { warning: 8000, contain: 6000, emergency: 3000 };
const FALL_MS = { warning: 30000, contain: 45000, emergency: 30000 };
const EASE = 1.15;

// observe(reading) -> { level, reasons, since, changed, from }
function createLevels({ limits, rise = RISE_MS, fall = FALL_MS, ease = EASE }) {
  let level = 'normal', since = 0, reasons = [];
  const above = {};        // level -> since when readings have been at least that bad
  let better = null;       // since when readings have been clearly better than this level

  function observe(reading) {
    const at = reading.at;
    if (!since) since = at;
    const now = assess(reading, limits());
    const strict = assess(reading, limits(), ease);
    const from = level;
    for (const l of LEVELS.slice(1)) {
      if (rank(now.level) >= rank(l)) { if (above[l] === undefined) above[l] = at; }
      else delete above[l];
    }
    const risen = LEVELS.slice(1).filter((l) => rank(l) > rank(level) && above[l] !== undefined && at - above[l] >= rise[l]).pop();
    if (risen) {
      level = risen;
      since = at;
      better = null;
    } else if (rank(strict.level) < rank(level)) {
      if (better === null) better = at;
      if (at - better >= fall[level]) {
        level = LEVELS[rank(level) - 1];
        since = at;
        better = at; // the next step down takes its own time
      }
    } else better = null;

    // Why it is at this level now: what is past a threshold, or nearly still.
    reasons = (now.reasons.length ? now : strict).reasons;
    return { level, reasons, since, from, changed: from !== level, raw: now.level };
  }

  return { observe, now: () => ({ level, reasons, since }) };
}

const SAY = {
  memory: (p) => `${p.available} GB of memory available of ${p.total}`,
  swap: (p) => `${p.used} of ${p.total} GB of swap in use`,
  swapping: (p) => `${p.rate} MB/s are read back from swap`,
  stall: (p) => `programs wait for memory ${p.pct}% of the time`,
  load: (p) => `load ${p.load} on ${p.cores} cores`,
  cpu: (p) => `the processor is ${p.pct}% busy`,
  io: (p) => `everything waits for the disk ${p.pct}% of the time`,
  disk: (p) => `${p.free} GB free on the disk of the ${p.disk === 'worktrees' ? 'worktrees' : 'ghostdev state'}`,
  pids: (p) => `${p.used} of ${p.max} processes`
};
const sayReason = (r) => (SAY[r.code] ? SAY[r.code](r.params) : r.code);
const sayReasons = (reasons) => reasons.slice(0, 3).map(sayReason).join(', ');

module.exports = { LEVELS, rank, defaultLimits, limitProblems, assess, createLevels, sayReasons, RANGES, RISE_MS, FALL_MS, MB, GB };
