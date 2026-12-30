'use strict';
// What plan.js needs to know about this machine. Reads and asks; changes nothing (on Windows a
// folder's rights can only be told by making an empty folder in it, which is removed at once).
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const https = require('https');
const { run, which, whichAll } = require('../exec');
const { cached } = require('../util');
const { CATALOG } = require('./catalog');
const { proxyOf } = require('./runtime');
const { redact } = require('./classify');

const fsp = fs.promises;
const TOOLS = { posix: ['npm', 'node', 'curl', 'wget', 'bash', 'tar', 'unzip', 'brew'], win32: ['npm', 'node', 'powershell', 'winget'] };
const PROBE_MS = 4000;

const envGet = (env, name) => env[name] || env[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())] || '';

// The nearest folder that exists on the way to `dir`.
async function existing(dir) {
  for (let at = dir; ; at = P.dirname(at)) {
    try { if ((await fsp.stat(at)).isDirectory()) return at; } catch (e) { /* further up */ }
    if (P.dirname(at) === at) return at;
  }
}

// Can this user create files in `dir`, or create `dir`?
async function writable(dir, platform = process.platform) {
  const at = await existing(dir);
  try {
    if (platform !== 'win32') { await fsp.access(at, fs.constants.W_OK | fs.constants.X_OK); return true; }
    await fsp.rmdir(await fsp.mkdtemp(P.join(at, '.ghostdev-')));
    return true;
  } catch (e) { return false; }
}

const freeMb = async (dir) => {
  try { const s = await fsp.statfs(await existing(dir)); return Math.floor((s.bavail * s.bsize) / (1 << 20)); } catch (e) { return null; }
};

// Any answer at all means the host can be reached. `override`: the loopback registry of the
// tests, which is asked instead: 404 there means "not said".
function reachable(host, override) {
  return new Promise((resolve) => {
    const url = override ? `${override}/-/host/${host}` : `https://${host}/`;
    const req = (override ? http : https).request(url, { method: 'HEAD', agent: false, timeout: PROBE_MS }, (res) => {
      res.destroy();
      resolve(override ? (res.statusCode === 404 ? null : res.statusCode === 200) : true);
    });
    const deadline = setTimeout(() => req.destroy(new Error('timed out')), PROBE_MS);
    req.on('close', () => clearTimeout(deadline));
    // A certificate this Node refuses is still an answer; the installer may trust another store.
    req.on('error', (e) => resolve(/CERT|SELF_SIGNED|ISSUER/i.test(e.code || '') ? true : false));
    req.end();
  });
}

/**
 * How a copy of a command got where it is: { path, kind, prefix, manager, writable }.
 * kind: 'private' and 'prefix' (ghostdev's), 'npm', 'brew', 'winget', 'manager', or 'unknown', which
 * includes the vendors' own installers.
 */
async function originOf(file, { entry, dirs, platform = process.platform, realpath = fsp.realpath, isDir, canWrite = writable }) {
  const win = platform === 'win32';
  const path = win ? P.win32 : P.posix;
  const real = await realpath(file).catch(() => file);
  const folder = path.dirname(file);
  const same = (a, b) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
  const made = (kind, more = {}) => Object.assign({ path: file, kind, prefix: null, manager: null, writable: null }, more);
  if (same(folder, dirs.bins[0])) return made('private');
  if (same(folder, dirs.bins[1])) return made('prefix', { prefix: dirs.npm });
  const slashed = real.replace(/\\/g, '/');
  if (/\/(Cellar|Caskroom)\//.test(slashed)) return made('brew');
  if (/\/WinGet\/(Links|Packages)\//i.test(slashed + '/') || /\/WinGet\/Links\//i.test(file.replace(/\\/g, '/'))) return made('winget');
  if (/\/\.?volta\//i.test(slashed)) return made('manager', { manager: 'volta' });
  if (/\/\.bun\//.test(slashed)) return made('manager', { manager: 'bun' });
  if (/\/(\.asdf|mise)\/shims\//.test(file.replace(/\\/g, '/'))) return made('unknown');
  if (entry.npm) {
    if (win) {
      if (await isDir(path.join(folder, 'node_modules', entry.npm))) return made('npm', { prefix: folder, writable: await canWrite(folder, platform) });
    } else {
      const at = real.indexOf(`/lib/node_modules/${entry.npm}/`);
      if (at > 0) {
        const prefix = real.slice(0, at);
        return made('npm', { prefix, writable: await canWrite(prefix + '/lib/node_modules', platform) && await canWrite(prefix + '/bin', platform) });
      }
    }
  }
  return made('unknown');
}

function createFacts({ cfg, dirs, runtime, machine, resolvePath, searchPath, engines, sessionsOf = () => [], registry = null, ask = true, runCmd = run }) {
  const env = cfg.env;
  const { platform } = machine;
  const win = platform === 'win32';
  const home = win ? envGet(env, 'USERPROFILE') || os.homedir() : env.HOME || os.homedir();
  const isDir = (dir) => fsp.stat(dir).then((s) => s.isDirectory(), () => false);

  const system = cached(60 * 1000, async () => {
    const path = await resolvePath();
    const tools = {};
    for (const name of TOOLS[win ? 'win32' : 'posix']) tools[name] = await which(name, path);
    const base = Object.assign({}, env, { PATH: path });
    const say = async (file, args) => {
      if (!file) return '';
      try { const r = await runCmd(file, args, { timeout: 10000, baseEnv: base, cwd: os.tmpdir(), maxBuffer: 1 << 16 }); return r.code === 0 ? r.stdout.trim().split('\n').pop().trim() : ''; } catch (e) { return ''; }
    };
    const [nodeVersion, npmVersion, prefix, policy] = await Promise.all([
      say(tools.node, ['--version']), say(tools.npm, ['--version']), say(tools.npm, ['prefix', '-g']),
      win ? say(tools.powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-ExecutionPolicy']) : ''
    ]);
    let npm = null;
    if (tools.npm && npmVersion) {
      const okay = !!prefix && (win ? await writable(prefix, platform) : await writable(P.join(prefix, 'lib', 'node_modules')) && await writable(P.join(prefix, 'bin')));
      npm = { version: npmVersion, prefix: prefix || null, writable: okay };
    }
    return { tools, npm, node: /^v?\d+\.\d+/.test(nodeVersion) ? { version: nodeVersion.replace(/^v/, '') } : null, policy: policy || null, path: path.split(P.delimiter) };
  });
  const probes = new Map(); // host -> cached answer
  const probe = (host) => {
    if (!probes.has(host)) probes.set(host, cached(60 * 1000, () => reachable(host, registry)));
    return probes.get(host)();
  };

  return {
    // Forget what an installation or the user may have changed.
    forget() { system.invalidate(); for (const p of probes.values()) p.invalidate(); },
    system,
    async of(def, { problem = null } = {}) {
      const entry = CATALOG[def.id];
      const [sys, range, own] = await Promise.all([system(), entry.npm ? engines(def) : null, runtime.installed()]);
      const proxy = proxyOf(env);
      const vendor = entry.vendor && ask && !proxy ? await probe(entry.vendor.host) : null;
      const copies = [];
      for (const file of await whichAll(def.command, await searchPath(), { platform })) copies.push(await originOf(file, { entry, dirs, platform, isDir }));
      return {
        platform, arch: machine.arch, musl: machine.musl, home, dirs,
        env: { LOCALAPPDATA: envGet(env, 'LOCALAPPDATA'), ProgramFiles: envGet(env, 'ProgramFiles') },
        tools: sys.tools, node: sys.node, npm: sys.npm, path: sys.path, policy: sys.policy,
        engines: (range && range.engines) || null, runtime: own, privateNode: runtime.pick((range && range.engines) || entry.engines),
        net: { registry: !entry.npm || !ask || proxy ? null : range.ok, vendor },
        proxy: proxy ? redact(proxy) : null, freeMb: await freeMb(dirs.root), copies, problem, sessions: sessionsOf(def.id)
      };
    }
  };
}

// The C library is musl on Alpine and its relatives.
function machineOf(platform = process.platform, arch = process.arch) {
  let musl = false;
  if (platform === 'linux') { try { musl = fs.readdirSync('/lib').some((f) => f.startsWith('ld-musl-')); } catch (e) { /* no /lib */ } }
  return { platform, arch, musl };
}

module.exports = { createFacts, originOf, writable, machineOf };
