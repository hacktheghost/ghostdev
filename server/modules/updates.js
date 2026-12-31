'use strict';
/*
 * An update server for the desktop application: GHOSTDEV_UPDATES_DIR names a folder laid out by
 * scripts/publish-update.mjs, and what is in it is read at /updates/… by anybody, without
 * signing in. Off unless the variable is set. Any web server can serve the same folder instead.
 * See docs/desktop-updates.md.
 *
 * Only two kinds of name are answered: <channel>/latest.json and releases/<version>/<file>.
 * Anything else in the folder, links that lead out of it included, is a 404.
 */
const fs = require('fs');
const P = require('path');
const { CHANNELS, parseVersion } = require('./desktop/manifest');

const fsp = fs.promises;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/;
const TYPES = { '.json': 'application/json', '.deb': 'application/vnd.debian.binary-package', '.rpm': 'application/x-rpm' };

// 'manifest' (changes with every release), 'release' (never changes), or null: not served.
function kindOf(parts) {
  if (parts.length === 2 && CHANNELS.includes(parts[0]) && parts[1] === 'latest.json') return 'manifest';
  return parts.length === 3 && parts[0] === 'releases' && parseVersion(parts[1]) && FILE.test(parts[2]) ? 'release' : null;
}

// "bytes=a-b" -> [first, last]; null: the whole file; false: a range the file does not have.
function rangeOf(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return null;
  const first = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const last = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return first <= last && first < size ? [first, last] : false;
}

exports.register = (app) => {
  const root = String(app.cfg.env.GHOSTDEV_UPDATES_DIR || '').trim();
  if (!root) return;
  if (!P.isAbsolute(root)) { console.error('[updates] GHOSTDEV_UPDATES_DIR must be an absolute path: nothing is served'); return; }

  const missing = (res) => { res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end('not found\n'); };

  app.publicRoute('/updates/', async (req, res, rest) => {
    const parts = rest.split('/');
    const kind = kindOf(parts);
    if (!kind) return missing(res);
    let handle = null;
    try {
      const base = await fsp.realpath(root), real = await fsp.realpath(P.join(root, ...parts));
      if (!real.startsWith(base + P.sep)) return missing(res);
      handle = await fsp.open(real, 'r');
      const stat = await handle.stat();
      if (!stat.isFile()) return missing(res);
      const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
      const headers = {
        'Content-Type': TYPES[P.extname(real)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', ETag: etag, 'Accept-Ranges': 'bytes',
        'Cache-Control': kind === 'release' ? 'public, max-age=31536000, immutable' : 'no-cache'
      };
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers).end(); return undefined; }
      const part = req.headers['if-range'] && req.headers['if-range'] !== etag ? null : rangeOf(req.headers.range, stat.size);
      if (part === false) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end(); return undefined; }
      const [first, last] = part || [0, stat.size - 1];
      if (part) headers['Content-Range'] = `bytes ${first}-${last}/${stat.size}`;
      res.writeHead(part ? 206 : 200, { ...headers, 'Content-Length': last - first + 1 });
      if (req.method === 'HEAD' || !stat.size) { res.end(); return undefined; }
      const stream = handle.createReadStream({ start: first, end: last, autoClose: false });
      await new Promise((resolve) => {
        const end = () => { stream.destroy(); resolve(); };
        stream.on('error', () => { res.destroy(); end(); });
        res.on('close', end);
        stream.pipe(res);
      });
      return undefined;
    } catch (e) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'].includes(e.code)) console.error(`[updates] ${e.code || e.message}`);
      return res.headersSent ? res.destroy() : missing(res);
    } finally { if (handle) await handle.close().catch(() => {}); }
  });
};
