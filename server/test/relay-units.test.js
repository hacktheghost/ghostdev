'use strict';
// Remote access, in parts: the handshake against published vectors on both implementations and
// between them, the stream layer with its credit and its resume, and the websocket code.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const P = require('path');
const vm = require('vm');
const noise = require('../modules/relay/noise');
const ws = require('../modules/relay/ws');
const { allowedPath } = require('../modules/relay/upstream');
const { relayConfig } = require('../modules/relay');
const { listen } = require('./helpers/ports');
const { waitFor } = require('./helpers/server-harness');
const { load, SHELL } = require('./helpers/relay-stack');

const { vectors } = JSON.parse(fs.readFileSync(P.join(__dirname, 'fixtures', 'relay', 'noise-vectors.json'), 'utf8'));
const hex = (text) => Buffer.from(text, 'hex');
const PKCS8 = hex('302e020100300506032b656e04220420');
const browserKeys = async (raw) => ({
  privateKey: await crypto.webcrypto.subtle.importKey('pkcs8', Buffer.concat([PKCS8, raw]), { name: 'X25519' }, false, ['deriveBits']),
  pub: new Uint8Array(noise.keyPair(raw).pub)
});
const same = (actual, expected, what) => assert.strictEqual(Buffer.from(actual).toString('hex'), expected, what);

test('the files both ends share are the same', () => {
  const read = (...parts) => fs.readFileSync(P.join(__dirname, '..', '..', ...parts), 'utf8');
  assert.strictEqual(read('relay', 'ws.js'), read('server', 'modules', 'relay', 'ws.js'));
  assert.strictEqual(read('relay', 'shell', '_relay', 'mux.mjs'), read('server', 'modules', 'relay', 'mux.mjs'));
});

for (const v of vectors) {
  const psk = v.init_psks ? hex(v.init_psks[0]) : null;
  const rest = v.messages.slice(2);
  // Messages 3, 5, ... go from the initiator; 4, 6, ... back.
  test(`${v.protocol_name}: the published vectors, node:crypto`, () => {
    const s = noise.keyPair(hex(v.init_static)), rsPair = noise.keyPair(hex(v.resp_static));
    same(rsPair.pub, v.init_remote_static);
    const i = noise.initiator({ prologue: hex(v.init_prologue), psk, s, rs: rsPair.pub, ephemeral: noise.keyPair(hex(v.init_ephemeral)) });
    const r = noise.responder({ prologue: hex(v.resp_prologue), psk, s: rsPair, ephemeral: noise.keyPair(hex(v.resp_ephemeral)) });
    same(i.write(hex(v.messages[0].payload)), v.messages[0].ciphertext, 'message 1');
    const from = r.read(hex(v.messages[0].ciphertext));
    same(from.payload, v.messages[0].payload);
    same(from.rs, s.pub.toString('hex'));
    const b = r.write(hex(v.messages[1].payload));
    same(b.message, v.messages[1].ciphertext, 'message 2');
    const a = i.read(b.message);
    same(a.hash, v.handshake_hash);
    same(b.hash, v.handshake_hash);
    rest.forEach((m, n) => {
      const [from2, to] = n % 2 ? [b, a] : [a, b];
      same(from2.send.encrypt(hex(m.payload)), m.ciphertext, `message ${n + 3}`);
      same(to.receive.decrypt(hex(m.ciphertext)), m.payload);
    });
  });

  test(`${v.protocol_name}: the published vectors, WebCrypto`, async () => {
    const { initiator } = await load('noise.mjs');
    const i = await initiator({ prologue: hex(v.init_prologue), psk, s: await browserKeys(hex(v.init_static)), rs: hex(v.init_remote_static), ephemeral: await browserKeys(hex(v.init_ephemeral)) });
    same(await i.write(hex(v.messages[0].payload)), v.messages[0].ciphertext, 'message 1');
    const a = await i.read(new Uint8Array(hex(v.messages[1].ciphertext)));
    same(a.payload, v.messages[1].payload);
    same(a.hash, v.handshake_hash);
    for (const [n, m] of rest.entries()) {
      if (n % 2) same(await a.receive.decrypt(hex(m.ciphertext)), m.payload);
      else same(await a.send.encrypt(hex(m.payload)), m.ciphertext, `message ${n + 3}`);
    }
  });
}

test('browser and computer agree; another key, secret or purpose does not get in', async () => {
  const { initiator, generateKeys } = await load('noise.mjs');
  const computer = noise.keyPair(), other = noise.keyPair(), s = await generateKeys();
  const prologue = Buffer.from('p'), psk = crypto.randomBytes(32);
  const i = await initiator({ prologue, psk, s, rs: computer.pub });
  const first = Buffer.from(await i.write());
  const read = (options) => noise.responder(Object.assign({ prologue, psk, s: computer }, options)).read(first);
  assert.throws(() => read({ s: other }), 'another computer');
  assert.throws(() => read({ psk: crypto.randomBytes(32) }), 'another secret');
  assert.throws(() => read({ psk: null }), 'the pattern without a secret');
  assert.throws(() => read({ prologue: Buffer.from('q') }), 'another prologue');
  for (const at of [0, 31, 40, first.length - 1]) {
    const bad = Buffer.from(first);
    bad[at] ^= 1;
    assert.throws(() => noise.responder({ prologue, psk, s: computer }).read(bad), `byte ${at} changed`);
  }
  assert.throws(() => noise.responder({ prologue, psk, s: computer }).read(Buffer.concat([Buffer.alloc(32), first.subarray(32)])), 'a public key of zeros');

  const r = noise.responder({ prologue, psk, s: computer });
  assert.deepStrictEqual(r.read(first).rs, Buffer.from(s.pub));
  const b = r.write();
  const a = await i.read(new Uint8Array(b.message));
  const m1 = Buffer.from(await a.send.encrypt(Buffer.from('one'))), m2 = Buffer.from(await a.send.encrypt(Buffer.from('two')));
  assert.throws(() => b.receive.decrypt(m2), 'out of order');
  assert.strictEqual(b.receive.decrypt(m1).toString(), 'one');
  assert.throws(() => b.receive.decrypt(m1), 'repeated');
  assert.strictEqual(b.receive.decrypt(m2).toString(), 'two');
  // An answer made by somebody without the computer's key.
  const forged = noise.responder({ prologue, psk, s: computer });
  forged.read(first);
  const answer = Buffer.from(forged.write().message);
  answer[5] ^= 1;
  await assert.rejects(i.read(new Uint8Array(answer)));
});

// ---- streams ----

async function two({ onstream }) {
  const mux = await load('mux.mjs');
  const later = (fn) => { const t = setTimeout(fn, 5); t.unref(); return t; };
  const phone = new mux.Session({ opener: true, later }), computer = new mux.Session({ opener: false, onstream, later });
  const wire = { frames: 0, bytes: 0, dropAfter: Infinity };
  const link = () => {
    const pass = (to) => (frame) => { wire.frames++; wire.bytes += frame.length; if (wire.frames <= wire.dropAfter) setImmediate(() => { if (to.transmit) to.receive(Uint8Array.from(frame)); }); };
    const [a, b] = [phone.received, computer.received];
    phone.attach(pass(computer), b);
    computer.attach(pass(phone), a);
  };
  link();
  return { mux, phone, computer, wire, link, cut: () => { phone.detach(); computer.detach(); } };
}

test('credit: a reader that does not read stops the writer, and only its stream', async () => {
  const servers = [];
  const { phone, mux } = await two({ onstream: (s) => servers.push(s) });
  const slow = phone.open({ k: 'http' }), quick = phone.open({ k: 'http' });
  let got = 0, quickGot = 0;
  slow.ondata = (b) => { got += b.length; };
  quick.ondata = (b) => { quickGot += b.length; quick.consumed(b.length); };
  await waitFor(() => servers.length === 2);
  assert.strictEqual(servers[0].write(new Uint8Array(1 << 20)), false);
  servers[1].write(new Uint8Array(1 << 20));
  await waitFor(() => quickGot === 1 << 20, { what: 'the other stream' });
  assert.strictEqual(got, mux.LIMITS.window);
  let drained = false;
  servers[0].ondrain = () => { drained = true; };
  slow.ondata = (b) => { got += b.length; slow.consumed(b.length); };
  slow.consumed(got);
  await waitFor(() => got === 1 << 20 && drained, { what: 'the rest' });
});

test('resume: nothing is lost, repeated or reordered across cut connections', async () => {
  let server;
  const { phone, computer, wire, link, cut } = await two({ onstream: (s) => { server = s; s.ondata = (b) => { s.consumed(b.length); s.write(b.slice()); }; s.onend = () => s.end(); } });
  const total = 600 * 1024;
  const sent = crypto.randomBytes(total);
  const back = [];
  const stream = phone.open({ k: 'ws' }, { interactive: true });
  let ended = false;
  stream.ondata = (b) => { back.push(Buffer.from(b)); stream.consumed(b.length); };
  stream.onend = () => { ended = true; };
  for (let at = 0; at < total; at += 7001) stream.write(new Uint8Array(sent.subarray(at, at + 7001)));
  stream.end();
  for (let round = 0; round < 12 && !ended; round++) {
    wire.dropAfter = wire.frames + 25; // the rest of this connection goes nowhere
    await new Promise((r) => setTimeout(r, 25));
    cut();
    await new Promise((r) => setTimeout(r, 5));
    wire.dropAfter = Infinity;
    link();
  }
  await waitFor(() => ended, { what: 'the end' });
  assert.ok(Buffer.concat(back).equals(sent));
  assert.ok(server.sentEnd);
  await waitFor(() => !phone.unacked.length && !computer.unacked.length, { what: 'acknowledgements' });
  assert.strictEqual(phone.unackedBytes + computer.unackedBytes, 0);
});

test('a side that breaks the rules is cut off', async () => {
  const mux = await load('mux.mjs');
  const make = () => { const s = new mux.Session({ opener: false, onstream: (x) => { x.ondata = () => {}; } }); s.attach(() => {}, 0); return s; };
  const frame = (type, id, body = []) => Uint8Array.from([type, 0, 0, 0, id, ...body]);
  const open = (id) => frame(mux.OPEN, id, Buffer.from('{"k":"x"}'));
  const breaks = (what, ...frames) => { const s = make(); assert.throws(() => frames.forEach((f) => s.receive(f)), mux.ProtocolError, what); };
  breaks('a stream out of turn', open(2));
  breaks('data for a stream that never was', frame(mux.DATA, 1, [0, 1]));
  breaks('an unknown type', frame(0x40, 1));
  breaks('not JSON', frame(mux.OPEN, 1, Buffer.from('nope')));
  breaks('more credit than there is', open(1), frame(mux.WINDOW, 1, [0, 0, 0, 1]));
  breaks('an acknowledgement of the future', mux.jsonFrame(mux.ACK, {}));
  const over = make();
  over.receive(open(1));
  const big = new Uint8Array(6 + mux.LIMITS.chunk);
  big.set(frame(mux.DATA, 1, [0]));
  assert.throws(() => { for (let i = 0; i < 9; i++) over.receive(big); }, mux.ProtocolError, 'more than was allowed');
  assert.throws(() => make().attach(() => {}, 5), mux.ProtocolError, 'a resume from the future');
});

// ---- the pieces around ----

test('websocket: sizes, fragments, text, close codes and limits', async () => {
  const server = http.createServer();
  const seen = [];
  server.on('upgrade', (req, socket, head) => {
    const conn = ws.accept(req, socket, head, { maxMessage: 100000 });
    if (!conn) return;
    conn.on('message', (m) => conn.send(m));
    conn.on('close', (code, reason) => seen.push([code, reason]));
  });
  const port = await listen(server);
  const conn = await ws.connect(`ws://127.0.0.1:${port}/`);
  const got = [];
  conn.on('message', (m) => got.push(m));
  const sent = [Buffer.alloc(0), crypto.randomBytes(1), crypto.randomBytes(125), crypto.randomBytes(126), crypto.randomBytes(65535), crypto.randomBytes(65536), 'texto con ñ y 👻'];
  for (const m of sent) conn.send(m);
  await waitFor(() => got.length === sent.length);
  assert.deepStrictEqual(got, sent);
  conn.close(4001, 'done');
  await waitFor(() => seen.length === 1);
  assert.deepStrictEqual(seen[0], [4001, 'done']);
  const big = await ws.connect(`ws://127.0.0.1:${port}/`);
  let closed = null;
  big.on('close', (code) => { closed = code; });
  big.send(crypto.randomBytes(100001));
  await waitFor(() => closed !== null && seen.length === 2);
  assert.strictEqual(seen[1][0], 1009);
  await assert.rejects(ws.connect(`ws://127.0.0.1:${port}/`, { headers: { 'Sec-WebSocket-Version': '8' }, timeout: 2000 }).then((c) => { c.destroy(); throw new Error('open'); }), /open|refused/);
  server.close();
  server.closeAllConnections();
});

test('paths a phone may ask for, however they are spelled', () => {
  for (const p of ['/', '/js/main.js', '/api/sessions', '/tty/', '/api/agents', '/api/relay']) assert.strictEqual(allowedPath(p), true, p);
  for (const p of ['/api/agent/report', '/agent/x', '/hooks/a', '/api/hooks/a', '/api/%61gent/x', '/api//agent/x', '/api/./agent/x', '/API/agent/x', '/api/local/enter', '/x/%2e%2e/api', '/a%5cb', '/%zz', '/a%00']) assert.strictEqual(allowedPath(p), false, p);
});

test('settings: off by default, https only, and only this machine behind it', () => {
  assert.strictEqual(relayConfig({}), null);
  assert.strictEqual(relayConfig({ GHOSTDEV_RELAY_URL: 'https://relay.example' }).page, 'https://relay.example');
  for (const url of ['http://relay.example', 'relay.example', 'https://u:p@relay.example', 'https://relay.example/x']) assert.throws(() => relayConfig({ GHOSTDEV_RELAY_URL: url }), url);
  const target = (value) => relayConfig({ GHOSTDEV_RELAY_URL: 'https://relay.example', GHOSTDEV_RELAY_TARGET: value }).target;
  assert.strictEqual(target('http://127.0.0.1:7680'), 'http://127.0.0.1:7680');
  for (const value of ['http://192.0.2.1', 'https://127.0.0.1', 'http://example.com', 'http://127.0.0.1/x']) assert.throws(() => target(value), value);
});

test('the page of the relay: every file is there and known to its service worker, under a version that changes with them', () => {
  const root = P.join(SHELL, '..');
  const sw = fs.readFileSync(P.join(root, 'sw.js'), 'utf8');
  const files = [...vm.runInNewContext(/const FILES = (\[[\s\S]*?\]);/.exec(sw)[1])];
  const there = fs.readdirSync(SHELL).map((name) => `/_relay/${name}`);
  assert.deepStrictEqual(files.filter((f) => f.startsWith('/_relay/')).sort(), there.sort());
  const hash = crypto.createHash('sha256');
  for (const f of files) hash.update(f).update(fs.readFileSync(P.join(root, f === '/' ? 'index.html' : f)));
  const version = hash.digest('hex').slice(0, 12);
  // Phones keep the old files until this changes.
  assert.strictEqual(/const VERSION = '(\w+)'/.exec(sw)[1], version, `set VERSION in relay/shell/sw.js to '${version}'`);
});

test('the page of the relay says everything in four languages', async () => {
  const { strings } = await load('strings.mjs');
  const vars = (text) => (text.match(/\{\w+\}/g) || []).sort().join();
  for (const [key, row] of Object.entries(strings)) {
    assert.strictEqual(row.length, 4, key);
    for (const text of row) assert.ok(text && vars(text) === vars(row[0]), `${key}: ${text}`);
  }
  const page = fs.readFileSync(P.join(SHELL, 'page.mjs'), 'utf8');
  for (const [, key] of page.matchAll(/\bt\('(\w+)'[,)]/g)) assert.ok(strings[key], key);
});
