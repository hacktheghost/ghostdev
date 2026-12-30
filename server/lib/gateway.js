'use strict';
/*
 * The gateway: what nginx and ttyd's page do in a server install, for setups where nothing
 * sits in front of this server (the desktop app). It serves the interface from a web root, the
 * API under /api, and the terminal page under /tty/, with the headers of
 * install/nginx-ghostdev.conf.tmpl. Because nothing sits in front, it also checks what a proxy
 * with a login would: the Host and Origin of every request, and an access cookie.
 * Design: docs/adr/0001-desktop-app.md, section 6. Off unless a web root is configured.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { HttpError, sendError } = require('./http');
const { realpathSync } = require('./paths');
const { readConfig: previewConfig } = require('../modules/preview/listener');

const fsp = fs.promises;
const COOKIE = 'gd_local';
const ARTIFACT_PAGES = '/api/artifacts/page/';
const DAY = 24 * 3600;

// `frames`: the preview origin, which the preview panel shows in a frame.
const cspUi = (frames = '') => `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'${frames && ' ' + frames}; ` +
  "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";
const CSP_UI = cspUi();
const CSP_API = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox";
// xterm.js sets styles on its elements; the websocket is the session host's, on another port.
const cspTerminal = (wsPort) => "default-src 'self'; style-src 'self' 'unsafe-inline'; " +
  `connect-src 'self' ws://127.0.0.1:${wsPort || '*'}; frame-ancestors 'self'`;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm'
};
const REVALIDATE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest']);
const IMAGES = new Set(['.png', '.svg', '.ico', '.webp']);

function cacheControl(urlPath, ext) {
  if (REVALIDATE.has(ext)) return 'no-cache';
  if (urlPath.startsWith('/assets/') || urlPath.startsWith('/icons/')) return `max-age=${30 * DAY}`;
  return IMAGES.has(ext) ? `max-age=${7 * DAY}` : 'no-cache';
}

// Constant time whatever the lengths: both sides are hashed first.
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

// The path of a request as segments, or null when it could leave the root: an escape that does
// not decode, a backslash, a NUL, "." or "..", or a hidden file.
function segments(urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch (e) { return null; }
  if (/[\\\0]/.test(decoded)) return null;
  const parts = decoded.split('/').filter((part) => part !== '');
  return parts.some((part) => part === '..' || part.startsWith('.')) ? null : parts;
}

/**
 * createGateway({ cfg, dispatch, terminal, webRoot, enterKey, port }) -> { handle(req, res) }
 * dispatch: the router's (app.dispatch). terminal: the terminal backend; its optional
 * ticket(origin) -> { url, ticket } opens the terminal websocket, and wsPort names its port.
 * enterKey: the one-time key that buys the access cookie; without one no cookie is asked for.
 * port(): the port the server listens on.
 * reveal: the tickets of "Show in folder" (reveal.js).
 * auth: the built-in sign-in (auth.js), asked here for what the router never sees.
 */
function createGateway({ cfg, dispatch, terminal = {}, webRoot, enterKey = '', port, auth = null, reveal = null }) {
  const root = realpathSync(webRoot);
  const termRoot = P.join(root, 'term');
  const secret = crypto.randomBytes(32).toString('base64url');
  let keyLeft = enterKey; // spent by the first good request
  const sshKeys = !!(cfg && cfg.env && cfg.env.GHOSTDEV_SSH_KEYS);

  const hosts = () => { const p = port(); return [`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]; };
  const preview = cfg && cfg.env ? previewConfig(cfg) : null;
  const uiCsp = cspUi(preview && !preview.error ? preview.origin.origin : '');
  const refuse = (status, message, code) => new HttpError(status, message, { code, params: {} });

  const misnamed = (req) => (hosts().includes(String(req.headers.host || '').toLowerCase()) ? null : refuse(421, 'this server only answers on its loopback address', 'gateway.host'));
  // Why a request is not from our own page or a program of this machine; null when it is.
  function foreign(req) {
    const allowed = hosts();
    const wrong = misnamed(req);
    if (wrong) return wrong;
    const { origin } = req.headers;
    return origin !== undefined && !allowed.some((h) => origin === `http://${h}`) ? refuse(403, 'requests from another origin are refused', 'gateway.origin') : null;
  }

  function common(res, csp) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', csp);
  }

  // A regular file inside `base`, symbolic links resolved; null when there is none.
  async function locate(base, parts) {
    let file;
    try { file = await fsp.realpath(P.join(base, ...parts)); } catch (e) { return null; }
    if (file !== base && !file.startsWith(base + P.sep)) return null;
    let stat = await fsp.stat(file);
    if (stat.isDirectory()) {
      file = P.join(file, 'index.html');
      try { stat = await fsp.stat(file); } catch (e) { return null; }
    }
    return stat.isFile() ? { file, stat } : null;
  }

  function sendFile(req, res, urlPath, { file, stat }) {
    const ext = P.extname(file).toLowerCase();
    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', cacheControl(urlPath, ext));
    if (req.headers['if-none-match'] === etag) { res.writeHead(304); res.end(); return Promise.resolve(); }
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Content-Length': stat.size });
    if (req.method === 'HEAD') { res.end(); return Promise.resolve(); }
    return new Promise((resolve) => {
      const stream = fs.createReadStream(file);
      stream.on('error', () => { res.destroy(); resolve(); });
      res.on('close', () => { stream.destroy(); resolve(); });
      stream.pipe(res);
    });
  }

  async function staticFile(req, res, urlPath, base, { fallback }) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      throw refuse(405, 'method not allowed', 'request.method');
    }
    const parts = segments(urlPath);
    let found = parts && await locate(base, parts);
    // The interface routes by itself: a path that is not a file is the page.
    if (!found && parts && fallback && !P.extname(urlPath)) found = await locate(base, []);
    if (!found) throw refuse(404, 'not found', 'request.notFound');
    return sendFile(req, res, urlPath, found);
  }

  // The router, with the URL it expects.
  async function api(req, res, url) {
    req.url = url;
    await dispatch(req, res);
  }

  async function route(req, res) {
    const q = req.url.indexOf('?');
    const path = q < 0 ? req.url : req.url.slice(0, q);
    const query = new URLSearchParams(q < 0 ? '' : req.url.slice(q + 1));
    const csp = path === '/api' || path.startsWith('/api/') ? CSP_API
      : path === '/tty' || path.startsWith('/tty/') || path.startsWith('/term/') ? cspTerminal(typeof terminal.wsPort === 'function' ? terminal.wsPort() : terminal.wsPort) : uiCsp;
    common(res, csp);

    // Pages of agents, by the secret in their address. They run in an origin of their own, so
    // what they load comes without our cookie and with "Origin: null" (modules/artifacts.js).
    if (path.startsWith(ARTIFACT_PAGES) && (req.method === 'GET' || req.method === 'HEAD')) {
      const other = misnamed(req);
      if (other) throw other;
      return api(req, res, req.url.slice(4));
    }

    // 1. A name that resolves here but is not ours is DNS rebinding; a page of another site
    // that calls us says so in Origin.
    const host = String(req.headers.host || '').toLowerCase();
    const wrong = foreign(req);
    if (wrong) throw wrong;

    // 2, 3. Open, or with tokens of their own.
    if (path === '/api/healthz') return api(req, res, '/healthz');
    if (path.startsWith('/agent/') || path.startsWith('/hooks/')) return api(req, res, req.url);

    // 4. The window's first request trades the key for the cookie.
    if (path === '/api/local/enter') {
      if (req.method !== 'GET' || !keyLeft || !same(query.get('k') || '', keyLeft)) throw refuse(403, 'the key is wrong or was used already', 'gateway.key');
      keyLeft = '';
      res.writeHead(302, { 'Set-Cookie': `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/`, Location: '/', 'Cache-Control': 'no-store' });
      res.end();
      return undefined;
    }
    // The shell, which has no cookie, trades a ticket the page got for the path to show.
    if (path === '/api/local/reveal') {
      const found = req.method === 'GET' && reveal ? reveal.take(query.get('ticket') || '') : null;
      if (!found) throw refuse(403, 'the ticket is wrong, used or too old', 'reveal.ticket');
      const body = Buffer.from(JSON.stringify({ path: found }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      res.end(body);
      return undefined;
    }
    // The copy on a machine added by SSH: home comes with a key of its own, which these check
    // (modules/machines/peer.js). Nothing else here opens for it.
    if (sshKeys && path.startsWith('/api/peer/')) return api(req, res, req.url.slice(4));
    // 5. Everything below is the user's.
    if (enterKey && !same(cookieOf(req, COOKIE), secret)) throw refuse(401, 'open ghostdev from its own window', 'gateway.auth');

    // 6. The terminal websocket belongs to the backend; a ticket lets the page open it.
    if (path === '/api/tty/ticket') {
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw refuse(405, 'method not allowed', 'request.method'); }
      // No session, no terminal; and it is any terminal of this machine, so the Owner's alone.
      if (auth) { auth.gate(req, res, '/tty/ticket', null); auth.ownerOnly(req); }
      if (req.headers['x-ghostdev'] !== '1') throw refuse(403, 'missing X-Ghostdev header', 'request.header');
      req.resume();
      if (typeof terminal.ticket !== 'function') throw refuse(501, 'this terminal backend has no websocket of its own', 'gateway.noTerminal');
      const { url, ticket } = await terminal.ticket(`http://${host}`);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ url, ticket }));
      return undefined;
    }
    // 7.
    if (path.startsWith('/api/')) return api(req, res, req.url.slice(4));
    // 8. The terminal page: its own files and one level of third-party ones.
    if (path === '/tty') { res.writeHead(301, { Location: '/tty/' }); res.end(); return undefined; }
    if (path.startsWith('/tty/')) {
      if (!/^\/tty\/(?:(?:vendor\/)?[\w-][\w.-]*)?$/.test(path)) throw refuse(404, 'not found', 'request.notFound');
      return staticFile(req, res, path.slice(4), termRoot, { fallback: false });
    }
    // 9.
    return staticFile(req, res, path, root, { fallback: true });
  }

  return {
    foreign,
    handle: (req, res) => route(req, res).catch((e) => {
      if (res.headersSent) { res.destroy(); return; }
      res.removeHeader('ETag');
      res.setHeader('Cache-Control', 'no-store');
      sendError(req, res, e);
    }),
    // What the cookie must hold: for requests this server makes to itself (modules/relay.js), and tests.
    cookie: () => `${COOKIE}=${secret}`
  };
}

const isLoopback = (address) => address === '127.0.0.1' || address === '::1' || address === 'localhost';

module.exports = { createGateway, isLoopback, CSP_UI };
