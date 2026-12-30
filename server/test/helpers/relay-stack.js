'use strict';
// Test support (no tests here): a relay, a ghostdev that uses it and a phone, all in this
// process. The phone is the browser's own client (relay/shell/_relay/client.mjs) on a
// WebSocket made from relay/ws.js, because Node 20 has none.
const P = require('path');
const { pathToFileURL } = require('url');
const { createRelay, configFrom } = require('../../../relay/server.js');
const { connect } = require('../../../relay/ws.js');
const { listen } = require('./ports');
const { waitFor } = require('./server-harness');

const SHELL = P.join(__dirname, '..', '..', '..', 'relay', 'shell', '_relay');
const load = (name) => import(pathToFileURL(P.join(SHELL, name)).href);
const TOKEN = 'relay-token-for-tests-only';

// What the client uses of a browser's WebSocket. rewrite(bytes, send): a hostile relay's hand
// on what the phone sends; it calls send(bytes) as often as it likes.
function socketClass({ rewrite = null } = {}) {
  return class {
    constructor(url) {
      this.readyState = 0;
      connect(url, { maxMessage: 80 * 1024 }).then((conn) => {
        this.conn = conn;
        this.readyState = 1;
        conn.on('message', (data) => this.onmessage && this.onmessage({ data: typeof data === 'string' ? data : new Uint8Array(data).buffer }));
        conn.on('close', (code) => { this.readyState = 3; if (this.onclose) this.onclose({ code }); });
        if (this.gone) conn.close();
        else this.onopen();
      }, () => { this.readyState = 3; this.onclose({ code: 1006 }); });
    }
    send(data) {
      const out = typeof data === 'string' ? data : Buffer.from(data);
      if (rewrite && typeof data !== 'string') rewrite(out, (bytes) => this.conn.send(bytes));
      else this.conn.send(out);
    }
    close() { this.gone = true; if (this.conn) this.conn.close(); }
  };
}

async function startRelay(env = {}, options = {}) {
  const seen = []; // every message the relay passed on: [from, bytes]
  const relay = createRelay(configFrom(Object.assign({ RELAY_TOKENS: TOKEN, RELAY_CONNECTIONS_PER_MINUTE: '1000' }, env)),
    Object.assign({ log: () => {}, observe: (from, bytes) => seen.push([from, Buffer.from(bytes)]) }, options));
  const port = await listen(relay.server);
  return { relay, port, url: `http://127.0.0.1:${port}`, seen, close: () => relay.close() };
}

const online = (app) => waitFor(async () => (await app.get('/relay')).state === 'online', { what: 'the relay connection' });

// A phone: keys of its own and a client. link: pair with it; or paired: a phone made before.
async function createPhone({ link = '', paired = null, options = {}, keys = null, name = 'Test phone' }) {
  const [{ createClient, parseLink, readAll }, { generateKeys }] = await Promise.all([load('client.mjs'), load('noise.mjs')]);
  const target = paired ? paired.target : parseLink(link, '');
  const mine = keys || (paired ? paired.keys : await generateKeys());
  const states = [], welcomes = [];
  const client = createClient(Object.assign({
    relay: target.relay, machine: target.machine, hostKey: target.hostKey, secret: paired ? null : target.secret, keys: mine, name,
    WebSocket: socketClass(), onState: (state, detail) => states.push(detail ? `${state}:${detail}` : state), onWelcome: (w) => welcomes.push(w),
    retryMs: 50, retryMaxMs: 400, openMs: 5000
  }, options));
  const phone = {
    client, target, keys: mine, states, welcomes,
    until: (state, timeout) => waitFor(() => { const s = client.state(); return state === (s.detail ? `${s.state}:${s.detail}` : s.state) || state === s.state; }, { what: `phone ${state} (${states.join(', ')})`, timeout }),
    async fetch(path, { method = 'GET', headers = {}, body = null } = {}) {
      const h = Object.entries(Object.assign(method === 'GET' ? {} : { 'x-ghostdev': '1' }, headers));
      const answer = await client.request({ method, path, headers: h }, body === null ? null : new Blob([typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)])).answer;
      const bytes = Buffer.from(await readAll(answer));
      let json = null;
      try { json = JSON.parse(bytes.toString()); } catch (e) { /* not json */ }
      return { status: answer.status, headers: Object.fromEntries(answer.headers), bytes, text: bytes.toString(), json };
    },
    // An event stream: `text()` grows.
    async events(path) {
      const { answer, cancel } = client.request({ path, live: true });
      const a = await answer;
      const s = { status: a.status, body: '', ended: false, reset: null, cancel };
      a.read({ data(b) { s.body += Buffer.from(b).toString(); a.consumed(b.length); }, end() { s.ended = true; }, reset(code) { s.reset = code; } });
      return s;
    },
    // A websocket: messages as buffers, as they were cut by the other side.
    socket(url, protocols) {
      const stream = client.socket(url, protocols);
      const s = { stream, open: false, messages: [], closed: null, parts: [],
        send: (data) => stream.write(typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data), typeof data === 'string' ? 3 : 1),
        text: () => Buffer.concat(s.messages).toString() };
      stream.onhead = (h) => { s.open = true; s.protocol = h.pr; };
      stream.ondata = (b, flags) => { s.parts.push(Buffer.from(b)); stream.consumed(b.length); if (flags & 1) { s.messages.push(Buffer.concat(s.parts)); s.parts = []; } };
      stream.onend = (info) => { s.closed = info; };
      stream.onreset = (code) => { s.closed = { reset: code }; };
      return s;
    }
  };
  return phone;
}

async function pair(app, options = {}) {
  const res = await app.post('/relay/pair', {});
  if (res.status !== 200) throw new Error(res.text);
  const phone = await createPhone(Object.assign({ link: res.json.link }, options));
  await phone.until('online');
  return phone;
}

module.exports = { startRelay, online, createPhone, pair, socketClass, load, TOKEN, SHELL };
