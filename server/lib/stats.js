'use strict';
// Machine stats for /stats: local CPU/memory/disk, addresses, and the optional host provider.
const https = require('https');
const fsp = require('fs').promises;
const os = require('os');
const P = require('path');
const { execFile } = require('child_process');
const { cached, logLimited, withTimeout, readText } = require('./util');
const { run, which } = require('./exec');

function localIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return '127.0.0.1';
}

// Busy share of all cores between two readings, from os.cpus(): where there is no /proc/stat.
function osCpuTimes(cpus) {
  let idle = 0, total = 0;
  for (const { times } of cpus) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function cpuSampler({ read = readText, cpus = os.cpus } = {}) {
  let prev = null, at = 0, pct = 0;
  return async () => {
    if (prev && Date.now() - at < 1000) return pct; // short windows are just noise
    at = Date.now();
    const line = (await read('/proc/stat')).split('\n')[0];
    const p = line.trim().split(/\s+/).slice(1).map(Number);
    const cur = line ? { idle: (p[3] || 0) + (p[4] || 0), total: p.reduce((a, b) => a + b, 0) } : osCpuTimes(cpus());
    if (prev && cur.total > prev.total) {
      pct = Math.round(Math.max(0, Math.min(100, (1 - (cur.idle - prev.idle) / (cur.total - prev.total)) * 100)));
    }
    prev = cur;
    return pct;
  };
}

async function localMem({ read = readText } = {}) { // cgroup v2 if limited, else /proc/meminfo, else what Node knows
  const cur = parseInt(await read('/sys/fs/cgroup/memory.current'), 10);
  const max = parseInt(await read('/sys/fs/cgroup/memory.max'), 10);
  if (max && !isNaN(cur)) return { used: cur, total: max };
  const mi = await read('/proc/meminfo');
  const tot = (mi.match(/MemTotal:\s+(\d+)/) || [])[1] * 1024;
  const av = (mi.match(/MemAvailable:\s+(\d+)/) || [])[1] * 1024;
  return tot ? { used: tot - av, total: tot } : { used: os.totalmem() - os.freemem(), total: os.totalmem() };
}

// The volume of "/"; on Windows, where there are several, the one of the home directory.
const diskRoot = (platform = process.platform, home = os.homedir()) => (platform === 'win32' ? P.win32.parse(home).root || 'C:\\' : '/');

async function localDisk({ platform = process.platform, statfs = fsp.statfs && fsp.statfs.bind(fsp) } = {}) {
  try {
    if (statfs) {
      const s = await statfs(diskRoot(platform));
      return { used: (s.blocks - s.bfree) * s.bsize, total: s.blocks * s.bsize };
    }
    const out = await new Promise((res, rej) => execFile('df', ['-kP', '/'], (e, o) => (e ? rej(e) : res(o))));
    const f = out.trim().split('\n')[1].split(/\s+/);
    return { used: f[2] * 1024, total: f[1] * 1024 };
  } catch (e) { return { used: 0, total: 0 }; }
}

// Windows has no load average (os.loadavg() is all zeros there): it is left out.
async function loadAndUptime({ platform = process.platform, read = readText } = {}) {
  const up = parseFloat(await read('/proc/uptime'));
  const uptime = Math.round(up || os.uptime());
  if (platform === 'win32') return { uptime };
  const l = (await read('/proc/loadavg')).split(' ').slice(0, 3).map(Number);
  return { load: l.length === 3 ? l : os.loadavg(), uptime };
}

// Built-in Proxmox host provider (READ-ONLY API token).
function proxmoxProvider(pve) {
  let node = pve.node || null;
  const get = (path) => new Promise((resolve, reject) => {
    const req = https.request({
      host: pve.host, port: 8006, path: '/api2/json' + path,
      rejectUnauthorized: false, timeout: 6000,
      headers: { Authorization: `PVEAPIToken=${pve.tokenId}=${pve.secret}` }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString()).data); }
        catch (e) { reject(new Error('bad Proxmox response (http ' + res.statusCode + ')')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
  return async () => {
    if (!node) { const n = await get('/nodes'); node = (n && n[0] && n[0].node) || 'pve'; }
    const s = await get(`/nodes/${encodeURIComponent(node)}/status`);
    return {
      cpu: Math.round((s.cpu || 0) * 100),
      mem: { used: s.memory.used, total: s.memory.total },
      disk: { used: s.rootfs.used, total: s.rootfs.total },
      node
    };
  };
}

// null when no provider is configured, else () => Promise<stats | {error:true}>.
function hostStatsSource(cfg) {
  let provider = null;
  if (cfg.hostModule) {
    try {
      const mod = require(cfg.hostModule);
      if (typeof mod.hostStats !== 'function') throw new Error('module does not export hostStats()');
      provider = mod.hostStats;
    } catch (e) {
      logLimited('host-stats', e);
      provider = () => { throw e; };
    }
  } else if (cfg.pve.enabled && cfg.pve.host && cfg.pve.tokenId && cfg.pve.secret) {
    provider = proxmoxProvider(cfg.pve);
  }
  if (!provider) return null;
  return cached(5000, async () => {
    try {
      const r = await withTimeout(Promise.resolve().then(provider), 8000);
      if (!r || !r.mem || !r.disk) throw new Error('provider returned an invalid result');
      return r;
    } catch (e) { logLimited('host-stats', e); return { error: true }; }
  });
}

function publicIp() { // fire and forget; cached 5 min
  let ip = null, at = 0;
  return () => {
    if (!at || Date.now() - at >= 5 * 60 * 1000) {
      at = Date.now();
      https.get('https://api.ipify.org', { timeout: 5000 }, (res) => {
        let b = '';
        res.on('data', (c) => { b += c; });
        res.on('error', () => {});
        res.on('end', () => { if (/^[0-9.]+$/.test(b.trim())) ip = b.trim(); });
      }).on('timeout', function () { this.destroy(); }).on('error', () => {});
    }
    return ip;
  };
}

// The version an agent CLI reports: at startup, then hourly; never blocks a request.
function cliVersion(cfg, resolvePath, name) {
  let version = null, at = 0;
  const refresh = async () => {
    const path = await resolvePath();
    const bin = await which(name, path);
    if (!bin) { version = null; return; }
    // run(), not execFile(): on Windows an npm-installed CLI is a batch file (claude.cmd).
    run(bin, ['--version'], { timeout: 10000, baseEnv: cfg.env, env: { PATH: path } }).then(
      (r) => { version = r.code === 0 ? (r.stdout.match(/\d+\.\d+\.\d+\S*/) || [null])[0] : null; },
      () => { version = null; });
  };
  return () => {
    if (!at || Date.now() - at >= 3600 * 1000) {
      at = Date.now();
      refresh().catch((e) => logLimited(name + '-version', e));
    }
    return version;
  };
}

function createStats(cfg, { version, resolvePath, tmuxSocket = cfg.tmuxSocketName ?? null, touchScroll = async () => false }) {
  const hostSource = hostStatsSource(cfg);
  const cpu = cpuSampler();
  const disk = cached(30000, () => localDisk());
  const pubIp = publicIp();
  const claude = cliVersion(cfg, resolvePath, 'claude');
  const antigravity = cliVersion(cfg, resolvePath, 'agy');
  cpu();
  claude();
  antigravity();

  return async function stats() {
    const ips = { ct: localIp() };
    if (cfg.showPublicIp) ips.public = pubIp() || '–';
    const [c, mem, d, lu, host, fine] = await Promise.all([cpu(), localMem(), disk(), loadAndUptime(), hostSource && hostSource(), touchScroll()]);
    const out = {
      label: cfg.label, version, files: cfg.filesEnabled, filesRw: cfg.filesEnabled && cfg.filesRw, fetchUrl: cfg.fetchUrl,
      tmuxSocket, touchScroll: fine,
      ct: Object.assign({ cpu: c, mem, disk: d }, lu), ips, claudeVersion: claude(), antigravityVersion: antigravity(), ts: Date.now()
    };
    if (host) {
      const { ip, ...rest } = host;
      out.host = rest;
      if (!host.error && (ip || cfg.pve.host)) ips.host = ip || cfg.pve.host;
    }
    return out;
  };
}

module.exports = { createStats, cpuSampler, localMem, localDisk, loadAndUptime, diskRoot };
