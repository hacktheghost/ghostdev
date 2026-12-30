'use strict';
// A private Node for the agent CLIs that need a newer one than the machine has: the official
// archive for this platform, checked against the SHA-256 the release publishes, unpacked below
// the state directory. Only ever downloaded because the user asked for it.
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { HttpError } = require('../http');
const { run, which } = require('../exec');
const { logLimited, renameRetry } = require('../util');
const { satisfies } = require('./engines');

const fsp = fs.promises;
const DIST = 'https://nodejs.org/dist';
// Long-term support lines, the one tried first in front. 24 is supported until April 2028.
const LINES = [24, 22, 26];
const DOWNLOAD_MB = 60;
const MAX_BYTES = 200 * 1024 * 1024;
const IDLE_MS = 30000;
const NAME_RE = /^node-v(\d+\.\d+\.\d+)-[a-z0-9-]+\.(?:tar\.gz|zip)$/;

// Which build of a release fits, or null when none is published for this machine.
function buildName({ platform, arch, musl }) {
  if (platform === 'win32') return ['x64', 'arm64'].includes(arch) ? `win-${arch}.zip` : null;
  if (platform === 'darwin') return ['x64', 'arm64'].includes(arch) ? `darwin-${arch}.tar.gz` : null;
  if (platform !== 'linux') return null;
  if (musl) return arch === 'x64' ? 'linux-x64-musl.tar.gz' : null;
  return ['x64', 'arm64'].includes(arch) ? `linux-${arch}.tar.gz` : null;
}

// { major, mb } of the line that satisfies `range`, or null.
function pickLine(machine, range) {
  if (!buildName(machine)) return null;
  const major = LINES.find((n) => !range || satisfies(`${n}.999.0`, range) !== false);
  return major ? { major, mb: DOWNLOAD_MB } : null;
}

// As the registry override (agent-versions.js): only an address of this machine, for the tests.
function distBase(env = {}) {
  try {
    const u = new URL(String(env.GHOSTDEV_NODE_DIST || ''));
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return u.origin;
  } catch (e) { /* none */ }
  return DIST;
}

const failure = (code, message, params = {}) => Object.assign(new Error(message), { setup: { code, params } });

const proxyOf = (env) => env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '';

function open(url, { headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).get(url, { headers, agent: false, signal }, resolve);
    req.setTimeout(IDLE_MS, () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
  });
}

async function text(url, signal) {
  const res = await open(url, { signal });
  if (res.statusCode !== 200) { res.destroy(); throw failure('http', `${url} answered ${res.statusCode}`, { status: res.statusCode }); }
  let out = '';
  for await (const chunk of res) { out += chunk; if (out.length > 1 << 20) throw failure('http', 'answer too large'); }
  return out;
}

const sha256 = async (file) => {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};

function createRuntime({ dirs, env = process.env, machine, resolvePath = async () => env.PATH || env.Path || '', changed = () => {}, runCmd = run }) {
  const base = distBase(env);
  const win = machine.platform === 'win32';
  const versionFile = P.join(dirs.node, '.ghostdev-version');
  let state = { status: 'none', version: null, received: 0, total: 0, error: null };
  let job = null; // { controller, promise }

  const set = (next) => { state = Object.assign({}, state, next); changed(); };

  async function installed() {
    try {
      const version = (await fsp.readFile(versionFile, 'utf8')).trim();
      await fsp.access(dirs.nodeExe, fs.constants.X_OK);
      return { version };
    } catch (e) { return null; }
  }

  // Node's own client knows nothing of HTTPS_PROXY: behind a proxy, curl does the asking.
  async function viaCurl() {
    if (!proxyOf(env)) return null;
    return which(win ? 'curl.exe' : 'curl', await resolvePath());
  }
  async function curl(file, args) {
    const res = await runCmd(file, ['-fsSL', '--connect-timeout', '20', ...args], { timeout: 15 * 60 * 1000, baseEnv: env, maxBuffer: 1 << 20 });
    if (res.code === 23) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    if (res.code !== 0) throw new Error(res.stderr.trim().slice(0, 300) || `curl ended with ${res.code}`);
    return res.stdout;
  }

  async function sums(url, signal) {
    const file = await viaCurl();
    return file ? curl(file, [url]) : text(url, signal);
  }

  // The archive, continued from where an interrupted download stopped.
  async function fetchFile(url, part, signal) {
    const file = await viaCurl();
    if (file) {
      const timer = setInterval(() => fsp.stat(part).then((s) => { state.received = s.size; changed(); }, () => {}), 800);
      try { await curl(file, ['--max-filesize', String(MAX_BYTES), '-C', '-', '-o', part, url]); } finally { clearInterval(timer); }
      signal.throwIfAborted();
      return;
    }
    let have = await fsp.stat(part).then((s) => s.size, () => 0);
    let res = await open(url, { signal, headers: have ? { range: `bytes=${have}-` } : {} });
    if (res.statusCode === 416) { res.destroy(); return; } // it was complete: the checksum decides
    if (res.statusCode === 200) have = 0;
    else if (res.statusCode !== 206) { res.destroy(); throw failure('http', `${url} answered ${res.statusCode}`, { status: res.statusCode }); }
    const total = have + Number(res.headers['content-length'] || 0);
    if (total > MAX_BYTES) { res.destroy(); throw failure('http', 'archive too large'); }
    set({ received: have, total });
    const out = await fsp.open(part, have ? 'a' : 'w', 0o600);
    let shown = Date.now();
    try {
      for await (const chunk of res) {
        await out.write(chunk);
        have += chunk.length;
        if (have > MAX_BYTES) throw failure('http', 'archive too large');
        state.received = have;
        if (Date.now() - shown > 400) { shown = Date.now(); changed(); }
      }
    } finally { await out.close(); }
    if (total && have < total) throw Object.assign(new Error('the connection closed early'), { code: 'ECONNRESET' });
  }

  async function unpack(archive, into) {
    await fsp.mkdir(into, { recursive: true, mode: 0o700 });
    // tar.exe of Windows 10 1803 and later reads zip files.
    const root = env.SystemRoot || env.windir || 'C:\\Windows';
    const tar = win ? P.win32.join(root, 'System32', 'tar.exe') : await which('tar', await resolvePath());
    if (!tar) throw failure('tar', 'tar is not installed');
    const res = await runCmd(tar, [win ? '-xf' : '-xzf', archive, '-C', into], { timeout: 10 * 60 * 1000, baseEnv: env });
    if (res.code !== 0) throw /no space left|ENOSPC/i.test(res.stderr) ? Object.assign(new Error('disk full'), { code: 'ENOSPC' }) : failure('unpack', res.stderr.trim().slice(0, 300) || 'the archive could not be unpacked');
  }

  async function install(range, signal) {
    const line = pickLine(machine, range);
    if (!line) throw failure('noBuild', 'no official Node build for this machine', { arch: machine.arch });
    await fsp.mkdir(dirs.tmp, { recursive: true, mode: 0o700 });
    const suffix = '-' + buildName(machine);
    const listed = (list) => list.split('\n').map((l) => /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(l.trim())).filter(Boolean)
      .map(([, sum, name]) => ({ sum, name })).find(({ name }) => NAME_RE.test(name) && name.endsWith(suffix));
    const newest = listed(await sums(`${base}/latest-v${line.major}.x/SHASUMS256.txt`, signal));
    if (!newest) throw failure('noBuild', 'the release has no build for this machine', { arch: machine.arch });
    const version = NAME_RE.exec(newest.name)[1];
    if (range && satisfies(version, range) === false) throw failure('noBuild', `Node ${version} is not in ${range}`, { arch: machine.arch });
    // Another release's leftovers are of no use; this one's are continued.
    const part = P.join(dirs.tmp, newest.name + '.part');
    for (const name of await fsp.readdir(dirs.tmp)) if (P.join(dirs.tmp, name) !== part) await fsp.rm(P.join(dirs.tmp, name), { recursive: true, force: true });
    set({ version });
    await fetchFile(`${base}/v${version}/${newest.name}`, part, signal);
    set({ status: 'verifying' });
    if (await sha256(part) !== newest.sum) {
      await fsp.rm(part, { force: true });
      throw failure('checksum', 'the download does not match its published SHA-256');
    }
    set({ status: 'unpacking' });
    const fresh = P.join(dirs.tmp, 'unpacked');
    const old = P.join(dirs.tmp, 'old');
    try {
      await unpack(part, fresh);
      const inner = P.join(fresh, newest.name.replace(/\.(tar\.gz|zip)$/, ''));
      const exe = P.join(inner, P.relative(dirs.node, dirs.nodeExe));
      // It has to start here (an old libc, a wrong build) before anything is put on it.
      const probe = await runCmd(exe, ['--version'], { timeout: 20000, baseEnv: env }).catch((e) => ({ code: 1, stdout: '', stderr: e.message }));
      if (probe.code !== 0 || probe.stdout.trim() !== 'v' + version) throw failure('doesNotRun', (probe.stderr || 'it does not start').trim().slice(0, 300));
      signal.throwIfAborted();
      await fsp.writeFile(P.join(inner, '.ghostdev-version'), version + '\n');
      await fsp.rm(old, { recursive: true, force: true });
      await renameRetry(dirs.node, old).catch((e) => { if (e.code !== 'ENOENT') throw e; });
      await renameRetry(inner, dirs.node);
    } catch (e) {
      // A checked archive that cannot be used here is not worth continuing from.
      if (e.setup) await fsp.rm(part, { force: true });
      throw e;
    } finally { await fsp.rm(fresh, { recursive: true, force: true }); }
    await fsp.rm(dirs.tmp, { recursive: true, force: true }).catch((e) => logLimited('runtime-tmp', e));
    return version;
  }

  function explain(e, signal) {
    if (signal.aborted) return { code: 'cancelled', params: {} };
    if (e.setup) return Object.assign({ detail: e.message }, e.setup);
    if (e.code === 'ENOSPC') return { code: 'noSpace', params: {} };
    if (['EACCES', 'EPERM', 'EROFS'].includes(e.code)) return { code: 'permission', params: { path: e.path || dirs.root } };
    return { code: 'network', params: { host: new URL(base).host }, detail: e.message };
  }

  return {
    installed,
    pick: (range) => pickLine(machine, range),
    get busy() { return !!job; },
    async view() {
      const now = await installed();
      if (job) return Object.assign({ installed: now }, state);
      return { installed: now, status: now ? 'ready' : state.error ? 'failed' : 'none', version: now ? now.version : null, received: 0, total: 0, error: state.error };
    },
    // Starts the download and answers at once; `done` is settled when it ends, never rejected.
    start(range) {
      if (job) return job.done;
      const controller = new AbortController();
      // Said before anything is asked: who started it must not read "none" in the answer.
      state = { status: 'downloading', version: null, received: 0, total: 0, error: null };
      const done = install(range, controller.signal).then(
        () => ({ ok: true, error: null }), (e) => ({ ok: false, error: explain(e, controller.signal) })
      ).then(async (result) => {
        if (result.error && result.error.code === 'cancelled') await fsp.rm(dirs.tmp, { recursive: true, force: true }).catch(() => {});
        job = null;
        set({ status: result.ok ? 'ready' : 'failed', error: result.error && result.error.code === 'cancelled' ? null : result.error });
        return result;
      });
      job = { controller, done };
      return done;
    },
    async cancel() { if (job) { job.controller.abort(); await job.done; } },
    // The Node and every CLI installed on it.
    async remove() {
      if (job) throw new HttpError(409, 'a download is running', { code: 'agentRuntime.busy', params: {} });
      for (const dir of [dirs.launchers, dirs.cli, dirs.node, dirs.tmp]) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
      set({ status: 'none', version: null, error: null });
    }
  };
}

module.exports = { createRuntime, proxyOf, buildName, pickLine, distBase };
