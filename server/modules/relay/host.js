'use strict';
/*
 * The computer's end of remote access. Keeps one outbound websocket to the relay, answers the
 * handshakes of phones that arrive through it, and keeps a session per phone that survives the
 * connection for a while. What a phone may ask for is upstream.js; who is paired is relay.js.
 * Protocol: docs/adr/0002-remote-access-relay.md.
 */
const crypto = require('crypto');
const { connect } = require('./ws');
const { responder, keyPair } = require('./noise');

const RELAY_VERSION = 1;
const REGISTER = 'ghostdev-relay-register-v1';
const OPEN = 1, DATA = 2, CLOSE = 3;                                             // relay frames
const CONNECT = 0x01, PAIR = 0x02, ACCEPT = 0x03, TRANSPORT = 0x10, REFUSE = 0x7f; // phone frames
const BACKLOG = 32 * 1024 * 1024;
const PKCS8_ED = Buffer.from('302e020100300506032b657004220420', 'hex');

const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest();

// Both key pairs of this computer, as stored: 32-byte seeds.
function newIdentity() { return { noise: b64(crypto.randomBytes(32)), sign: b64(crypto.randomBytes(32)), created: Date.now() }; }
function openIdentity(stored) {
  const noise = keyPair(Buffer.from(stored.noise, 'base64url'));
  const signKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED, Buffer.from(stored.sign, 'base64url')]), format: 'der', type: 'pkcs8' });
  const signPub = crypto.createPublicKey(signKey).export({ format: 'der', type: 'spki' }).subarray(12);
  return { noise, signKey, signPub, id: b64(sha256(signPub).subarray(0, 16)) };
}
// Both ends mix this in: a handshake for another computer, purpose or version does not decrypt.
const prologue = (kind, machine) => Buffer.from(`ghostdev-relay/1\n${kind === PAIR ? 'pair' : 'connect'}\n${machine}`);

/**
 * createRelayHost({ url, token, identity, mux, devices, pairing, onStream, label, log, ... })
 * identity(): openIdentity() of now. mux: the mux.mjs module.
 * devices: { find(key) -> device | null, seen(device) }. pairing: { secret() -> Buffer | null,
 * complete(key, name) -> device | null } (null: the code was used or ran out meanwhile).
 * onStream(stream, head, session): session = { id, device, closed, onclose: Set }.
 */
function createRelayHost({ url, token = '', identity, mux, devices, pairing, onStream, label = '', version = '', log = () => {}, onChange = () => {}, tls,
  graceMs = 2 * 60 * 1000, helloMs = 15 * 1000, pingMs = 25 * 1000, retryMs = 1000, retryMaxMs = 60 * 1000, handshakesPerMinute = 60, maxWaiting = 16, maxSessions = 4 }) {
  const { Session, ProtocolError, jsonFrame, readJson } = mux;
  const target = new URL(url);
  const address = `${target.protocol === 'https:' || target.protocol === 'wss:' ? 'wss' : 'ws'}://${target.host}/v1/machine`;
  const peers = new Map();    // number the relay gave -> the phone's connection
  const sessions = new Map(); // id -> session
  let conn = null, stopped = false, wait = retryMs, timer = null, beat = null;
  let state = 'connecting', problem = '';
  let handshakes = [];

  const setState = (next, why = '') => { if (state === next && problem === why) return; state = next; problem = why; onChange(); };

  // ---- to the relay ----
  function frame(kind, number, payload) {
    if (!conn) return;
    if (conn.buffered > BACKLOG) { conn.destroy(); return; }
    const head = Buffer.alloc(5);
    head[0] = kind;
    head.writeUInt32BE(number, 1);
    conn.send(payload ? Buffer.concat([head, payload]) : head);
  }

  async function dial() {
    clearTimeout(timer);
    if (stopped) return;
    if (state !== 'refused') setState('connecting', problem);
    let mine;
    try { mine = await connect(address, { maxMessage: 80 * 1024, tls }); } catch (e) { again(e.message); return; }
    if (stopped) { mine.destroy(); return; }
    conn = mine;
    let registered = false, alive = true;
    const me = identity();
    const deadline = setTimeout(() => mine.destroy(), helloMs);
    beat = setInterval(() => { if (!alive) { mine.destroy(); return; } alive = false; mine.ping(); }, pingMs);
    beat.unref();
    mine.on('pong', () => { alive = true; });
    mine.on('message', (data) => {
      if (typeof data !== 'string') { if (registered) arrived(data); return; }
      let m;
      try { m = JSON.parse(data); } catch (e) { return; }
      if (m.t === 'challenge' && typeof m.nonce === 'string') {
        mine.send(JSON.stringify({ t: 'register', v: RELAY_VERSION, key: b64(me.signPub), host: target.host, token: token || undefined,
          sig: b64(crypto.sign(null, Buffer.from(`${REGISTER}\n${target.host}\n${m.nonce}`), me.signKey)) }));
      } else if (m.t === 'registered') {
        registered = true;
        clearTimeout(deadline);
        wait = retryMs;
        setState('online');
      }
    });
    mine.on('close', (code, reason) => {
      clearTimeout(deadline);
      clearInterval(beat);
      if (conn === mine) conn = null;
      for (const peer of [...peers.values()]) leave(peer);
      again(registered ? '' : code >= 4400 ? reason : 'the relay closed the connection', code === 4401 || code === 4403 || code === 4426);
    });
  }
  function again(why, refused = false) {
    if (stopped) return;
    if (why && why !== problem) log(`cannot use ${target.host}: ${why}`);
    setState(refused ? 'refused' : 'connecting', why);
    timer = setTimeout(dial, wait * (0.75 + Math.random() / 2));
    timer.unref();
    wait = Math.min(wait * 2, retryMaxMs);
  }

  // ---- phones ----
  function arrived(data) {
    if (data.length < 5) return;
    const kind = data[0], number = data.readUInt32BE(1), payload = data.subarray(5);
    if (kind === OPEN) {
      const waiting = [...peers.values()].filter((p) => !p.session).length;
      if (waiting >= maxWaiting) { frame(CLOSE, number); return; }
      const peer = { number, step: 'handshake', keys: null, device: null, session: null, timer: setTimeout(() => drop(peer), helloMs) };
      peers.set(number, peer);
      return;
    }
    const peer = peers.get(number);
    if (!peer) return;
    if (kind === CLOSE) { leave(peer); return; }
    if (kind !== DATA || !payload.length) return;
    try {
      if (peer.step === 'handshake') handshake(peer, payload);
      else if (payload[0] === TRANSPORT) message(peer, peer.keys.receive.decrypt(payload.subarray(1)));
      else throw new ProtocolError('unexpected frame');
    } catch (e) {
      // A frame that was altered, repeated or invented, by the relay or on the way. The session
      // stays: the phone comes back with a new handshake and goes on where it was.
      const session = peer.session;
      drop(peer);
      if (e instanceof ProtocolError && session) end(session, 'protocol');
    }
  }

  function transmit(peer, plain) { frame(DATA, peer.number, Buffer.concat([Buffer.from([TRANSPORT]), peer.keys.send.encrypt(plain)])); }

  function refuse(peer, code) {
    frame(DATA, peer.number, Buffer.concat([Buffer.from([REFUSE]), Buffer.from(code)]));
    drop(peer);
  }

  function handshake(peer, payload) {
    const now = Date.now();
    handshakes = handshakes.filter((at) => at > now - 60000);
    if (handshakes.length >= handshakesPerMinute) { refuse(peer, 'busy'); return; }
    handshakes.push(now);
    const kind = payload[0];
    if (kind !== CONNECT && kind !== PAIR) { refuse(peer, 'version'); return; }
    const psk = kind === PAIR ? pairing.secret() : null;
    if (kind === PAIR && !psk) { refuse(peer, 'code'); return; }
    const me = identity();
    const noise = responder({ prologue: prologue(kind, me.id), psk, s: me.noise });
    let from;
    // Not made for this computer, or not with this code.
    try { from = noise.read(payload.subarray(1)); } catch (e) { refuse(peer, kind === PAIR ? 'code' : 'handshake'); return; }
    peer.key = b64(from.rs);
    peer.pair = kind === PAIR;
    peer.keys = noise.write();
    peer.step = 'hello';
    frame(DATA, peer.number, Buffer.concat([Buffer.from([ACCEPT]), peer.keys.message]));
  }

  // The first message under the final keys proves that the phone is there now, with its key:
  // only from here on is anything done for it.
  function hello(peer, m) {
    const device = (peer.pair && pairing.complete(peer.key, m.name)) || devices.find(peer.key);
    if (!device) {
      transmit(peer, jsonFrame(mux.BYE, { code: 'unpaired' })); // encrypted: only this computer can say so
      drop(peer);
      return;
    }
    if (m.v !== mux.VERSION) { transmit(peer, jsonFrame(mux.BYE, { code: 'version' })); drop(peer); return; }
    clearTimeout(peer.timer);
    peer.device = device;
    devices.seen(device);
    const mine = (id) => { const s = typeof id === 'string' ? sessions.get(id) : null; return s && s.device.id === device.id ? s : null; };
    const gone = mine(m.drop);
    if (gone) end(gone, 'replaced');
    let session = m.resume ? mine(m.resume.sid) : null;
    const resumed = !!session;
    if (session && session.peer) { const old = session.peer; leave(old); frame(CLOSE, old.number); }
    if (!session) {
      const own = [...sessions.values()].filter((s) => s.device.id === device.id);
      const idle = own.filter((s) => !s.peer);
      if (own.length >= maxSessions) end(idle[0] || own[0], 'replaced');
      session = create(device);
    }
    clearTimeout(session.timer);
    session.peer = peer;
    peer.session = session;
    peer.step = 'open';
    transmit(peer, jsonFrame(mux.WELCOME, { v: mux.VERSION, sid: session.id, resumed, rx: session.mux.received, label, version, device: device.id }));
    session.mux.attach((plain) => transmit(peer, plain), resumed ? m.resume.rx : 0);
    onChange();
  }

  function create(device) {
    const session = { id: b64(crypto.randomBytes(16)), device, peer: null, closed: false, timer: null, onclose: new Set() };
    session.mux = new Session({ opener: false, onstream: (stream, head) => onStream(stream, head, session) });
    sessions.set(session.id, session);
    return session;
  }

  function message(peer, plain) {
    const type = plain[0];
    if (peer.step === 'hello') {
      if (type !== mux.HELLO) throw new ProtocolError('no HELLO');
      hello(peer, readJson(plain.subarray(1)));
      return;
    }
    if (type === mux.PING) { transmit(peer, Buffer.from([mux.PONG])); return; }
    if (type === mux.PONG) return;
    if (type === mux.BYE) { const s = peer.session; drop(peer); end(s, 'bye'); return; }
    peer.session.mux.receive(plain);
    if (peer.session && peer.session.mux.closed) { const s = peer.session; drop(peer); end(s, 'overflow'); }
  }

  // The connection is gone; its session waits a while for the phone to come back.
  function leave(peer) {
    if (!peers.delete(peer.number)) return;
    clearTimeout(peer.timer);
    const session = peer.session;
    peer.session = null;
    if (!session || session.peer !== peer) return;
    session.peer = null;
    session.mux.detach();
    session.timer = setTimeout(() => end(session, 'expired'), graceMs);
    session.timer.unref();
    onChange();
  }
  function drop(peer) { if (peers.has(peer.number)) frame(CLOSE, peer.number); leave(peer); }

  function end(session, code) {
    if (session.closed) return;
    session.closed = true;
    clearTimeout(session.timer);
    sessions.delete(session.id);
    const peer = session.peer;
    if (peer) {
      session.peer = null;
      peer.session = null;
      try { transmit(peer, jsonFrame(mux.BYE, { code })); } catch (e) { /* the keys are used up */ }
      drop(peer);
    }
    session.mux.close(code);
    for (const fn of session.onclose) fn();
    onChange();
  }

  dial();
  return {
    status: () => ({ state, problem, connected: [...new Set([...sessions.values()].filter((s) => s.peer).map((s) => s.device.id))] }),
    // The device is no longer paired: whatever it has open ends now.
    revoke(id) { for (const s of [...sessions.values()]) if (s.device.id === id) end(s, 'unpaired'); },
    // Another identity: every phone is a stranger, and the relay knows this computer by another id.
    restart() { for (const s of [...sessions.values()]) end(s, 'unpaired'); wait = retryMs; if (conn) conn.destroy(); },
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(beat);
      for (const s of [...sessions.values()]) end(s, 'stopped');
      for (const peer of peers.values()) clearTimeout(peer.timer);
      if (conn) { conn.close(1001, 'stopping'); conn.socket.unref(); if (conn.timer) conn.timer.unref(); }
    }
  };
}

module.exports = { createRelayHost, newIdentity, openIdentity, prologue, REGISTER, CONNECT, PAIR, ACCEPT, TRANSPORT, REFUSE };
