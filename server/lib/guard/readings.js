'use strict';
/*
 * What the machine has left, read cheaply: no child process, a handful of small files on Linux
 * and what Node knows elsewhere. Everything it reads comes in through `source`, so the tests
 * feed it text and never load a machine.
 *
 * One reading:
 *   { at, cores, cpu, load1, memTotal, memAvailable, swapTotal, swapUsed, swapInRate,
 *     psi: { cpu, memory, io: { some, full } } | null, disks: [{ id, total, free }], pids: { used, max } | null }
 * Bytes, bytes per second and percentages; null is "this system does not say".
 */
const fsp = require('fs').promises;
const os = require('os');

const PAGE = 4096;
const CGROUP = '/sys/fs/cgroup';

const readFile = (path) => fsp.readFile(path, 'utf8').catch(() => '');

const defaultSource = {
  platform: process.platform,
  read: readFile,
  readdir: (path) => fsp.readdir(path).catch(() => []),
  statfs: (path) => (fsp.statfs ? fsp.statfs(path) : Promise.reject(new Error('no statfs'))),
  cpus: () => os.cpus(),
  loadavg: () => os.loadavg(),
  freemem: () => os.freemem(),
  totalmem: () => os.totalmem(),
  now: Date.now
};

const kb = (text, name) => {
  const m = new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text);
  return m ? Number(m[1]) * 1024 : null;
};
const parseMeminfo = (text) => {
  const total = kb(text, 'MemTotal');
  if (!total) return null;
  const available = kb(text, 'MemAvailable');
  const swapTotal = kb(text, 'SwapTotal') || 0;
  // Before Linux 3.14 there is no MemAvailable: what is free or can be dropped.
  return { total, available: available === null ? (kb(text, 'MemFree') || 0) + (kb(text, 'Cached') || 0) : available, swapTotal, swapUsed: Math.max(0, swapTotal - (kb(text, 'SwapFree') || 0)) };
};

// "some avg10=1.23 avg60=... total=..." and, below it, "full ...".
function parsePressure(text) {
  const avg = (kind) => {
    const m = new RegExp(`^${kind} avg10=([\\d.]+)`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const some = avg('some');
  return some === null ? null : { some, full: avg('full') || 0 };
}

// The first line of /proc/stat, or the same from os.cpus().
function cpuTimes(stat, cpus) {
  if (stat.startsWith('cpu ')) {
    const f = stat.split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number); // guest time is in user time already
    return { idle: (f[3] || 0) + (f[4] || 0), total: f.reduce((a, b) => a + b, 0) };
  }
  let idle = 0, total = 0;
  for (const { times } of cpus) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

const wholeNumber = (text) => (/^\d+\s*$/.test(text) ? Number(text) : null); // "max" is no number

// dirs: [{ id, path }] whose volumes are watched.
function createReadings({ source = {}, dirs = [] } = {}) {
  const s = Object.assign({}, defaultSource, source);
  let cpuBefore = null, cpuPct = null, swapBefore = null, disks = [], disksAt = -Infinity;

  async function readDisks(now) {
    if (now - disksAt < 30000) return disks;
    disksAt = now;
    const seen = new Set();
    const found = [];
    for (const dir of dirs) {
      try {
        const v = await s.statfs(dir.path);
        const disk = { id: dir.id, total: v.blocks * v.bsize, free: v.bavail * v.bsize };
        const key = `${disk.total} ${v.type}`; // two folders of one volume are one line
        if (!disk.total || seen.has(key)) continue;
        seen.add(key);
        found.push(disk);
      } catch (e) { /* not there yet, or no such call */ }
    }
    disks = found;
    return disks;
  }

  // Pages read back from swap. A container sees the counter of the whole host in /proc/vmstat,
  // so its own cgroup is asked first; the root cgroup of a real machine has no such line.
  const swappedIn = (memoryStat, vmstat, inCgroup) => {
    const m = /^pswpin (\d+)/m.exec(memoryStat) || (inCgroup ? null : /^pswpin (\d+)/m.exec(vmstat));
    return m ? Number(m[1]) * PAGE : null;
  };

  async function sample() {
    const at = s.now();
    const cpus = s.cpus();
    const linux = s.platform === 'linux';
    const get = (path) => (linux ? s.read(path) : Promise.resolve(''));
    const [stat, meminfo, loadavg, vmstat, current, max, memoryStat, pidsMax, pidsNow, pidMax, ...pressure] = await Promise.all([
      get('/proc/stat'), get('/proc/meminfo'), get('/proc/loadavg'), get('/proc/vmstat'),
      get(`${CGROUP}/memory.current`), get(`${CGROUP}/memory.max`), get(`${CGROUP}/memory.stat`),
      get(`${CGROUP}/pids.max`), get(`${CGROUP}/pids.current`), get('/proc/sys/kernel/pid_max'),
      ...['cpu', 'memory', 'io'].flatMap((kind) => [get(`${CGROUP}/${kind}.pressure`), get(`/proc/pressure/${kind}`)])
    ]);

    const times = cpuTimes(stat, cpus);
    if (cpuBefore && times.total > cpuBefore.total) {
      cpuPct = Math.round(Math.max(0, Math.min(100, (1 - (times.idle - cpuBefore.idle) / (times.total - cpuBefore.total)) * 100)));
    }
    cpuBefore = times;

    let mem = parseMeminfo(meminfo) || { total: s.totalmem(), available: s.freemem(), swapTotal: 0, swapUsed: 0 };
    const limit = wholeNumber(max), used = wholeNumber(current);
    if (limit && used !== null && limit < mem.total) {
      // A limit of the container (Docker): what the kernel can drop again counts as available.
      const file = Number((/^inactive_file (\d+)/m.exec(memoryStat) || [0, 0])[1]);
      mem = Object.assign({}, mem, { total: limit, available: Math.min(mem.available, Math.max(0, limit - used + file)) });
    }

    let swapInRate = null;
    const swapped = swappedIn(memoryStat, vmstat, current !== '');
    if (swapped !== null) {
      if (swapBefore && at > swapBefore.at && swapped >= swapBefore.bytes) swapInRate = Math.round((swapped - swapBefore.bytes) / ((at - swapBefore.at) / 1000));
      swapBefore = { at, bytes: swapped };
    }

    const psiOf = (i) => parsePressure(pressure[i * 2]) || parsePressure(pressure[i * 2 + 1]);
    const psi = { cpu: psiOf(0), memory: psiOf(1), io: psiOf(2) };
    const load = parseFloat(loadavg);
    const limitPids = wholeNumber(pidsMax);
    return {
      at, cores: Math.max(1, cpus.length), cpu: cpuPct,
      // Windows has no load average: os.loadavg() is all zeros there.
      load1: Number.isFinite(load) ? load : s.platform === 'win32' || linux ? null : s.loadavg()[0],
      memTotal: mem.total, memAvailable: mem.available, swapTotal: mem.swapTotal, swapUsed: mem.swapUsed, swapInRate,
      psi: psi.cpu || psi.memory || psi.io ? psi : null,
      disks: await readDisks(at),
      pids: wholeNumber(pidsNow) !== null ? { used: wholeNumber(pidsNow), max: limitPids || wholeNumber(pidMax) || null } : null
    };
  }

  return { sample, source: s };
}

module.exports = { createReadings, parseMeminfo, parsePressure, cpuTimes, defaultSource };
