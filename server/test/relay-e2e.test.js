'use strict';
// Remote access end to end: a relay, a ghostdev with no port open to the phone, and the
// phone's own client code. What the relay sees is recorded and looked at.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const P = require('path');
const { spawn } = require('child_process');
const auth = require('../lib/auth');
const ws = require('../modules/relay/ws');
const { whichSync } = require('../lib/exec');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { needsTmux } = require('./helpers/platform');
const { listen } = require('./helpers/ports');
const { startRelay, online, createPhone, pair, socketClass, load, TOKEN } = require('./helpers/relay-stack');

const h = createHarness('gdrelay-');
const WEB = P.join(__dirname, '..', '..', 'web');
const open = [];     // to close after each test
const later = (thing) => { open.push(thing); return thing; };
test.afterEach(async () => { for (const thing of open.splice(0).reverse()) await (thing.stop ? thing.stop() : thing.close()); });
test.after(() => h.cleanup());

let n = 0;
async function stack({ env = {}, relayEnv, relayOptions, state } = {}) {
  const relay = later(await startRelay(relayEnv, relayOptions));
  const app = later(await h.boot(Object.assign({ GHOSTDEV_WEB_ROOT: WEB, GHOSTDEV_STATE_DIR: state || P.join(h.env.GHOSTDEV_STATE_DIR, `r${++n}`), GHOSTDEV_NODE_LABEL: 'devbox',
    GHOSTDEV_RELAY_URL: relay.url, GHOSTDEV_RELAY_TOKEN: TOKEN }, env)));
  // The gateway: the API lives under /api.
  const api = app.api;
  app.api = (method, path, opts) => api(method, '/api' + path, opts);
  app.get = async (path) => (await app.api('GET', path)).json;
  app.post = (path, body) => app.api('POST', path, { body });
  await online(app);
  return { relay, app };
}
const paired = async (app, options) => { const phone = await pair(app, options); later(phone.client); return phone; };
const phoneWith = async (options) => { const phone = await createPhone(options); later(phone.client); return phone; };
const devices = async (app) => (await app.get('/relay')).devices;

test('off by default: no connection, nothing written, and pairing says so', async () => {
  const app = later(await h.boot({ GHOSTDEV_STATE_DIR: P.join(h.env.GHOSTDEV_STATE_DIR, 'off') }));
  assert.deepStrictEqual(await app.get('/relay'), { enabled: false, problem: '' });
  const res = await app.post('/relay/pair', {});
  assert.deepStrictEqual([res.status, res.json.code], [409, 'relay.off']);
  assert.ok(!JSON.stringify(app.server.app.parts.store.get('mod:relay:identity') || null).includes('noise'));
});

test('a paired phone uses the API, sends files, follows events and loads the app; the relay sees none of it', async () => {
  const { relay, app } = await stack();
  const phone = await paired(app, { name: 'Dani <b>phone</b>' });
  assert.strictEqual(phone.welcomes[0].label, 'devbox');
  assert.deepStrictEqual((await devices(app)).map((d) => [d.name, d.connected]), [['Dani bphoneb', true]]);
  const notice = (await app.get('/notices')).find((x) => x.code === 'relay.paired');
  assert.deepStrictEqual(notice.params, { device: 'Dani bphoneb' });

  const page = await phone.fetch('/');
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /<title>GHOST\.dev/);
  const script = await phone.fetch('/js/main.js');
  assert.ok(script.bytes.equals(fs.readFileSync(P.join(WEB, 'js', 'main.js'))));
  assert.strictEqual((await phone.fetch('/js/main.js', { headers: { 'if-none-match': script.headers.etag } })).status, 304);

  const marker = `secret-${crypto.randomBytes(12).toString('hex')}`;
  const body = Buffer.concat([Buffer.from(marker), crypto.randomBytes(3 << 20), Buffer.from(marker)]);
  const up = await phone.fetch(`/api/fs/upload?path=&name=${marker}.bin`, { method: 'PUT', body });
  assert.strictEqual(up.status, 200, up.text);
  assert.ok(fs.readFileSync(P.join(h.root, `${marker}.bin`)).equals(body));
  assert.ok((await phone.fetch(`/api/fs/read?path=${marker}.bin`)).bytes.equals(body));

  const events = await phone.events('/api/events');
  await waitFor(() => /event: sessions/.test(events.body), { what: 'the first event' });
  app.server.app.parts.events.emit('probe', { marker });
  await waitFor(() => events.body.includes(marker), { what: 'an event' });
  events.cancel();

  // The guards of the API hold here as well, and the routes that are not for phones do not exist.
  assert.strictEqual((await phone.fetch('/api/sessions/kill', { method: 'POST', headers: { 'x-ghostdev': '0' }, body: { s: 'x' } })).status, 403);
  for (const path of ['/api/agent/inbox', '/agent/inbox', '/hooks/claude', '/api/local/enter?k=x', '//example.com/', 'http://example.com/']) assert.strictEqual((await phone.fetch(path)).status, 404, path);
  assert.strictEqual(page.headers['set-cookie'], undefined);

  const passed = Buffer.concat(relay.seen.map(([, bytes]) => bytes));
  assert.ok(passed.length > 2 * body.length, 'the relay did carry the file, both ways');
  for (const word of [marker, 'sessions', 'GHOST.dev', 'text/event-stream', 'devbox', 'Dani', '"k":"http"', '/api/']) assert.ok(!passed.includes(word), `the relay saw "${word}"`);
  // Ciphertext does not compress.
  assert.ok(require('zlib').deflateSync(passed.subarray(0, 1 << 20)).length > (1 << 20) * 0.999);
});

test('a large file dropped on a phone goes through in pieces, also when the connection is cut on the way', async () => {
  const { app } = await stack();
  const phone = await paired(app);
  const dir = P.join(h.root, 'from-phone');
  fs.mkdirSync(dir);
  const body = crypto.randomBytes(40 << 20), PIECE = 4 << 20;
  const { json: begun } = await phone.fetch('/api/drops/begin', { method: 'POST', body: { dir: 'from-phone', items: [{ path: 'video.mov', size: body.length }] } });
  let cuts = 0;
  for (let at = 0; at < body.length;) {
    const sending = phone.fetch(`/api/drops/chunk?id=${begun.id}&n=0&at=${at}`, { method: 'PUT', body: body.subarray(at, at + PIECE) });
    if ((at / PIECE) % 4 === 1) { cuts++; setTimeout(() => phone.client.interrupt(), 5); }
    const sent = await sending;
    assert.strictEqual(sent.status, 200, sent.text);
    at = sent.json.have;
  }
  assert.strictEqual(cuts, 3);
  assert.strictEqual((await phone.fetch('/api/drops/finish', { method: 'POST', body: { id: begun.id } })).status, 200);
  assert.deepStrictEqual(fs.readdirSync(dir), ['video.mov']);
  assert.ok(fs.readFileSync(P.join(dir, 'video.mov')).equals(body));
});

test('a pairing code works once, for a while, and only as it was shown', async () => {
  const { app } = await stack();
  const first = (await app.post('/relay/pair', {})).json;
  assert.ok(first.expires > Date.now() + 9 * 60000 && first.expires < Date.now() + 11 * 60000);
  const second = (await app.post('/relay/pair', {})).json;
  const refused = async (link, what) => { const phone = await phoneWith({ link }); await phone.until('refused:code'); assert.deepStrictEqual(await devices(app), [], what); };
  await refused(first.link, 'a newer code replaces the older one');
  const phone = await phoneWith({ link: second.link });
  await phone.until('online');
  const again = await phoneWith({ link: second.link });
  await again.until('refused:code');
  assert.strictEqual((await devices(app)).length, 1);
  const third = (await app.post('/relay/pair', {})).json;
  await app.post('/relay/pair/cancel', {});
  const late = await phoneWith({ link: third.link });
  await late.until('refused:code');
  assert.strictEqual((await devices(app)).length, 1);
});

test('an expired code is refused', async () => {
  const { app } = await stack();
  const { link } = (await app.post('/relay/pair', {})).json;
  const real = Date.now;
  Date.now = () => real() + 11 * 60000;
  try { const phone = await phoneWith({ link }); await phone.until('refused:code'); } finally { Date.now = real; }
  assert.deepStrictEqual(await devices(app), []);
});

test('without the right keys nobody gets in: a stranger, a wrong computer key, an unpaired phone', async () => {
  const { app } = await stack();
  const phone = await paired(app);
  const { generateKeys } = await load('noise.mjs');
  const stranger = await phoneWith({ paired: { target: phone.target, keys: await generateKeys() } });
  await stranger.until('refused:unpaired');
  assert.strictEqual(stranger.welcomes.length, 0);
  assert.throws(() => stranger.client.request({ path: '/api/sessions' }), /closed/);

  const wrong = Object.assign({}, phone.target, { hostKey: new Uint8Array(crypto.randomBytes(32)) });
  const misled = await phoneWith({ paired: { target: wrong, keys: phone.keys } });
  await misled.until('refused:handshake');
  assert.strictEqual(misled.welcomes.length, 0);

  // Unpairing ends what is open, at once, and the phone does not come back.
  const events = await phone.events('/api/events');
  const [device] = await devices(app);
  assert.strictEqual((await app.post('/relay/revoke', { id: device.id })).status, 200);
  await phone.until('refused:unpaired');
  assert.ok(events.reset);
  const back = await phoneWith({ paired: phone });
  await back.until('refused:unpaired');
  assert.deepStrictEqual(await devices(app), []);
  assert.strictEqual((await app.post('/relay/revoke', { id: device.id })).json.code, 'relay.notFound');
});

test('rotating the keys makes every phone a stranger', async () => {
  const { app } = await stack();
  const phone = await paired(app);
  assert.strictEqual((await app.post('/relay/rotate', {})).status, 200);
  await phone.until('refused:unpaired');
  await waitFor(async () => (await app.get('/relay')).state === 'online');
  const old = await phoneWith({ paired: phone }); // the relay does not know that computer any more
  await old.until('waiting:computer');
  const fresh = await paired(app);
  assert.strictEqual((await fresh.fetch('/api/healthz')).status, 200);
});

// ---- a hostile relay ----

test('a frame that is repeated, altered, left out or invented ends the connection, and never reaches the API', async () => {
  const { app } = await stack();
  const phone = await paired(app);
  phone.client.stop();
  let trick = null;
  const attacks = {
    repeated: (bytes, send) => { send(bytes); send(bytes); },
    altered: (bytes, send) => { const bad = Buffer.from(bytes); bad[bad.length - 1] ^= 1; send(bad); },
    'left out': () => {},
    invented: (bytes, send) => { send(Buffer.concat([Buffer.from([0x10]), crypto.randomBytes(40)])); }
  };
  const WebSocket = socketClass({ rewrite: (bytes, send) => {
    if (trick && bytes[0] === 0x10) { const t = trick; trick = null; t(bytes, send); } else send(bytes);
  } });
  const client = await phoneWith({ paired: phone, options: { WebSocket } });
  await client.until('online');
  for (const [name, attack] of Object.entries(attacks)) {
    const file = `replay-${name.replace(' ', '-')}`;
    const lost = client.states.filter((s) => s === 'waiting:lost').length;
    const resumed = client.welcomes.length;
    trick = attack;
    // Creating a folder twice would answer 409: it is done exactly once, after the resume.
    const res = await client.fetch('/api/fs/mkdir', { method: 'POST', body: { path: '', name: file } });
    assert.strictEqual(res.status, 200, `${name}: ${res.text}`);
    assert.ok(fs.statSync(P.join(h.root, file)).isDirectory());
    await client.fetch('/api/healthz');
    await waitFor(() => client.states.filter((s) => s === 'waiting:lost').length > lost && client.welcomes.length > resumed, { what: `the connection to end (${name})` });
    await client.until('online');
    assert.strictEqual(client.welcomes.at(-1).resumed, true, name);
  }
});

test('a recorded conversation says nothing to the computer when it is played again', async () => {
  const { relay, app } = await stack();
  const phone = await paired(app);
  assert.strictEqual((await phone.fetch('/api/fs/mkdir', { method: 'POST', body: { path: '', name: 'once' } })).status, 200);
  const recorded = relay.seen.filter(([from]) => from === 'phone').map(([, bytes]) => bytes);
  phone.client.stop();
  fs.rmdirSync(P.join(h.root, 'once'));
  const [before] = await devices(app);
  await waitFor(async () => (await devices(app))[0].connected === false, { what: 'the phone to be gone' });
  const conn = later(await ws.connect(`ws://127.0.0.1:${relay.port}/v1/phone`));
  let closed = false;
  conn.on('close', () => { closed = true; });
  conn.stop = () => conn.destroy();
  const answers = [];
  conn.on('message', (m) => { answers.push(m); if (typeof m === 'string') for (const bytes of recorded) conn.send(bytes); });
  conn.send(JSON.stringify({ v: 1, machine: phone.target.machine }));
  await waitFor(() => closed, { what: 'the computer to hang up' });
  assert.ok(!fs.existsSync(P.join(h.root, 'once')));
  assert.ok(answers.every((m) => typeof m === 'string' || m[0] !== 0x10), 'nothing was said under the keys');
  const [after] = await devices(app);
  assert.deepStrictEqual([after.id, after.seen, after.connected], [before.id, before.seen, false]);
});

test('a message made for pairing is not accepted for connecting, nor another version', async () => {
  const { relay, app } = await stack();
  const phone = await paired(app);
  const pairing = relay.seen.find(([from, bytes]) => from === 'phone' && bytes[0] === 0x02)[1];
  for (const [first, expected] of [[Buffer.concat([Buffer.from([1]), pairing.subarray(1)]), 'handshake'], [Buffer.concat([Buffer.from([9]), pairing.subarray(1)]), 'version'], [pairing, 'code']]) {
    const conn = await ws.connect(`ws://127.0.0.1:${relay.port}/v1/phone`);
    const said = new Promise((resolve) => conn.on('message', (m) => { if (typeof m === 'string') conn.send(first); else resolve(m); }));
    conn.send(JSON.stringify({ v: 1, machine: phone.target.machine }));
    const answer = await said;
    assert.deepStrictEqual([answer[0], answer.subarray(1).toString()], [0x7f, expected]);
    conn.destroy();
  }
});

// ---- coming back ----

test('after a cut the same event stream and requests go on; after too long they end', async () => {
  const { app } = await stack();
  const phone = await paired(app);
  const events = await phone.events('/api/events');
  await waitFor(() => /event: sessions/.test(events.body));
  const emit = (i) => app.server.app.parts.events.emit('probe', { i });
  let cuts = 0;
  for (let i = 0; i < 30; i++) {
    emit(i);
    // There has to be a connection to cut: coming back from the last one takes as long as it takes.
    if (i % 10 === 5) { await waitFor(() => phone.welcomes.length === cuts + 1, { what: `connection ${cuts + 1}` }); cuts++; phone.client.interrupt(); emit(`cut${i}`); }
    await new Promise((r) => setTimeout(r, 10));
  }
  await waitFor(() => events.body.includes('{"i":29}'), { what: 'the last event' });
  const got = [...events.body.matchAll(/event: probe\ndata: (.*)/g)].map((m) => JSON.parse(m[1]).i);
  const expected = [];
  for (let i = 0; i < 30; i++) { expected.push(i); if (i % 10 === 5) expected.push(`cut${i}`); }
  assert.deepStrictEqual(got, expected);
  assert.deepStrictEqual(phone.welcomes.map((w) => w.resumed), [false, true, true, true]);
  assert.strictEqual(new Set(phone.welcomes.map((w) => w.sid)).size, 1);
  // What is asked while there is no connection waits for it.
  phone.client.interrupt();
  assert.strictEqual((await phone.fetch('/api/healthz')).status, 200);
  assert.strictEqual(events.reset, null);
});

test('the relay goes away and comes back: both ends find each other again', async () => {
  const { relay, app } = await stack();
  const phone = await paired(app);
  await relay.close();
  await phone.until('waiting');
  await waitFor(async () => (await app.get('/relay')).state === 'connecting');
  const again = await require('../../relay/server.js').createRelay(require('../../relay/server.js').configFrom({ RELAY_TOKENS: TOKEN, RELAY_CONNECTIONS_PER_MINUTE: '1000' }), { log: () => {} });
  await new Promise((resolve, reject) => { again.server.once('error', reject); again.server.listen(relay.port, '127.0.0.1', resolve); });
  later(again);
  await phone.until('online', 30000);
  assert.strictEqual(phone.welcomes.at(-1).resumed, true);
  assert.strictEqual((await phone.fetch('/api/healthz')).status, 200);
});

// ---- the sign-in ----

test('with the sign-in on: pairing needs it, the phone\'s key stands for it, and signing out everywhere unpairs', async () => {
  const state = P.join(h.env.GHOSTDEV_STATE_DIR, 'auth');
  const set = (password) => auth.setPassword(state, { user: 'dani', password, scrypt: { N: 1 << 14 } });
  await set('correct horse battery');
  const relay = later(await startRelay());
  const app = later(await h.boot({ GHOSTDEV_WEB_ROOT: WEB, GHOSTDEV_STATE_DIR: state, GHOSTDEV_AUTH: 'password', GHOSTDEV_RELAY_URL: relay.url, GHOSTDEV_RELAY_TOKEN: TOKEN }));
  const signIn = async (password) => {
    const res = await app.api('POST', '/api/auth/login', { body: { user: 'dani', password } });
    assert.strictEqual(res.status, 200, res.text);
    return { Cookie: res.headers['set-cookie'][0].split(';')[0] };
  };
  let me = await signIn('correct horse battery');
  const asked = (method, path, body) => app.api(method, '/api' + path, { headers: me, body: method === 'GET' ? undefined : body || {} });
  const site = { get: async (path) => (await asked('GET', path)).json, post: (path, body) => asked('POST', path, body) };
  await online(site);
  for (const [method, path] of [['GET', '/relay'], ['POST', '/relay/pair'], ['POST', '/relay/revoke'], ['POST', '/relay/rotate']]) {
    assert.strictEqual((await app.api(method, '/api' + path, method === 'GET' ? {} : { body: {} })).status, 401, path);
  }
  const phone = await paired(site);
  const status = await phone.fetch('/api/auth/status');
  assert.deepStrictEqual([status.json.authenticated, status.json.user], [true, 'dani']);
  assert.strictEqual((await phone.fetch('/api/sessions')).status, 200);
  // The phone cannot let others in, put others out, or read the cookie that is used for it.
  for (const path of ['pair', 'pair/cancel', 'revoke', 'rotate']) assert.strictEqual((await phone.fetch(`/api/relay/${path}`, { method: 'POST', body: {} })).json.code, 'relay.fromPhone', path);
  assert.ok(!JSON.stringify(status.headers).includes('gd_session'));
  const view = (await phone.fetch('/api/relay')).json;
  assert.deepStrictEqual([view.remote, view.self], [true, view.devices[0].id]);

  // Signing out on the phone unpairs it, and only it.
  const other = await paired(site);
  assert.strictEqual((await phone.fetch('/api/auth/logout', { method: 'POST', body: {} })).status, 200);
  await phone.until('refused:unpaired');
  assert.strictEqual((await other.fetch('/api/sessions')).status, 200);
  assert.strictEqual((await site.get('/relay')).devices.length, 1);

  // Signing out everywhere, for a lost phone: it does not come back by itself.
  assert.strictEqual((await site.post('/auth/logout-all')).status, 200);
  await other.until('refused:unpaired');
  me = await signIn('correct horse battery');
  assert.deepStrictEqual((await site.get('/relay')).devices, []);

  // A new password does the same, also while the server is down.
  const third = await paired(site);
  await app.close();
  open.splice(open.indexOf(app), 1);
  await set('another long password');
  const next = later(await h.boot(app.env));
  await third.until('refused:unpaired', 30000);
  assert.strictEqual((await next.api('GET', '/api/sessions')).status, 401);
});

test('a phone that was not seen for a month has to pair again', async () => {
  const { app } = await stack({ env: { GHOSTDEV_RELAY_DEVICE_DAYS: '7' } });
  const phone = await paired(app);
  phone.client.stop();
  await waitFor(async () => !(await devices(app))[0].connected);
  app.server.app.parts.store.update('mod:relay:devices', (all) => all.map((d) => ({ ...d, seen: Date.now() - 8 * 24 * 3600 * 1000 })));
  const back = await phoneWith({ paired: phone });
  await back.until('refused:unpaired');
});

// ---- the relay's own rules ----

test('the relay takes only a ghostdev with its token, and an id only from the holder of its key', async () => {
  const relay = later(await startRelay());
  const refused = later(await h.boot({ GHOSTDEV_STATE_DIR: P.join(h.env.GHOSTDEV_STATE_DIR, 'refused'), GHOSTDEV_RELAY_URL: relay.url, GHOSTDEV_RELAY_TOKEN: 'not-the-token-of-it' }));
  const status = await waitFor(async () => { const s = await refused.get('/relay'); return s.state === 'refused' && s; });
  assert.strictEqual(status.problem, 'token refused');
  assert.strictEqual((await refused.post('/relay/pair', {})).json.code, 'relay.offline');
  assert.strictEqual(relay.relay.machines.size, 0);

  const { REGISTER } = require('../../relay/server.js');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');
  const register = async (make) => {
    const conn = await ws.connect(`ws://127.0.0.1:${relay.port}/v1/machine`);
    return new Promise((resolve) => {
      conn.on('message', (m) => { const got = JSON.parse(m); if (got.t === 'challenge') conn.send(JSON.stringify(make(got.nonce))); else { conn.destroy(); resolve(got.t); } });
      conn.on('close', (code) => resolve(code));
    });
  };
  const host = `127.0.0.1:${relay.port}`;
  const sign = (nonce, where = host) => crypto.sign(null, Buffer.from(`${REGISTER}\n${where}\n${nonce}`), privateKey).toString('base64url');
  const good = (nonce) => ({ t: 'register', v: 1, token: TOKEN, key: raw, host, sig: sign(nonce) });
  assert.strictEqual(await register(good), 'registered');
  assert.strictEqual(await register((nonce) => ({ ...good(nonce), sig: sign('another nonce') })), 4403);
  assert.strictEqual(await register((nonce) => ({ ...good(nonce), host: 'other.example', sig: sign(nonce, 'other.example') })), 4403, 'signed for another relay');
  assert.strictEqual(await register((nonce) => ({ ...good(nonce), token: undefined })), 4401);
  assert.strictEqual(await register((nonce) => ({ ...good(nonce), v: 2 })), 4426);
  assert.throws(() => require('../../relay/server.js').configFrom({}), /RELAY_TOKENS/);
  assert.throws(() => require('../../relay/server.js').configFrom({ RELAY_TOKENS: 'short' }), /16 characters/);
});

test('the relay limits connections per address and phones per computer, and serves only its page', async () => {
  const { relay, app } = await stack({ relayEnv: { RELAY_MAX_PHONES: '2', RELAY_CONNECTIONS_PER_MINUTE: '12' } });
  const phone = await paired(app);
  const say = async (text) => {
    const conn = await ws.connect(`ws://127.0.0.1:${relay.port}/v1/phone`);
    return new Promise((resolve) => { conn.on('message', (m) => resolve({ m, conn })); conn.on('close', (code) => resolve({ code })); conn.send(text); });
  };
  const hello = JSON.stringify({ v: 1, machine: phone.target.machine });
  const second = await say(hello);
  assert.strictEqual(second.m, '{"t":"open"}');
  assert.strictEqual((await say(hello)).code, 4429);
  assert.strictEqual((await say(JSON.stringify({ v: 1, machine: 'nobody' }))).code, 4404);
  assert.strictEqual((await say('what')).code, 4400);
  second.conn.destroy();
  await assert.rejects((async () => { for (let i = 0; i < 12; i++) (await ws.connect(`ws://127.0.0.1:${relay.port}/v1/phone`)).destroy(); })(), { status: 429 });
  assert.strictEqual((await fetch(`${relay.url}/healthz`)).status, 200);
  for (const path of ['/server.js', '/../server.js', '/%2e%2e/server.js', '/_relay/nope.js', '/api/sessions']) assert.strictEqual((await fetch(relay.url + path)).status, 404, path);
  assert.strictEqual((await fetch(relay.url, { method: 'POST' })).status, 405);
});

// ---- terminals ----

// What nginx does in an install: the interface and /api from the server, /tty from ttyd.
async function front(ports) {
  const to = (req) => (req.url.startsWith('/tty') ? [ports.ttyd, req.url] : [ports.server, req.url.replace(/^\/api/, '')]);
  const server = http.createServer((req, res) => {
    const [port, path] = to(req);
    req.pipe(http.request({ host: '127.0.0.1', port, path, method: req.method, headers: req.headers, agent: false }, (up) => { res.writeHead(up.statusCode, up.headers); up.pipe(res); }).on('error', () => res.destroy()));
  });
  server.on('upgrade', (req, socket, head) => {
    const [port, path] = to(req);
    const up = net.connect(port, '127.0.0.1', () => {
      up.write(`${req.method} ${path} HTTP/1.1\r\n${req.rawHeaders.map((v, i) => (i % 2 ? `${v}\r\n` : `${v}: `)).join('')}\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    for (const s of [up, socket]) { s.on('error', () => {}); s.on('close', () => { up.destroy(); socket.destroy(); }); }
  });
  const port = await listen(server);
  return { port, close: () => { server.close(); server.closeAllConnections(); } };
}

const ttyd = whichSync('ttyd', process.env.PATH);
test('a terminal of ttyd through the tunnel: typing, a cut in the middle, the same shell after it', { skip: needsTmux || (!ttyd && 'ttyd is not installed') }, async () => {
  const relay = later(await startRelay());
  const child = spawn(ttyd, ['-p', '0', '-i', '127.0.0.1', '-b', '/tty', '-W', '-O', '-a', 'tmux', '-L', 'relay-e2e', '-f', '/dev/null', 'new-session', '-A', '-s'], { env: h.env, stdio: ['ignore', 'ignore', 'pipe'] });
  let said = '';
  child.stderr.on('data', (c) => { said += c; });
  later({ close: () => { child.kill(); try { require('child_process').execFileSync('tmux', ['-L', 'relay-e2e', 'kill-server'], { env: h.env, stdio: 'ignore' }); } catch (e) { /* gone */ } } });
  const port = await waitFor(() => (/Listening on port: (\d+)/.exec(said) || [])[1], { what: 'ttyd' });
  const ports = { server: 0, ttyd: Number(port) };
  const proxy = later(await front(ports));
  const app = later(await h.boot({ GHOSTDEV_STATE_DIR: P.join(h.env.GHOSTDEV_STATE_DIR, 'ttyd'), GHOSTDEV_RELAY_URL: relay.url, GHOSTDEV_RELAY_TOKEN: TOKEN, GHOSTDEV_RELAY_TARGET: `http://127.0.0.1:${proxy.port}` }));
  ports.server = app.port;
  await online(app);
  const phone = await paired(app);
  assert.strictEqual((await phone.fetch('/api/healthz')).json.ok, true);
  await waitFor(async () => (await phone.fetch('/tty/')).status === 200, { what: 'ttyd' });
  const token = (await phone.fetch('/tty/token')).json;
  const term = phone.socket('/tty/ws?arg=phone1', ['tty']);
  await waitFor(() => term.open, { what: 'the terminal websocket' });
  assert.strictEqual(term.protocol, 'tty');
  term.send(Buffer.from(JSON.stringify({ AuthToken: token.token, columns: 80, rows: 24 })));
  const type = (text) => term.send(Buffer.from('0' + text));
  await waitFor(() => term.messages.length > 1, { what: 'the first screen' });
  type('X=mark-$((40+2)); echo "$X"\r');
  await waitFor(() => term.text().includes('mark-42'), { what: 'the output of the command' });
  phone.client.interrupt();
  type('echo "after-$X"\r'); // typed while there is no connection
  await waitFor(() => term.text().includes('after-mark-42'), { what: 'the output after the cut' });
  assert.strictEqual(phone.welcomes.at(-1).resumed, true);
  assert.strictEqual(term.closed, null);
  const passed = Buffer.concat(relay.seen.map(([, b]) => b));
  assert.ok(!passed.includes('mark-42') && !passed.includes('AuthToken'));
  // Only terminals are reached by websocket, and only here.
  for (const url of ['/api/events', '/other', `ws://127.0.0.1:${relay.port}/v1/phone`, 'ws://example.com/', 'wss://127.0.0.1/tty/ws']) {
    const s = phone.socket(url);
    await waitFor(() => s.closed, { what: `${url} to be refused` });
    assert.deepStrictEqual(s.closed, { reset: 'refused' }, url);
  }
});

test('a terminal of the session host through the tunnel, with its ticket', { skip: !process.env.GHOSTDEV_HOST_BIN && 'needs GHOSTDEV_HOST_BIN' }, async () => {
  const state = P.join(h.env.GHOSTDEV_STATE_DIR, 'host');
  fs.mkdirSync(state, { recursive: true });
  const child = spawn(process.env.GHOSTDEV_HOST_BIN, ['--state-dir', state, '--idle-exit', '0'], { env: Object.assign({}, h.env, { GHOSTDEV_STATE_DIR: state }), stdio: 'ignore' });
  later({ close: () => child.kill() });
  await waitFor(() => fs.existsSync(P.join(state, 'host.json')), { what: 'the session host' });
  const { relay, app } = await stack({ state, env: { GHOSTDEV_TERMINAL: 'host' } });
  const phone = await paired(app);
  const ticket = await waitFor(async () => { const r = await phone.fetch('/api/tty/ticket', { method: 'POST', body: '' }); return r.status === 200 && r.json; }, { what: 'a ticket' });
  const term = phone.socket(`${ticket.url}${ticket.url.includes('?') ? '&' : '?'}arg=phone1&t=${encodeURIComponent(ticket.ticket)}`);
  await waitFor(() => term.open || term.closed, { what: 'the terminal websocket' });
  assert.ok(term.open, JSON.stringify(term.closed));
  term.send(JSON.stringify({ columns: 80, rows: 24 }));
  await waitFor(() => term.messages.length > 0, { what: 'the first screen' });
  term.send(Buffer.from('0echo host-$((40+2))\r'));
  await waitFor(() => term.text().includes('host-42'), { what: 'the output' });
  assert.ok(!Buffer.concat(relay.seen.map(([, b]) => b)).includes('host-42'));
});
