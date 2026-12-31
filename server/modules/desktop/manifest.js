'use strict';
// The update manifest of the desktop application: where it is, reading it, and whether it names
// something newer. Its format, and how one is published: docs/desktop-updates.md.
const http = require('http');
const https = require('https');
const net = require('net');

const MAX_BYTES = 256 * 1024;
const MAX_NOTES = 4000;
const MAX_HOPS = 3;
const TIMEOUT = 15 * 1000;
const LANGS = ['en', 'es', 'pt', 'fr'];
const CHANNELS = ['stable', 'preview'];
// What the application says it is (GHOSTDEV_DESKTOP_PACKAGE) -> the key of the manifest, as
// Tauri's updater names it.
const TARGETS = { 'windows-x64': 'windows-x86_64-nsis', 'linux-x64-appimage': 'linux-x86_64-appimage', 'linux-x64-deb': 'linux-x86_64-deb', 'linux-x64-rpm': 'linux-x86_64-rpm' };

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

const refuse = (code, message) => Object.assign(new Error(message), { code });
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function parseVersion(text) {
  const m = typeof text === 'string' && text.length <= 64 && VERSION.exec(text);
  return m ? { numbers: [m[1], m[2], m[3]].map(Number), pre: m[4] ? m[4].split('.') : [] } : null;
}

// Semantic Versioning, section 11: below 0 when `a` is older than `b`. Both must be versions.
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x.numbers[i] !== y.numbers[i]) return x.numbers[i] - y.numbers[i];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length; // a preview comes before its release
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

// The channel an application follows until somebody chooses: that of its own version.
const channelOf = (version) => (parseVersion(version).pre.length ? 'preview' : 'stable');

// An address of a private network, or a name only such a network gives out.
function onLan(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIPv4(host)) return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host);
  if (net.isIPv6(host)) return /^(f[cd]|fe[89ab])/i.test(host);
  return !host.includes('.') || /\.(lan|local|internal|home\.arpa)$/i.test(host);
}

// Where updates may come from: https; http from this machine; http from the local network only
// when `lan` says so. null for anything else.
function sourceUrl(text, { lan = false } = {}) {
  let url;
  try { url = new URL(text); } catch (e) { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === 'https:') return url;
  return url.protocol === 'http:' && (LOOPBACK.has(url.hostname) || (lan && onLan(url.hostname))) ? url : null;
}

// The address of an update server is a folder with one manifest per channel; one that ends in
// .json is the manifest itself, whatever the channel.
const manifestUrl = (source, channel) => (/\.json$/i.test(source.pathname) ? source
  : new URL(`${channel}/latest.json`, source.href.endsWith('/') ? source.href : `${source.href}/`));

// An address the user may be sent to.
function link(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : null; } catch (e) { return null; }
}

// A package's address, which may be relative to the manifest's: only on the manifest's own server.
function packageUrl(value, from) {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  try { const url = new URL(value, from); return url.origin === from.origin && !url.username && !url.password ? url.href : null; } catch (e) { return null; }
}

const noteText = (v) => (typeof v === 'string' ? v.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, MAX_NOTES) : '');

/*
 * The manifest as the rest uses it:
 *   { version, notes: { en, es?, pt?, fr? }, date, page, rollout, minimumVersion, hostProtocol,
 *     packages: { target: { url, signature, size, sha256 } } }
 * What is not understood is left out; only a missing version makes it useless.
 */
function readManifest(text, from) {
  let raw;
  try { raw = JSON.parse(text); } catch (e) { throw refuse('desktopUpdate.manifest', 'the manifest is not JSON'); }
  if (!plain(raw) || !parseVersion(raw.version)) throw refuse('desktopUpdate.manifest', 'the manifest has no version');
  const own = plain(raw.ghostdev) ? raw.ghostdev : {};
  const given = plain(own.notes) ? own.notes : { en: raw.notes };
  const notes = {};
  for (const lang of LANGS) { const note = noteText(given[lang]); if (note) notes[lang] = note; }
  const packages = {};
  for (const target of Object.values(TARGETS)) {
    const p = plain(raw.platforms) && raw.platforms[target], file = (plain(own.files) && own.files[target]) || {};
    const url = plain(p) ? packageUrl(p.url, from) : null;
    if (!url) continue;
    packages[target] = {
      url, signature: typeof p.signature === 'string' && p.signature.length <= 4096 ? p.signature.trim() : '',
      size: Number.isSafeInteger(file.size) && file.size > 0 ? file.size : null,
      sha256: /^[0-9a-f]{64}$/.test(file.sha256) ? file.sha256 : null
    };
  }
  return {
    version: raw.version, notes, page: link(own.page), packages,
    date: typeof raw.pub_date === 'string' && !Number.isNaN(Date.parse(raw.pub_date)) ? new Date(raw.pub_date).toISOString() : null,
    rollout: Number.isFinite(own.rollout) ? Math.max(0, Math.min(100, own.rollout)) : 100,
    minimumVersion: parseVersion(own.minimumVersion) ? own.minimumVersion : null,
    hostProtocol: Number.isInteger(own.hostProtocol) ? own.hostProtocol : null
  };
}

const failure = (e) => (e.code && String(e.code).startsWith('desktopUpdate.') ? e : refuse('desktopUpdate.unreachable', e.code || e.message));

// GET and nothing else: no cookie, no version, no identifier. The other side sees an address
// and that something called "ghostdev" asked. Resolves the response, with its status unread;
// a redirect is followed on the same server only.
function open(url, { signal, headers = {}, accept = 'application/json', hops = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, { agent: false, signal, timeout: TIMEOUT, headers: { 'User-Agent': 'ghostdev', Accept: accept, ...headers } }, (res) => {
      const { statusCode: status, headers: { location } } = res;
      if (status >= 300 && status < 400 && location) {
        res.destroy();
        let next = null;
        try { next = new URL(location, url); } catch (e) { /* refused below */ }
        if (!next || hops >= MAX_HOPS || next.origin !== url.origin) return reject(refuse('desktopUpdate.origin', 'a redirect that is not followed'));
        return open(next, { signal, headers, accept, hops: hops + 1 }).then(resolve, reject);
      }
      return resolve(res);
    });
    req.on('timeout', () => req.destroy(refuse('desktopUpdate.unreachable', 'timed out')));
    req.on('error', (e) => reject(failure(e)));
  });
}

async function fetchText(url, { signal } = {}) {
  const res = await open(url, { signal });
  if (res.statusCode !== 200) { res.destroy(); throw refuse('desktopUpdate.unreachable', `http ${res.statusCode}`); }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of res) {
      size += chunk.length;
      if (size > MAX_BYTES) throw refuse('desktopUpdate.manifest', 'the manifest is too long');
      chunks.push(chunk);
    }
  } catch (e) { res.destroy(); throw failure(e); }
  return Buffer.concat(chunks).toString('utf8');
}

module.exports = { CHANNELS, TARGETS, parseVersion, compareVersions, channelOf, sourceUrl, manifestUrl, readManifest, fetchText, open, refuse, failure };
