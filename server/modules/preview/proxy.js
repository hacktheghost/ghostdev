'use strict';
/*
 * Streaming reverse proxy for /<workspace>/<port>/... to a loopback port, HTTP and WebSocket, on
 * an origin of its own (see listener.js). It is an SSRF primitive: a request needs the session
 * cookie of that workspace and port (access.js) and `resolve()` must approve the port. What it
 * serves is somebody else's program, so ghostdev's credentials never reach it and it cannot set
 * host-wide headers or cookies. Bodies are not rewritten, with one exception the user asks for:
 * the element picker appended to a single document (pick.js). Only ghostdev may frame it: every
 * answer says so with `frame-ancestors`, which replaces what the program said about framing.
 */
const http = require('http');
const { pipeline } = require('stream');
const { documentRequest, injectable, pickerTag, allowScript, append } = require('./pick');

const PATH_RE = /^\/([a-z0-9]{8})\/([1-9]\d{0,4})(\/[^?#]*)?(\?.*)?$/;
const TICKET = 'gdp_ticket';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade'];
// Credentials and identity meant for ghostdev (or the proxy in front of it), never for a preview.
// The second line is what the usual auth proxies add about the person: names, and tokens that are theirs.
const DROP_REQUEST = new RegExp('^(cookie|authorization|expect|referer|host|forwarded|x-real-ip|x-forwarded-.*|x-ghostdev.*|' +
  'x-authentik-.*|x-auth-.*|remote-.*|cf-access-.*|cf-authorization|cf-connecting-ip|true-client-ip|' +
  'x-remote-.*|x-webauth-.*|x-goog-(iap|authenticated)-.*|x-amzn-oidc-.*|tailscale-.*|x-pomerium-.*|x-vouch-.*|' +
  'x-ms-(client-principal|token)-.*|x-ms-client-principal|x-original-.*|x-authenticated-.*|x-token-.*|' +
  'x-(id|access|identity)-token|x-user|x-email|x-groups|x-user-.*)$');
// Response headers that would act on the whole host or every preview, or let other origins read
// with the user's cookie. X-Frame-Options goes because the proxy's own frame-ancestors decides
// who frames a preview (browsers ignore the header next to that directive anyway).
const DROP_RESPONSE = new Set(['set-cookie', 'x-frame-options', 'clear-site-data', 'service-worker-allowed', 'strict-transport-security',
  'public-key-pins', 'public-key-pins-report-only', 'alt-svc', 'www-authenticate',
  'access-control-allow-credentials', 'nel', 'report-to', 'reporting-endpoints']);

const HEADER_TIMEOUT = 60 * 1000;
const IDLE_TIMEOUT = 15 * 60 * 1000; // quiet event streams and long polls
const MAX_SOCKETS = 256;
const LINGER_MS = 1000;

const first = (value) => String(value || '').split(',')[0].trim();
const connectionListed = (headers) => new Set(String(headers.connection || '').toLowerCase().split(',').map((s) => s.trim()));

// Only a page of the preview origin itself may send state-changing requests or open a WebSocket.
// A page with "Referrer-Policy: no-referrer" posts its own forms with "Origin: null".
function sameOrigin(req, origin) {
  const sent = req.headers.origin;
  return sent === undefined || sent === origin || (sent === 'null' && req.headers['sec-fetch-site'] === 'same-origin');
}

// A link from another site may open a preview, and the panel of ghostdev, which may be another
// site, loads one in a frame. Nothing else from there. Who may show it framed is the answer's
// frame-ancestors, enforced by the browser.
const navigation = (req) => (req.method === 'GET' || req.method === 'HEAD') &&
  req.headers['sec-fetch-mode'] === 'navigate' && ['document', 'iframe'].includes(req.headers['sec-fetch-dest']);

// The program's policies without their frame-ancestors, then the proxy's own.
function framePolicies(value, ancestors) {
  const kept = [].concat(value || []).join(',').split(',')
    .map((policy) => policy.split(';').map((d) => d.trim()).filter((d) => d && !/^frame-ancestors(\s|$)/i.test(d)).join('; '))
    .filter(Boolean);
  return [...kept, ['frame-ancestors', "'self'", ...ancestors].join(' ')];
}

// Takes the ticket out of a query string: [the ticket or null, the query without it].
function splitTicket(query) {
  let ticket = null;
  const rest = query.slice(1).split('&').filter((part) => {
    if (part !== TICKET && !part.startsWith(`${TICKET}=`)) return true;
    ticket = part.slice(TICKET.length + 1);
    return false;
  });
  return ticket === null ? [null, query] : [ticket, rest.length ? `?${rest.join('&')}` : ''];
}

const UNAUTHORIZED = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Preview locked</title>' +
  '<h1>Preview locked</h1><p>Open this preview from ghostdev: select the workspace, then open the port from its preview list.</p>' +
  '<p>Seeing this inside the preview panel of ghostdev means the browser did not keep the cookie of the preview address ' +
  '(third-party cookies blocked, or the two addresses are different sites without https): reload the panel, or open the port in a new tab.</p></html>';

// What somebody who types the preview address itself gets: it has no page of its own.
const NO_PREVIEW = '<!doctype html><html lang="en"><meta charset="utf-8"><title>ghostdev preview</title>' +
  '<h1>Nothing to show here</h1><p>This address only serves the previews of ghostdev workspaces. It has no page of its own: ' +
  'open ghostdev, select a workspace, and open one of its ports from the preview panel.</p></html>';

// Cookies of the preview are stored under a prefix, so ghostdev's own never reach it.
const cookiePrefix = (ws, port) => `gdp_${ws}_${port}_`;

function previewCookies(header, prefix) {
  return String(header || '').split(';').map((c) => c.trim()).filter((c) => c.startsWith(prefix))
    .map((c) => c.slice(prefix.length)).join('; ');
}

function rewriteCookie(line, prefix, base) {
  const [pair, ...attributes] = line.split(';').map((s) => s.trim());
  if (!pair || pair.indexOf('=') < 1) return null;
  let path = '/';
  const kept = attributes.filter((a) => {
    const name = a.split('=')[0].trim().toLowerCase();
    if (name === 'path') path = a.slice(a.indexOf('=') + 1).trim();
    return a && name !== 'path' && name !== 'domain';
  });
  if (!path.startsWith('/')) path = '/';
  if (path !== base && !path.startsWith(base + '/')) path = base + path;
  return [prefix + pair, `Path=${path}`, ...kept].join('; ');
}

// Point a redirect that leads to the preview server back below the public prefix.
function rewriteLocation(value, port, base, hosts) {
  let text = String(value);
  if (/^(https?:)?\/\//i.test(text)) {
    let url;
    try { url = new URL(text, 'http://localhost'); } catch (e) { return text; }
    const local = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]'].includes(url.hostname) && Number(url.port) === port;
    if (!local && !hosts.includes(url.host)) return text;
    text = url.pathname + url.search + url.hash;
  }
  if (!text.startsWith('/') || text === base || text.startsWith(base + '/') || text.startsWith(base + '?')) return text;
  return base + text;
}

function requestHeaders(req, target, origin, identityHeader) {
  const listed = connectionListed(req.headers);
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!HOP.includes(name) && !listed.has(name) && !DROP_REQUEST.test(name) && name !== identityHeader) headers[name] = value;
  }
  // Dev servers check Host and Origin against their own address.
  headers.host = `localhost:${target.port}`;
  if (headers.origin !== undefined && sameOrigin(req, origin)) headers.origin = `http://localhost:${target.port}`;
  const cookies = previewCookies(req.headers.cookie, cookiePrefix(target.ws, target.port));
  if (cookies) headers.cookie = cookies;
  const chain = [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', ');
  if (chain) headers['x-forwarded-for'] = chain;
  headers['x-forwarded-host'] = first(req.headers['x-forwarded-host']) || req.headers.host || '';
  headers['x-forwarded-proto'] = first(req.headers['x-forwarded-proto']) || (req.socket.encrypted ? 'https' : 'http');
  headers['x-forwarded-prefix'] = target.base;
  return headers;
}

function responseHeaders(req, upstream, target, origin, ancestors = []) {
  const listed = connectionListed(upstream.headers);
  const hosts = [new URL(origin).host, req.headers.host].filter(Boolean);
  const headers = {};
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (HOP.includes(name) || listed.has(name) || DROP_RESPONSE.has(name)) continue;
    if (name === 'location') headers[name] = rewriteLocation(value, target.port, target.base, hosts);
    else if (name === 'refresh') {
      headers[name] = String(value).replace(/(url\s*=\s*)(.+)$/i, (m, key, url) => key + rewriteLocation(url, target.port, target.base, hosts));
    } else if (name !== 'content-security-policy') headers[name] = value;
  }
  headers['content-security-policy'] = framePolicies(upstream.headers['content-security-policy'], ancestors);
  const cookies = (upstream.headers['set-cookie'] || [])
    .map((c) => rewriteCookie(c, cookiePrefix(target.ws, target.port), target.base)).filter(Boolean);
  if (cookies.length) headers['set-cookie'] = cookies;
  return headers;
}

/*
 * resolve(ws, port) -> { host, keepPrefix } of an allowed target, or throws { status, message }.
 * access: see access.js. origin: the public origin of this proxy, e.g. https://preview.example.
 * frameAncestors() -> the origins, besides its own, that may show a preview in a frame.
 * picks: see pick.js; without it no answer is ever changed.
 */
function createProxy({ resolve, access, origin, frameAncestors = () => [], picks = null, identityHeader = '', headerTimeout = HEADER_TIMEOUT, idleTimeout = IDLE_TIMEOUT, maxSockets = MAX_SOCKETS }) {
  const sockets = new Set(); // client and upstream ends of upgraded connections

  const refuse = (status, message, extra) => Object.assign(new Error(message), { status, extra });

  function parse(url) {
    const m = PATH_RE.exec(url);
    const port = m && Number(m[2]);
    if (!m || port > 65535) return null;
    const [ticket, query] = splitTicket(m[4] || '');
    return { ws: m[1], port, path: m[3], ticket, query };
  }

  // Check a request may be made and say where it goes; throws { status, message }.
  async function route(req, unsafe) {
    const at = parse(req.url);
    if (!at) throw refuse(404, 'not found');
    const { ws, port, path, query } = at;
    // Before anything else, so that without a cookie nothing is learnt about ports.
    if (!access.allows(req.headers.cookie, ws, port)) throw refuse(401, 'open this preview from ghostdev');
    if (req.headers['sec-fetch-site'] === 'cross-site' && !navigation(req)) throw refuse(403, 'cross-site request refused');
    if (unsafe && !sameOrigin(req, origin)) throw refuse(403, 'origin not allowed');
    const allowed = await resolve(ws, port);
    const prefix = `/${ws}/${port}`;
    return {
      ws, port, base: prefix, host: allowed.host,
      redirect: path === undefined ? `${prefix}/${query}` : null,
      path: (allowed.keepPrefix ? prefix : '') + (path || '/') + query
    };
  }

  // A ticket in the address is traded for the cookie, and leaves the address.
  function admit(req, res, at) {
    const headers = { Location: `/${at.ws}/${at.port}${at.path || '/'}${at.query}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
    const kind = access.redeem(at.ws, at.port, at.ticket);
    if (kind) headers['Set-Cookie'] = access.cookie(at.ws, at.port, { frame: kind === 'frame', session: access.sessionOf ? access.sessionOf(at.ticket) : '' });
    else if (!access.allows(req.headers.cookie, at.ws, at.port)) return locked(res);
    // A ticket the app asked for with `pick`: the document this frame loads next gets the picker.
    if (kind === 'frame' && picks) picks.redeemed(at.ticket);
    res.writeHead(303, headers);
    res.end();
  }

  function locked(res) {
    res.writeHead(401, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors *", 'Referrer-Policy': 'no-referrer'
    });
    res.end(UNAUTHORIZED);
  }

  const describe = (e) => {
    if (!e.status) console.error(`[preview] ${e.message}`);
    return { status: e.status || 500, body: Object.assign({ error: e.status ? e.message : 'internal error' }, e.extra) };
  };

  function sendError(res, status, body) {
    if (res.headersSent || res.destroyed) return res.destroy();
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
  }

  async function request(req, res) {
    res.on('error', () => {});
    const at = parse(req.url);
    if (at && at.ticket !== null && (req.method === 'GET' || req.method === 'HEAD')) {
      req.resume();
      return admit(req, res, at);
    }
    let target, upstream, pick = null;
    try {
      target = await route(req, !SAFE_METHODS.has(req.method));
      if (res.destroyed) return;
      if (target.redirect) {
        req.resume();
        res.writeHead(308, { Location: target.redirect, 'Cache-Control': 'no-store' });
        return res.end();
      }
      const headers = requestHeaders(req, target, origin, identityHeader);
      if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';
      pick = picks && documentRequest(req) ? picks.take(target.ws, target.port) : null;
      if (pick) {
        // The whole page, as it is: not compressed, not "304 Not Modified", not a part of it.
        headers['accept-encoding'] = 'identity';
        for (const name of ['if-none-match', 'if-modified-since', 'if-range', 'range']) delete headers[name];
      }
      upstream = http.request({ host: target.host, port: target.port, method: req.method, path: target.path, headers, agent: false });
    } catch (e) {
      req.resume();
      if (e.status === 401) return locked(res);
      // An address that names no workspace and port, asked for by a person: a page that says so.
      if (e.status === 404 && !parse(req.url) && (req.method === 'GET' || req.method === 'HEAD') && /text\/html/.test(String(req.headers.accept || ''))) {
        res.writeHead(404, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Referrer-Policy': 'no-referrer'
        });
        return res.end(req.method === 'HEAD' ? undefined : NO_PREVIEW);
      }
      const { status, body } = describe(e.code === 'ERR_UNESCAPED_CHARACTERS' ? { status: 400, message: 'invalid path' } : e);
      return sendError(res, status, body);
    }

    let answered = false, timer = null;
    const giveUp = (status, message) => {
      clearTimeout(timer);
      upstream.destroy();
      if (answered) return res.destroy();
      answered = true;
      req.resume();
      sendError(res, status, { error: message });
    };
    // The wait for an answer starts once the whole request has been passed on.
    const arm = () => { if (!answered) timer = setTimeout(() => giveUp(504, 'the preview server did not answer in time'), headerTimeout); };
    req.on('end', arm);
    upstream.setTimeout(idleTimeout, () => giveUp(504, 'the preview server did not answer in time'));
    upstream.on('error', () => { if (!answered) giveUp(502, 'the preview server is not answering'); });
    upstream.on('upgrade', (reply, socket) => { socket.destroy(); giveUp(502, 'unexpected upgrade'); });
    upstream.on('response', (reply) => {
      clearTimeout(timer);
      if (answered) return reply.destroy();
      answered = true;
      let picker = null;
      try {
        const headers = responseHeaders(req, reply, target, origin, frameAncestors());
        headers['x-accel-buffering'] = 'no'; // nginx must not hold back a stream
        if (pick && injectable(reply)) {
          picker = pickerTag({ nonce: pick.nonce, origin: pick.origin, base: target.base });
          // The answer is no longer the program's own bytes: its length and validators do not
          // describe it, and no cache may show the picker again later.
          for (const name of ['content-length', 'etag', 'last-modified', 'accept-ranges']) delete headers[name];
          headers['cache-control'] = 'no-store';
          headers['content-security-policy'] = allowScript(headers['content-security-policy'], picker.hash);
        } else if (pick && reply.statusCode >= 300 && reply.statusCode < 400) {
          picks.giveBack(target.ws, target.port, pick); // for the page the redirect leads to
        }
        res.writeHead(reply.statusCode, headers);
      } catch (e) {
        reply.destroy();
        return sendError(res, 502, { error: 'the preview server sent an invalid answer' });
      }
      res.flushHeaders();
      if (picker) pipeline(reply, append(picker.html), res, () => upstream.destroy());
      else pipeline(reply, res, () => upstream.destroy());
    });
    res.on('close', () => {
      clearTimeout(timer);
      if (!res.writableFinished) upstream.destroy();
    });
    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  }

  // ---- WebSocket -----------------------------------------------------------

  const head = (status, headers = {}) => {
    const lines = [`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || ''}`];
    for (const [name, value] of Object.entries(headers)) {
      for (const one of [].concat(value)) lines.push(`${name}: ${one}`);
    }
    return lines.join('\r\n') + '\r\n\r\n';
  };

  function reject(socket, status, body) {
    const text = JSON.stringify(body);
    if (socket.writable) {
      socket.end(head(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), Connection: 'close' }) + text);
    }
    setTimeout(() => socket.destroy(), 1000).unref();
  }

  async function upgrade(req, socket, early) {
    socket.on('error', () => socket.destroy());
    let target, upstream;
    try {
      if (String(req.headers.upgrade).toLowerCase() !== 'websocket') throw Object.assign(new Error('only WebSocket upgrades'), { status: 400 });
      target = await route(req, true);
      if (target.redirect) throw Object.assign(new Error('not found'), { status: 404 });
      if (sockets.size >= maxSockets * 2) throw Object.assign(new Error('too many preview connections'), { status: 503 });
      if (socket.destroyed) return;
      const headers = Object.assign(requestHeaders(req, target, origin, identityHeader), { connection: 'Upgrade', upgrade: 'websocket' });
      upstream = http.request({ host: target.host, port: target.port, method: req.method, path: target.path, headers, agent: false });
    } catch (e) {
      const { status, body } = describe(e);
      return reject(socket, status, body);
    }

    let done = false;
    const fail = (status, message) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      upstream.destroy();
      reject(socket, status, { error: message });
    };
    const timer = setTimeout(() => fail(504, 'the preview server did not answer in time'), headerTimeout);
    const abandon = () => { done = true; clearTimeout(timer); upstream.destroy(); };
    socket.once('close', abandon);
    upstream.on('error', () => fail(502, 'the preview server is not answering'));
    upstream.on('response', (reply) => {
      reply.resume();
      fail(reply.statusCode >= 400 ? reply.statusCode : 502, 'the preview server refused the WebSocket');
    });
    upstream.on('upgrade', (reply, peer, peerEarly) => {
      clearTimeout(timer);
      if (done || socket.destroyed) return peer.destroy();
      done = true;
      socket.removeListener('close', abandon);
      const headers = Object.assign(responseHeaders(req, reply, target, origin), { Connection: 'Upgrade', Upgrade: 'websocket' });
      socket.write(head(101, headers));
      if (peerEarly.length) socket.write(peerEarly);
      if (early && early.length) peer.write(early);
      for (const [end, other] of [[socket, peer], [peer, socket]]) {
        sockets.add(end);
        end.setTimeout(0);
        end.setNoDelay(true);
        end.on('error', () => end.destroy());
        // A WebSocket has no use for a half open connection: one end finishing ends both.
        end.on('end', () => { other.end(); end.end(); });
        end.on('close', () => {
          sockets.delete(end);
          other.end(); // let what is buffered through, but do not wait for ever
          setTimeout(() => other.destroy(), LINGER_MS).unref();
        });
      }
      socket.pipe(peer);
      peer.pipe(socket);
    });
    upstream.end();
  }

  return {
    request,
    upgrade,
    // Ends the upgraded connections, which an http.Server does not close itself.
    close() { for (const s of sockets) s.destroy(); },
    connections: () => sockets.size / 2
  };
}

module.exports = { createProxy, framePolicies, rewriteLocation, rewriteCookie, previewCookies, sameOrigin, splitTicket };
