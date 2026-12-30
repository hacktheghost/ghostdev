'use strict';
/*
 * Remote access through a relay: a phone anywhere reaches this ghostdev, which opens no port and
 * only keeps one outbound websocket. Off unless GHOSTDEV_RELAY_URL is set. Phones are paired one
 * by one with a QR code; GET /relay, POST /relay/pair, /relay/pair/cancel, /relay/revoke,
 * /relay/rotate. Set-up: docs/remote-access.md. Design: docs/adr/0002-remote-access-relay.md.
 */
const crypto = require('crypto');
const net = require('net');
const os = require('os');
const { createRelayHost, newIdentity, openIdentity } = require('./relay/host');
const { createUpstream, MARK } = require('./relay/upstream');

const CODE_MS = 10 * 60 * 1000;
const MAX_DEVICES = 20;
const DAY = 24 * 3600 * 1000;
const DEFAULT_TARGET = 'http://127.0.0.1:7680'; // nginx, as the installer and the image set it up
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');

const isLoopback = (host) => host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));
const plainHost = (url) => url.hostname.replace(/^\[|\]$/g, '');

function originOf(name, value) {
  let url;
  try { url = new URL(value); } catch (e) { throw new Error(`${name} is not an address: ${value}`); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(plainHost(url)))) throw new Error(`${name} must be an https:// address`);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error(`${name} takes a scheme and a host only`);
  return url.origin;
}
// The interface is asked for on this machine and nowhere else: a phone never reaches further.
function targetOf(value) {
  let url;
  try { url = new URL(value); } catch (e) { throw new Error('GHOSTDEV_RELAY_TARGET is not an address'); }
  const own = Object.values(os.networkInterfaces()).flat().map((i) => i.address);
  if (url.protocol !== 'http:' || url.pathname !== '/' || !(isLoopback(plainHost(url)) || own.includes(plainHost(url)))) throw new Error('GHOSTDEV_RELAY_TARGET must be http:// on an address of this machine');
  return url.origin;
}

function relayConfig(env) {
  const given = String(env.GHOSTDEV_RELAY_URL || '').trim();
  if (!given) return null;
  const url = originOf('GHOSTDEV_RELAY_URL', given);
  const days = Number(env.GHOSTDEV_RELAY_DEVICE_DAYS);
  return {
    url, token: String(env.GHOSTDEV_RELAY_TOKEN || '').trim(),
    // Where the phone gets the page from; the relay itself unless told otherwise.
    page: env.GHOSTDEV_RELAY_PAGE_URL ? originOf('GHOSTDEV_RELAY_PAGE_URL', String(env.GHOSTDEV_RELAY_PAGE_URL).trim()) : url,
    target: env.GHOSTDEV_RELAY_TARGET ? targetOf(String(env.GHOSTDEV_RELAY_TARGET).trim()) : '',
    idleMs: (Number.isFinite(days) && days > 0 ? days : 30) * DAY
  };
}

const cleanName = (name) => (typeof name === 'string' ? name.replace(/[^\p{L}\p{N} .,'()+_-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40) : '') || 'Phone';

// options (tests): host (more options for createRelayHost), now, codeMs.
exports.register = (app, options = {}) => {
  const now = options.now || (() => Date.now());
  const fail = (status, message, code) => new app.HttpError(status, message, { code, params: {} });
  let cfg = null, problem = '';
  try { cfg = relayConfig(app.cfg.env); } catch (e) { problem = e.message; console.error(`[relay] remote access is off: ${e.message}`); }

  let host = null, closed = false;
  let code = null; // the pairing under way: { id, secret, expires }. In memory only.
  let lastPaired = null;

  // ---- who this computer is, and who may come in ----
  let opened = null;
  function identity() {
    if (opened) return opened;
    let stored = app.store.get('identity');
    if (!stored || !stored.noise || !stored.sign) {
      stored = newIdentity();
      app.store.set('identity', stored);
      app.store.set('devices', []);
    }
    return (opened = openIdentity(stored));
  }
  const list = () => app.store.get('devices') || [];
  const save = (fn) => app.store.update('devices', (devices) => fn(devices || []));
  const changed = () => { if (!closed) app.events.emit('relay', {}); };

  function remove(ids) {
    if (!ids.length) return;
    save((devices) => devices.filter((d) => !ids.includes(d.id)));
    if (host) for (const id of ids) host.revoke(id);
    changed();
  }
  // Not used for too long, or paired under another password (a new password signs everybody out).
  const stale = (d) => d.seen + cfg.idleMs < now() || d.epoch !== app.auth.epoch();
  const sweep = () => remove(list().filter(stale).map((d) => d.id));

  const devices = {
    find(key) {
      const device = list().find((d) => d.key === key);
      if (!device) return null;
      if (!stale(device)) return device;
      remove([device.id]);
      return null;
    },
    seen(device) { save((all) => all.map((d) => (d.id === device.id ? Object.assign({}, d, { seen: now() }) : d))); }
  };

  const liveCode = () => (code && code.expires > now() ? code : (code = null));
  const pairing = {
    secret: () => (liveCode() ? code.secret : null),
    complete(key, name) {
      if (!liveCode()) return null;
      lastPaired = { code: code.id };
      code = null; // once
      const old = list().find((d) => d.key === key);
      const device = { id: old ? old.id : b64(crypto.randomBytes(9)), key, name: cleanName(name), created: now(), seen: now(), epoch: app.auth.epoch() };
      const extra = list().filter((d) => d.key !== key).sort((a, b) => b.seen - a.seen).slice(MAX_DEVICES - 1).map((d) => d.id);
      remove(extra);
      save((all) => [...all.filter((d) => d.key !== key), device]);
      lastPaired.device = device.id;
      app.notify({ level: 'attention', title: 'Phone paired', body: `"${device.name}" can now reach this ghostdev through the relay. If that was not you, unpair it in the settings.`, code: 'relay.paired', params: { device: device.name } });
      changed();
      return device;
    }
  };

  // ---- what a phone's requests carry ----
  const basic = app.cfg.env.GHOSTDEV_BASIC_AUTH ? { authorization: `Basic ${Buffer.from(app.cfg.env.GHOSTDEV_BASIC_AUTH).toString('base64')}` } : {};
  function target() {
    const front = app.front();
    if (!front) return null;
    return { origin: cfg.target || (front.gateway ? front.origin : DEFAULT_TARGET), wsPort: front.wsPort() };
  }
  // With the built-in sign-in on, the phone's key stands for the password: this server opens a
  // session for it, keeps the cookie to itself and ends it with the phone's session.
  function credentials(session) {
    const front = app.front();
    const cookies = [];
    if (front && front.cookie && !cfg.target) cookies.push(front.cookie);
    if (app.auth.enabled && !session.closed) {
      if (!session.auth || !app.auth.isAlive(session.auth.key)) {
        if (!session.auth) session.onclose.add(() => { if (session.auth) app.auth.end(session.auth.key); });
        session.auth = app.auth.openFor();
      }
      if (session.auth) cookies.push(session.auth.cookie);
    }
    return Object.assign({}, basic, cookies.length ? { cookie: cookies.join('; ') } : {});
  }

  // ---- routes ----
  const fromPhone = (req) => req.headers[MARK] !== undefined;
  function manage(req) {
    if (!cfg) throw fail(409, 'remote access is off: set GHOSTDEV_RELAY_URL', 'relay.off');
    // Somebody holding a phone does not get to let another one in, or lock the others out.
    if (fromPhone(req)) throw fail(403, 'phones are paired and unpaired on the computer', 'relay.fromPhone');
  }

  app.route('GET', '/relay', (req) => {
    if (!cfg) return { enabled: false, problem };
    sweep();
    const status = host ? host.status() : { state: 'connecting', problem: '', connected: [] };
    return {
      enabled: true, relay: cfg.url, page: cfg.page, state: status.state, problem: status.problem, remote: fromPhone(req),
      self: fromPhone(req) ? String(req.headers[MARK]) : null,
      pairing: liveCode() ? { id: code.id, expires: code.expires } : null, paired: lastPaired,
      devices: list().map((d) => ({ id: d.id, name: d.name, created: d.created, seen: d.seen, connected: status.connected.includes(d.id) }))
    };
  });

  // The link holds everything the phone needs, after "#": browsers do not send that part.
  app.route('POST', '/relay/pair', (req) => {
    req.resume();
    manage(req);
    if (!host || host.status().state !== 'online') throw fail(409, 'the relay is not connected', 'relay.offline');
    code = { id: b64(crypto.randomBytes(6)), secret: crypto.randomBytes(32), expires: now() + (options.codeMs || CODE_MS) };
    const me = identity();
    const bytes = Buffer.concat([Buffer.from([1]), Buffer.from(me.id, 'base64url'), me.noise.pub, code.secret]);
    return { id: code.id, expires: code.expires, link: `${cfg.page}/#pair=${b64(bytes)}${cfg.page === cfg.url ? '' : `&relay=${encodeURIComponent(cfg.url)}`}` };
  });
  app.route('POST', '/relay/pair/cancel', (req) => { req.resume(); manage(req); code = null; return { ok: true }; });

  app.route('POST', '/relay/revoke', async (req) => {
    manage(req);
    const { id } = await app.readJson(req);
    if (!list().some((d) => d.id === id)) throw fail(404, 'no such device', 'relay.notFound');
    remove([id]);
    return { ok: true };
  });
  // New keys: every phone has to be paired again, and the relay sees a computer it does not know.
  app.route('POST', '/relay/rotate', (req) => {
    req.resume();
    manage(req);
    code = null;
    app.store.set('identity', newIdentity());
    app.store.set('devices', []);
    opened = null;
    if (host) host.restart();
    changed();
    return { ok: true };
  });

  if (!cfg) return undefined;
  // "Sign out everywhere" and a new password: a lost phone must not come back by itself.
  const offEnd = app.auth.onEnd((keys) => { if (keys === null) remove(list().map((d) => d.id)); });
  app.events.on('shutdown', () => { closed = true; code = null; offEnd(); if (host) host.stop(); });
  return import('./relay/mux.mjs').then((mux) => {
    if (closed) return;
    const upstream = createUpstream({ mux, target, credentials, logout: (session) => remove([session.device.id]) });
    host = createRelayHost(Object.assign({
      url: cfg.url, token: cfg.token, identity, mux, devices, pairing, onStream: upstream, label: app.cfg.label,
      log: (line) => console.error(`[relay] ${line}`), onChange: changed
    }, options.host));
  });
};
exports.relayConfig = relayConfig;
