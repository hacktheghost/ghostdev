#!/usr/bin/env node
'use strict';
/*
 * ghostdev relay: lets a phone reach a ghostdev that has no open port.
 *
 *   ghostdev  -- outbound websocket -->  /v1/machine  \
 *                                                      this process passes opaque frames
 *   phone     -- websocket ----------->  /v1/phone    /
 *
 * It also serves the page the phone opens (shell/). It keeps nothing on disk and holds no key:
 * the two ends encrypt and authenticate each other, and what passes here is ciphertext. What
 * it does learn (which machine id is connected, addresses, times and sizes) and what a hostile
 * operator could do with the page it serves: docs/adr/0002-remote-access-relay.md.
 *
 * Node >= 20, no dependencies: node relay/server.js. Settings: configFrom() below.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const P = require('path');
const { accept, refuse } = require('./ws');

const VERSION = 1;
const SHELL = P.join(__dirname, 'shell');
const REGISTER = 'ghostdev-relay-register-v1';
const SPKI = Buffer.from('302a300506032b6570032100', 'hex'); // Ed25519
// Frames between the relay and a machine: [kind][phone number, 4 bytes][payload]
const OPEN = 1, DATA = 2, CLOSE = 3;
const MAX_FRAME = 64 * 1024 + 256;    // one encrypted message of the inner protocol
const PHONE_BACKLOG = 4 * 1024 * 1024;   // the inner protocol keeps far less in flight
const MACHINE_BACKLOG = 32 * 1024 * 1024;
const HELLO_MS = 10 * 1000;
const PING_MS = 25 * 1000;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json; charset=utf-8' };

const sha = (data) => crypto.createHash('sha256').update(data).digest();
const sameText = (a, b) => crypto.timingSafeEqual(sha(String(a)), sha(String(b)));

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function configFrom(env) {
  const tokens = String(env.RELAY_TOKENS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (tokens.some((t) => t.length < 16)) throw new Error('every token in RELAY_TOKENS needs at least 16 characters');
  const open = env.RELAY_OPEN === '1';
  if (!tokens.length && !open) throw new Error('set RELAY_TOKENS to the token(s) your ghostdev presents, or RELAY_OPEN=1 to let any ghostdev use this relay');
  return {
    port: positive(env.RELAY_PORT, 8787), bind: env.RELAY_BIND || '127.0.0.1', tokens, open,
    trustProxy: env.RELAY_TRUST_PROXY === '1',
    cert: env.RELAY_TLS_CERT || '', key: env.RELAY_TLS_KEY || '',
    maxMachines: positive(env.RELAY_MAX_MACHINES, 50),
    maxPhones: positive(env.RELAY_MAX_PHONES, 8),                  // connected at once, per machine
    connectionsPerMinute: positive(env.RELAY_CONNECTIONS_PER_MINUTE, 60), // per address
    bytesPerSecond: positive(env.RELAY_KB_PER_SECOND, 4096) * 1024 // per connection
  };
}

/**
 * createRelay(config, { observe, log }) -> { server, machines, close() }.
 * observe(from, bytes): every message that arrives, for the tests that prove it is ciphertext.
 */
function createRelay(config, { observe = null, log = (line) => console.log(line), pingMs = PING_MS } = {}) {
  const machines = new Map(); // id -> { conn, phones: Map(number -> conn), next }
  const recent = new Map();   // address -> [count, window start]
  const conns = new Set();

  // ---- the page ----
  const files = new Map();
  (function load(dir, base) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = P.join(dir, entry.name);
      if (entry.isDirectory()) load(file, `${base}${entry.name}/`);
      else if (TYPES[P.extname(entry.name)]) {
        const body = fs.readFileSync(file);
        files.set(base + entry.name, { body, type: TYPES[P.extname(entry.name)], etag: `"${sha(body).toString('hex').slice(0, 24)}"` });
      }
    }
  })(SHELL, '/');
  files.set('/', files.get('/index.html'));

  const hostOf = (req) => { const host = String(req.headers.host || '').toLowerCase(); return /^[a-z0-9.:[\]-]{1,255}$/.test(host) ? host : ''; };

  function page(req, res) {
    const path = req.url.split('?')[0];
    const host = hostOf(req);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // The app is written into this page, so this is the app's policy too.
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; " +
      `connect-src 'self'${host ? ` ws://${host} wss://${host}` : ''}; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'`);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
    if (path === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(`{"ok":true,"v":${VERSION}}`); return; }
    const file = files.get(path);
    if (!file) { res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); res.end('not found'); return; }
    res.setHeader('ETag', file.etag);
    res.setHeader('Cache-Control', 'no-cache');
    if (req.headers['if-none-match'] === file.etag) { res.writeHead(304); res.end(); return; }
    res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.body.length });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  }

  // ---- limits ----
  function addressOf(req) {
    const chain = config.trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',') : [];
    const address = (chain.length ? chain[chain.length - 1].trim() : '') || req.socket.remoteAddress || '';
    // Whoever has one IPv6 address has its whole /64.
    return address.includes(':') && !address.startsWith('::ffff:') ? address.split(':').slice(0, 4).join(':') : address;
  }
  function tooMany(address) {
    const now = Date.now();
    const seen = recent.get(address);
    if (!seen || now - seen[1] > 60000) {
      if (recent.size > 20000) recent.clear();
      recent.set(address, [1, now]);
      return false;
    }
    return ++seen[0] > config.connectionsPerMinute;
  }
  // Reading stops while a connection is over its rate; the sender's own flow control does the rest.
  function meter(conn) {
    let left = config.bytesPerSecond, at = Date.now();
    return (n) => {
      const now = Date.now();
      left = Math.min(config.bytesPerSecond, left + (now - at) * config.bytesPerSecond / 1000) - n;
      at = now;
      if (left >= 0) return;
      conn.pause();
      setTimeout(() => conn.resume(), Math.ceil(-left * 1000 / config.bytesPerSecond) + 5).unref();
    };
  }
  function track(conn) {
    conns.add(conn);
    conn.alive = true;
    conn.on('pong', () => { conn.alive = true; });
    conn.on('close', () => conns.delete(conn));
  }
  const beat = setInterval(() => {
    for (const conn of conns) {
      if (!conn.alive) { conn.destroy(); continue; }
      conn.alive = false;
      conn.ping();
    }
  }, pingMs);
  beat.unref();

  function toMachine(machine, kind, number, payload) {
    if (machine.conn.buffered > MACHINE_BACKLOG) { machine.conn.destroy(); return; }
    const head = Buffer.alloc(5);
    head[0] = kind;
    head.writeUInt32BE(number, 1);
    machine.conn.send(payload ? Buffer.concat([head, payload]) : head);
  }

  // ---- a ghostdev ----
  function machineConnected(conn, req) {
    const nonce = crypto.randomBytes(32).toString('base64url');
    const spend = meter(conn);
    let machine = null, id = '';
    const waiting = setTimeout(() => conn.close(4408, 'no registration'), HELLO_MS);
    conn.send(JSON.stringify({ t: 'challenge', v: VERSION, nonce }));

    function register(text) {
      let m;
      try { m = JSON.parse(text); } catch (e) { return conn.close(4400, 'bad registration'); }
      if (!m || m.t !== 'register') return conn.close(4400, 'bad registration');
      if (m.v !== VERSION) return conn.close(4426, 'another protocol version');
      if (!config.open && !config.tokens.reduce((ok, token) => sameText(token, m.token || '') || ok, false)) return conn.close(4401, 'token refused');
      // The id is the hash of a key: only who holds the key can answer for it.
      let good = false;
      const raw = Buffer.from(String(m.key || ''), 'base64url');
      try {
        good = raw.length === 32 && String(m.host).toLowerCase() === hostOf(req) &&
          crypto.verify(null, Buffer.from(`${REGISTER}\n${m.host}\n${nonce}`), crypto.createPublicKey({ key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki' }), Buffer.from(String(m.sig || ''), 'base64url'));
      } catch (e) { /* not a key */ }
      if (!good) return conn.close(4403, 'signature refused');
      id = sha(raw).subarray(0, 16).toString('base64url');
      const old = machines.get(id);
      if (!old && machines.size >= config.maxMachines) return conn.close(4429, 'the relay is full');
      clearTimeout(waiting);
      // The same machine again: its old connection is one that broke without the relay noticing.
      if (old) { for (const phone of old.phones.values()) phone.close(4410, 'the computer reconnected'); old.conn.destroy(); }
      machine = { conn, phones: new Map(), next: 1 };
      machines.set(id, machine);
      conn.send(JSON.stringify({ t: 'registered', id }));
      log(`[relay] machine connected (${machines.size})`);
      return undefined;
    }

    conn.on('message', (data) => {
      if (!machine) { if (typeof data === 'string') register(data); else conn.close(4400, 'register first'); return; }
      if (typeof data === 'string' || data.length < 5) return;
      spend(data.length);
      const phone = machine.phones.get(data.readUInt32BE(1));
      if (!phone) return;
      if (data[0] === DATA) {
        if (observe) observe('machine', data.subarray(5));
        if (phone.buffered > PHONE_BACKLOG) phone.close(4413, 'too slow');
        else phone.send(data.subarray(5));
      } else if (data[0] === CLOSE) phone.close(4000, 'closed by the computer');
    });
    conn.on('close', () => {
      clearTimeout(waiting);
      if (!machine || machines.get(id) !== machine) return;
      machines.delete(id);
      for (const phone of machine.phones.values()) phone.close(4410, 'the computer disconnected');
      log(`[relay] machine disconnected (${machines.size})`);
    });
  }

  // ---- a phone ----
  function phoneConnected(conn) {
    const spend = meter(conn);
    let machine = null, number = 0;
    const waiting = setTimeout(() => conn.close(4408, 'no machine named'), HELLO_MS);
    conn.on('message', (data) => {
      if (!machine) {
        let m = null;
        try { m = JSON.parse(String(data)); } catch (e) { /* refused below */ }
        if (typeof data !== 'string' || !m || typeof m.machine !== 'string') return conn.close(4400, 'bad request');
        if (m.v !== VERSION) return conn.close(4426, 'another protocol version');
        const found = machines.get(m.machine);
        if (!found) return conn.close(4404, 'the computer is not connected');
        if (found.phones.size >= config.maxPhones) return conn.close(4429, 'too many phones');
        clearTimeout(waiting);
        machine = found;
        number = machine.next++;
        machine.phones.set(number, conn);
        toMachine(machine, OPEN, number);
        conn.send('{"t":"open"}');
        return undefined;
      }
      if (typeof data === 'string') return undefined;
      spend(data.length);
      if (observe) observe('phone', data);
      toMachine(machine, DATA, number, data);
      return undefined;
    });
    conn.on('close', () => {
      clearTimeout(waiting);
      if (!machine) return;
      machine.phones.delete(number);
      toMachine(machine, CLOSE, number);
    });
  }

  const handler = (req, res) => { res.on('error', () => {}); page(req, res); };
  const server = config.cert ? https.createServer({ cert: fs.readFileSync(config.cert), key: fs.readFileSync(config.key), minVersion: 'TLSv1.2' }, handler) : http.createServer(handler);
  server.headersTimeout = 10 * 1000;
  server.requestTimeout = 20 * 1000;
  server.maxConnections = 4096;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const path = req.url.split('?')[0];
    if (path !== '/v1/machine' && path !== '/v1/phone') return refuse(socket, 404, 'not found');
    if (tooMany(addressOf(req))) return refuse(socket, 429, 'too many connections');
    const conn = accept(req, socket, head, { maxMessage: MAX_FRAME });
    if (!conn) return undefined;
    track(conn);
    return path === '/v1/machine' ? machineConnected(conn, req) : phoneConnected(conn);
  });
  return {
    server, machines,
    close() {
      clearInterval(beat);
      for (const conn of conns) conn.destroy();
      return new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    }
  };
}

function main() {
  let config;
  try { config = configFrom(process.env); } catch (e) { console.error(`[relay] ${e.message}`); process.exit(2); }
  const relay = createRelay(config);
  relay.server.on('error', (e) => { console.error(`[relay] ${e.message}`); process.exit(1); });
  relay.server.listen(config.port, config.bind, () => console.log(`[relay] on ${config.bind}:${config.port} (${config.cert ? 'https' : 'http: put TLS in front'}, ${config.open ? 'open to any ghostdev' : `${config.tokens.length} token(s)`})`));
  const stop = () => { relay.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = { createRelay, configFrom, VERSION, REGISTER };
if (require.main === module) main();
