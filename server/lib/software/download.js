'use strict';
/*
 * Downloads for what ghostdev installs: a text or a file over https, with redirects, a size cap,
 * progress, cancellation, and an interrupted file continued where it stopped. Node's own client
 * knows nothing of HTTPS_PROXY: behind a proxy, curl does the asking.
 *
 * GHOSTDEV_SOFTWARE_SOURCES (tests and the interface stack; an http address of this machine only)
 * stands in for every host: https://host/path is asked for as <it>/-/src/host/path.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { run, which } = require('../exec');

const fsp = fs.promises;
const IDLE_MS = 30000;
const REDIRECTS = 5;
const TEXT_MAX = 4 << 20;
const AGENT = 'ghostdev'; // api.github.com refuses a request without one

const failure = (code, message, params = {}) => Object.assign(new Error(message), { setup: { code, params } });
const proxyOf = (env) => env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '';

function loopback(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return u.origin;
  } catch (e) { /* none */ }
  return null;
}

const digest = async (file, algorithm = 'sha256') => {
  const hash = crypto.createHash(algorithm);
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};

function createDownloads({ env = process.env, platform = process.platform, resolvePath = async () => env.PATH || env.Path || '', runCmd = run } = {}) {
  const win = platform === 'win32';
  const standIn = loopback(env.GHOSTDEV_SOFTWARE_SOURCES);
  const local = (url) => { try { return new URL(url).protocol === 'http:' && !!loopback(new URL(url).origin); } catch (e) { return false; } };
  const at = (url) => (standIn && url.startsWith('https://') ? `${standIn}/-/src/${url.slice(8)}` : url);

  const open = (url, { headers = {}, signal } = {}) => new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).get(url, { headers, agent: false, signal }, resolve);
    req.setTimeout(IDLE_MS, () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
  });

  // The answer, after its redirects: { res, url }. Only from https to https (or this machine's stand-in).
  async function get(asked, options = {}) {
    let url = at(asked);
    for (let i = 0; ; i++) {
      if (!url.startsWith('https:') && !local(url)) throw failure('http', `${asked} leads to an address that is not https`);
      const res = await open(url, Object.assign({}, options, { headers: Object.assign({ 'user-agent': AGENT }, options.headers) }));
      if (![301, 302, 303, 307, 308].includes(res.statusCode)) return { res, url };
      res.destroy();
      if (i >= REDIRECTS || !res.headers.location) throw failure('http', `${asked} redirects too often`);
      url = at(new URL(res.headers.location, url).href);
    }
  }

  async function viaCurl() {
    return proxyOf(env) ? which(win ? 'curl.exe' : 'curl', await resolvePath()) : null;
  }
  async function curl(file, args, signal) {
    const res = await runCmd(file, ['-fsSL', '--proto-redir', '=https,http', '--connect-timeout', '20', ...args], { timeout: 15 * 60 * 1000, baseEnv: env, maxBuffer: TEXT_MAX, signal });
    if (res.code === 23) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    if (res.code !== 0) throw new Error(res.stderr.trim().slice(0, 300) || `curl ended with ${res.code}`);
    return res.stdout;
  }

  async function text(url, signal) {
    const file = await viaCurl();
    if (file) return curl(file, [at(url)], signal);
    const { res } = await get(url, { signal });
    if (res.statusCode !== 200) { res.destroy(); throw failure('http', `${url} answered ${res.statusCode}`, { status: res.statusCode }); }
    const chunks = [];
    let size = 0;
    for await (const chunk of res) { size += chunk.length; if (size > TEXT_MAX) throw failure('http', 'answer too large'); chunks.push(chunk); }
    return Buffer.concat(chunks).toString('utf8');
  }
  async function json(url, signal) {
    const body = await text(url, signal);
    try { return JSON.parse(body); } catch (e) { throw failure('http', `${url} did not answer with JSON`); }
  }

  // Into `part`, continued when it is there. progress(received, total) is called as it grows.
  // -> { url } where it finally came from.
  async function file(url, part, { signal, progress = () => {}, max = 200 << 20 } = {}) {
    const tool = await viaCurl();
    if (tool) {
      const timer = setInterval(() => fsp.stat(part).then((s) => progress(s.size, 0), () => {}), 800);
      try { await curl(tool, ['--max-filesize', String(max), '-C', '-', '-o', part, at(url)], signal); } finally { clearInterval(timer); }
      return { url };
    }
    let have = await fsp.stat(part).then((s) => s.size, () => 0);
    const { res, url: from } = await get(url, { signal, headers: have ? { range: `bytes=${have}-` } : {} });
    if (res.statusCode === 416) { res.destroy(); return { url: from }; } // it was complete: the checksum decides
    if (res.statusCode === 200) have = 0;
    else if (res.statusCode !== 206) { res.destroy(); throw failure('http', `${url} answered ${res.statusCode}`, { status: res.statusCode }); }
    const total = res.headers['content-length'] ? have + Number(res.headers['content-length']) : 0;
    if (total > max) { res.destroy(); throw failure('http', 'the file is too large'); }
    progress(have, total);
    const out = await fsp.open(part, have ? 'a' : 'w', 0o600);
    try {
      for await (const chunk of res) {
        await out.write(chunk);
        have += chunk.length;
        if (have > max) throw failure('http', 'the file is too large');
        progress(have, total);
      }
    } finally { await out.close(); }
    if (total && have < total) throw Object.assign(new Error('the connection closed early'), { code: 'ECONNRESET' });
    return { url: from };
  }

  // A .tar.gz, or a .zip: tar.exe of Windows 10 1803 and later reads those.
  async function unpack(archive, into, { signal, strip = 0 } = {}) {
    await fsp.mkdir(into, { recursive: true, mode: 0o700 });
    const root = env.SystemRoot || env.windir || 'C:\\Windows';
    const tar = win ? P.win32.join(root, 'System32', 'tar.exe') : await which('tar', await resolvePath());
    if (!tar) throw failure('tar', 'tar is not installed');
    const res = await runCmd(tar, [win ? '-xf' : '-xzf', archive, '-C', into, ...(strip ? [`--strip-components=${strip}`] : [])], { timeout: 10 * 60 * 1000, baseEnv: env, signal });
    if (res.code !== 0) throw /no space left|ENOSPC/i.test(res.stderr) ? Object.assign(new Error('disk full'), { code: 'ENOSPC' }) : failure('unpack', res.stderr.trim().slice(0, 300) || 'the archive could not be unpacked');
  }

  return { text, json, file, unpack, digest };
}

module.exports = { createDownloads, digest, loopback, failure, proxyOf };
