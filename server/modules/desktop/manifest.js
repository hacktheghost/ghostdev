'use strict';
// The update manifest of the desktop application: reading it, and whether it names something
// newer. Its format and how to publish one: docs/desktop-plan.md, "Update notice".
const http = require('http');
const https = require('https');

const DEFAULT_URL = 'https://github.com/hacktheghost/ghostdev/releases/latest/download/desktop-manifest.json';
const MAX_BYTES = 64 * 1024;
const MAX_NOTES = 2000;
const MAX_HOPS = 5; // GitHub answers a release asset with a redirect to its storage
const TIMEOUT = 15 * 1000;
const PACKAGES = ['windows-x64', 'linux-x64-appimage', 'linux-x64-deb', 'linux-x64-rpm', 'macos-x64', 'macos-arm64'];
const LANGS = ['en', 'es', 'pt', 'fr'];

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

// Where the manifest may come from: https, or this machine over http (a test, a file one serves).
function sourceUrl(text) {
  let url;
  try { url = new URL(text); } catch (e) { return null; }
  if (url.username || url.password) return null;
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) ? url : null;
}

// An address the user may be sent to.
function link(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : null; } catch (e) { return null; }
}

const noteText = (v) => (typeof v === 'string' ? v.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, MAX_NOTES) : '');

// The manifest as the rest uses it: { version, notes: { en, es?, pt?, fr? }, page, downloads }.
// What is not understood is left out; only a missing version makes it useless.
function readManifest(text) {
  let raw;
  try { raw = JSON.parse(text); } catch (e) { throw refuse('desktopUpdate.manifest', 'the manifest is not JSON'); }
  if (!plain(raw) || !parseVersion(raw.version)) throw refuse('desktopUpdate.manifest', 'the manifest has no version');
  const given = plain(raw.notes) ? raw.notes : { en: raw.notes };
  const notes = {};
  for (const lang of LANGS) { const note = noteText(given[lang]); if (note) notes[lang] = note; }
  const downloads = {};
  for (const name of PACKAGES) { const url = link(plain(raw.downloads) ? raw.downloads[name] : null); if (url) downloads[name] = url; }
  return { version: raw.version, notes, page: link(raw.page), downloads };
}

// GET and nothing else: no cookie, no version, no identifier. The other side sees an address
// and that something called "ghostdev" asked.
function fetchText(url, { signal, hops = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const failed = (e) => reject(e.code && String(e.code).startsWith('desktopUpdate.') ? e : refuse('desktopUpdate.unreachable', e.code || e.message));
    const req = (url.protocol === 'https:' ? https : http).get(url, { agent: false, signal, timeout: TIMEOUT, headers: { 'User-Agent': 'ghostdev', Accept: 'application/json' } }, (res) => {
      const { statusCode: status, headers: { location } } = res;
      if (status >= 300 && status < 400 && location) {
        res.destroy();
        let next = null;
        try { next = sourceUrl(new URL(location, url).href); } catch (e) { /* refused below */ }
        // Never from https down to http, and never from outside to a server of this machine.
        if (!next || hops >= MAX_HOPS || (url.protocol === 'https:' && (next.protocol !== 'https:' || (LOOPBACK.has(next.hostname) && !LOOPBACK.has(url.hostname))))) {
          return failed(refuse('desktopUpdate.unreachable', 'a redirect that is not followed'));
        }
        return fetchText(next, { signal, hops: hops + 1 }).then(resolve, reject);
      }
      if (status !== 200) { res.destroy(); return failed(refuse('desktopUpdate.unreachable', `http ${status}`)); }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) res.destroy(refuse('desktopUpdate.manifest', 'the manifest is too long'));
        else chunks.push(chunk);
      });
      res.on('error', failed);
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('timeout', () => req.destroy(refuse('desktopUpdate.unreachable', 'timed out')));
    req.on('error', failed);
  });
}

module.exports = { DEFAULT_URL, PACKAGES, parseVersion, compareVersions, sourceUrl, readManifest, fetchText };
