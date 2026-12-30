'use strict';
/*
 * The only way out of a workspace's browser: an HTTP proxy on a loopback port of its own. The
 * browser is started so that everything uses it, loopback included, and resolves no name itself
 * (session.js). Each request and each tunnel (https, WebSockets) is asked about with
 * check(host, port) and connected to the address that answer names.
 */
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const CONNECT_MS = 15 * 1000;
const IDLE_MS = 10 * 60 * 1000;
const MAX_SOCKETS = 512;
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (message) => '<!doctype html><html lang="en"><meta charset="utf-8"><title>Blocked by ghostdev</title>' +
  '<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36em;margin:12vh auto;padding:0 24px;color:#222}h1{font-size:20px}</style>' +
  `<h1>Blocked by ghostdev</h1><p>${escape(message)}.</p><p>Where this browser may go is set in the settings of ghostdev, under Agent browser.</p></html>`;

// Hop-by-hop headers out, the rest as sent (pairs, so repeated headers survive).
function passed(raw, listed) {
  const out = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (!HOP.has(name) && !listed.includes(name)) out.push(raw[i], raw[i + 1]);
  }
  return out;
}
const connectionListed = (headers) => String(headers.connection || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);

/*
 * createProxy({ check, onBlocked }) -> { listen(): Promise<port>, port(), nonce, close() }
 * onBlocked({ code, message, host, port, at }) for each refusal. A refused http page carries
 * the header X-Ghostdev-Blocked with `nonce`, which no site can guess.
 */
function createProxy({ check, onBlocked = () => {}, connectMs = CONNECT_MS }) {
  const nonce = crypto.randomBytes(12).toString('hex');
  const sockets = new Set();
  let port = 0;
  const keep = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    return socket;
  };

  const server = http.createServer(async (req, res) => {
    let target = null;
    try { target = new URL(req.url); } catch (e) { /* not a proxy request */ }
    if (!target || target.protocol !== 'http:') { res.writeHead(400, { 'Content-Type': 'text/plain' }).end('not a proxy request'); return; }
    let to;
    try { to = await check(target.hostname, Number(target.port) || 80); } catch (e) {
      req.resume();
      if (e.blocked) onBlocked({ code: e.code, message: e.message, host: e.host, port: e.port, at: Date.now() });
      if (res.destroyed) return;
      res.writeHead(e.blocked ? 403 : 502, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, e.blocked ? { 'X-Ghostdev-Blocked': nonce } : {}));
      res.end(e.blocked ? page(e.message) : page(`${target.hostname}: ${e.code || e.message}`).replace(/Blocked by ghostdev/g, 'Address not reached'));
      return;
    }
    if (res.destroyed) return;
    const headers = passed(req.rawHeaders, connectionListed(req.headers));
    if (!req.headers.host) headers.push('Host', target.host);
    // The body's own framing is Node's to write.
    if (req.headers['transfer-encoding']) headers.push('Transfer-Encoding', 'chunked');
    const upstream = http.request({ host: to.address, port: to.port, method: req.method, path: target.pathname + target.search, headers, agent: false, setHost: false, timeout: IDLE_MS }, (answer) => {
      const back = passed(answer.rawHeaders, connectionListed(answer.headers));
      res.writeHead(answer.statusCode, answer.statusMessage, back);
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    upstream.on('socket', keep);
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', (e) => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'X-Ghostdev-Unreachable': `${nonce} ${e.code || 'error'}` });
      res.end(page(`${target.host} did not answer (${e.code || e.message})`).replace(/Blocked by ghostdev/g, 'Address not reached'));
    });
    res.on('close', () => upstream.destroy());
    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on('connect', async (req, client, head) => {
    keep(client);
    const at = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url);
    const answer = (line) => { if (!client.destroyed) client.end(`HTTP/1.1 ${line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); };
    if (!at) { answer('400 Bad Request'); return; }
    let to;
    try { to = await check(at[1], Number(at[2])); } catch (e) {
      if (e.blocked) onBlocked({ code: e.code, message: e.message, host: e.host, port: e.port, at: Date.now() });
      answer(e.blocked ? '403 Forbidden' : '502 Bad Gateway');
      return;
    }
    if (client.destroyed) return;
    const upstream = keep(net.connect({ host: to.address, port: to.port }));
    let open = false;
    const timer = setTimeout(() => upstream.destroy(), connectMs);
    upstream.on('connect', () => {
      open = true;
      clearTimeout(timer);
      if (client.destroyed) { upstream.destroy(); return; }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('close', () => { clearTimeout(timer); if (open) client.destroy(); else answer('502 Bad Gateway'); });
    client.on('close', () => upstream.destroy());
    for (const socket of [client, upstream]) socket.setTimeout(IDLE_MS, () => socket.destroy());
  });
  server.on('upgrade', (req, socket) => socket.destroy()); // browsers tunnel WebSockets with CONNECT
  server.on('clientError', (e, socket) => socket.destroy());
  server.on('connection', keep);
  server.maxConnections = MAX_SOCKETS;
  server.requestTimeout = 0;

  return {
    nonce,
    port: () => port,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(port); });
    }),
    // Ends every connection, so that a changed policy also holds for those that were open.
    reset() { for (const socket of sockets) socket.destroy(); },
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    }
  };
}

module.exports = { createProxy };
