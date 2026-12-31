'use strict';
/*
 * Several machines in one interface. This server reaches others for its user (link.js) and lets
 * others in (peer.js); each direction is paired by hand with a one-time code, and neither
 * answers before that. Guide: docs/machines.md. Design: docs/adr/0003-machines.md.
 *
 *   GET  /machines                      both lists
 *   POST /machines/add | update | remove | retry
 *   POST /machines/ssh/add | accept | cancel, GET /machines/ssh/job   by its SSH address (ssh-jobs.js)
 *   POST /machines/allow | allow/cancel | revoke
 *   any  /machines/call?machine=&call=  one request of that machine's API
 *   POST /machines/ticket               opens /machines/tty, the websocket of a terminal
 */
const crypto = require('crypto');
const net = require('net');
const { newId } = require('../lib/util');
const { MARK: PHONE } = require('./relay/upstream');
const { accept } = require('./relay/ws');
const S = require('./machines/shared');
const { createVault } = require('./machines/vault');
const { createPeer, plainCode } = require('./machines/peer');
const { createSsh } = require('./machines/ssh');
const { createSshJobs } = require('./machines/ssh-jobs');
const { createTunnel, createSshLink } = require('./machines/ssh-tunnel');
const { createLink, ask, explain, reasonOf } = require('./machines/link');

const MAX_MACHINES = 20, MAX_NAME = 40;
const TICKET_MS = 30 * 1000;
const IDLE_CHECK_MS = 30 * 1000, IDLE_MS = 2 * 60 * 1000;
let VERSION = '';
try { VERSION = require('../package.json').version || ''; } catch (e) { /* installed without it */ }

const plainHost = (url) => url.hostname.replace(/^\[|\]$/g, '');
const isLoopback = (host) => host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));
// Addresses only a local network has: "http" is the likely meaning when none was typed.
const isLocalName = (host) => isLoopback(host) || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host) || /^f[cd]/i.test(host) && net.isIPv6(host) || !host.includes('.') && !net.isIPv6(host) || /\.(local|lan|home|internal)$/i.test(host);

// What a person pastes: an address, or the line the other machine shows (address#code).
function parseAddress(text) {
  let given = typeof text === 'string' ? text.trim() : '';
  if (!given || given.length > 500) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(given)) {
    let host = '';
    try { host = plainHost(new URL(`http://${given}`)); } catch (e) { return null; }
    given = `${isLocalName(host) ? 'http' : 'https'}://${given}`;
  }
  let url;
  try { url = new URL(given); } catch (e) { return null; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || !url.hostname) return null;
  const path = url.pathname.replace(/\/(index\.html)?$/, '').replace(/\/+$/, '');
  return { address: url.origin + path, code: decodeURIComponentSafe(url.hash.slice(1)), plain: url.protocol === 'http:' && !isLoopback(plainHost(url)) };
}
function decodeURIComponentSafe(text) { try { return decodeURIComponent(text); } catch (e) { return ''; } }

// options (tests): now, codeMs, timing (link.js, ssh-tunnel.js), version.
exports.register = (app, options = {}) => {
  const now = options.now || (() => Date.now());
  const version = options.version || VERSION;
  const fail = (status, message, code, params = {}) => new app.HttpError(status, message, { code, params });
  const vault = createVault(app.cfg.stateDir);
  const links = new Map();   // machine id -> link
  const tickets = new Map(); // ticket -> { machine, session, until }
  const terminals = new Set(); // { machine, session, conn }
  const ssh = createSsh(app.cfg.env);
  let closed = false, offUpgrade = null, idleTimer = null, lastLook = Date.now();

  const changed = () => { if (!closed) app.events.emit('machines', {}); };
  const peer = createPeer({ app, vault, version, fail, changed, now, codeMs: options.codeMs });
  const find = (id) => {
    const machine = typeof id === 'string' && vault.machines().find((m) => m.id === id);
    if (!machine) throw fail(404, 'no such machine', 'machine.unknown');
    return machine;
  };

  const remember = (patch) => { try { vault.set(patch); } catch (e) { console.error(`[machines] cannot save: ${e.message}`); } };

  const tunnelTo = (target, token, port) => createTunnel({ ssh, target, port, timing: options.timing, identity: { uid: vault.uid(), name: app.cfg.label, token } });
  function link(id, tunnel = null) {
    const record = vault.machines().find((m) => m.id === id);
    if (record.ssh && !tunnel) tunnel = tunnelTo(record.ssh, record.token, record.ssh.remote);
    const made = (tunnel ? createSshLink : createLink)({
      tunnel,
      machine: () => vault.machines().find((m) => m.id === id) || { id, name: '', address: 'http://127.0.0.1', token: '', uid: '' },
      fail, timing: options.timing,
      onState: () => {
        const { state, version: seen, uid } = links.get(id) ? links.get(id).status() : {};
        // Remembered for a machine that is off when this server starts.
        if (state === 'online') remember({ machines: vault.machines().map((m) => (m.id === id ? Object.assign({}, m, { version: seen, seen: now() }, m.ssh ? { uid, ssh: Object.assign({}, m.ssh, { remote: tunnel.port() }) } : {}) : m)) });
        changed();
      },
      onEvent: (type, data) => { if (!closed) app.events.emit('machine-event', { machine: id, type, data }); }
    });
    links.set(id, made);
    made.start();
  }
  function unlink(id) {
    const old = links.get(id);
    links.delete(id);
    if (old) old.stop();
    for (const [key, ticket] of tickets) if (ticket.machine === id) tickets.delete(key);
    for (const t of terminals) if (t.machine === id) t.conn.destroy();
  }
  function sync() {
    const wanted = !closed && vault.machines().length > 0;
    if (wanted && !offUpgrade) {
      offUpgrade = app.server.onUpgrade('/machines/tty', terminal);
      idleTimer = setInterval(idle, IDLE_CHECK_MS);
      idleTimer.unref();
    } else if (!wanted && offUpgrade) { offUpgrade(); offUpgrade = null; clearInterval(idleTimer); }
  }
  // With no page open nobody sees the events; the machines are left alone until one is.
  function idle() {
    if (app.server.clients() > 0) { lastLook = Date.now(); for (const l of links.values()) l.wake(); } else if (Date.now() - lastLook > IDLE_MS) for (const l of links.values()) l.sleep();
  }

  // Whoever holds a paired phone does not get to connect machines (as in relay.js).
  function manage(req) {
    if (req.headers[PHONE] !== undefined) throw fail(403, 'machines are added and removed on the computer', 'machine.fromPhone');
  }
  const view = (m) => {
    const s = links.get(m.id) ? links.get(m.id).status() : { state: 'offline', reason: '' };
    return { id: m.id, name: m.name, address: m.address, via: m.ssh ? 'ssh' : 'code', created: m.created, state: s.state, reason: s.reason, detail: s.detail || '', since: s.since, version: s.version || m.version || '', seen: m.seen || 0 };
  };

  app.route('GET', '/machines', (req) => {
    lastLook = Date.now();
    for (const l of links.values()) l.wake();
    return { name: app.cfg.label, version, machines: vault.machines().map(view), allowed: peer.grants(), pairing: peer.pairing(), paired: peer.paired(),
      remote: req.headers[PHONE] !== undefined, reachable: !app.cfg.enterKey };
  });

  app.route('POST', '/machines/add', async (req) => {
    manage(req);
    const body = await app.readJson(req);
    const parsed = parseAddress(body.address);
    if (!parsed) throw fail(400, 'that is not the address of a ghostdev', 'machine.badAddress');
    const code = plainCode(body.code || parsed.code);
    if (!code) throw fail(400, 'the code of the other machine is needed', 'machine.needCode');
    if (parsed.plain && body.insecure !== true) throw fail(409, 'the connection would not be encrypted', 'machine.insecure', { address: parsed.address });
    let answer;
    try { answer = await ask(parsed.address, '/peer/pair', { method: 'POST', body: { code, uid: vault.uid(), name: app.cfg.label } }); } catch (e) {
      throw fail(502, `${parsed.address} does not answer`, 'machine.unreachable', { address: parsed.address, reason: reasonOf(e) });
    }
    const said = answer.json || {};
    if (answer.status !== 200 || !answer.marked) {
      if (answer.marked && said.code === 'peer.badCode') throw fail(409, 'the code is wrong', 'machine.badCode');
      if (answer.marked && said.code === 'peer.self') throw fail(409, 'that is this machine', 'machine.self');
      if (answer.marked && said.code === 'peer.tooMany') throw fail(409, 'the other machine lets in too many already', 'machine.full');
      const [state, reason] = explain(answer);
      if (reason === 'closed') throw fail(409, 'no code is waiting there, or its version has no machines', 'machine.noCode');
      if (state === 'blocked') throw fail(409, 'a sign-in page answers there instead of ghostdev', 'machine.blocked', { address: parsed.address });
      throw fail(502, `${parsed.address} does not answer`, 'machine.unreachable', { address: parsed.address, reason });
    }
    if (typeof said.token !== 'string' || !/^[\w-]{32,128}$/.test(said.token) || typeof said.uid !== 'string' || !/^[\w-]{16,64}$/.test(said.uid)) throw fail(502, 'that is not the answer of a ghostdev', 'machine.badAnswer', { name: parsed.address });
    return keep(said, { name: body.name, address: parsed.address, token: said.token, usual: new URL(parsed.address).hostname });
  });

  // said: how the machine presented itself. Added again it is the same machine, with what the
  // browser remembers of it.
  function keep(said, { name, address, token, usual, target = null, tunnel = null }) {
    const old = vault.machines().find((m) => m.uid === said.uid);
    if (!old && vault.machines().length >= MAX_MACHINES) throw fail(409, `at most ${MAX_MACHINES} machines`, 'machine.tooMany', { max: MAX_MACHINES });
    const machine = { id: old ? old.id : `m${newId()}`, uid: said.uid, name: S.cleanName(name, old ? old.name : S.cleanName(said.name, usual)), address, token,
      created: old ? old.created : now(), seen: now(), version: String(said.version || '').slice(0, 40) };
    if (target) machine.ssh = Object.assign({}, target, { remote: tunnel.port() });
    if (old) unlink(old.id);
    vault.set({ machines: old ? vault.machines().map((m) => (m.id === old.id ? machine : m)) : [...vault.machines(), machine] });
    link(machine.id, tunnel);
    sync();
    changed();
    return view(machine);
  }
  const jobs = createSshJobs({ app, ssh, tunnelTo, keep, manage, fail, full: () => vault.machines().length >= MAX_MACHINES, max: MAX_MACHINES, known: (uid) => vault.machines().some((m) => m.uid === uid) });

  app.route('POST', '/machines/update', async (req) => {
    manage(req);
    const { id, name } = await app.readJson(req);
    find(id);
    const clean = S.cleanName(name, '');
    if (!clean) throw fail(400, `a name of at most ${MAX_NAME} characters is needed`, 'machine.badName', { max: MAX_NAME });
    vault.set({ machines: vault.machines().map((m) => (m.id === id ? Object.assign({}, m, { name: clean }) : m)) });
    changed();
    return view(find(id));
  });

  // `told`: whether the other side heard that this one gives its access back.
  app.route('POST', '/machines/remove', async (req) => {
    manage(req);
    const machine = find((await app.readJson(req)).id);
    const leave = (address, host) => ask(address, '/peer/leave', { method: 'POST', token: machine.token, host, body: {}, timeout: 4000 }).then((a) => a.status === 200 || a.status === 401 || explain(a)[1] === 'closed', () => false);
    // Through its tunnel, which goes with it.
    const place = machine.ssh && links.get(machine.id).place();
    const heard = place ? await leave(place.address, place.host) : false;
    unlink(machine.id);
    vault.set({ machines: vault.machines().filter((m) => m.id !== machine.id) });
    sync();
    changed();
    return { ok: true, told: machine.ssh ? heard : await leave(machine.address) };
  });

  app.route('POST', '/machines/retry', async (req) => {
    const { id } = await app.readJson(req);
    find(id);
    links.get(id).retry();
    return { ok: true };
  });

  // ---- letting others in ----
  app.route('POST', '/machines/allow', (req) => {
    req.resume();
    manage(req);
    // The desktop app answers its own window only: a code would lead nowhere.
    if (app.cfg.enterKey) throw fail(409, 'the desktop app only answers its own window', 'machine.desktop');
    const made = peer.allow();
    changed();
    return made;
  });
  app.route('POST', '/machines/allow/cancel', (req) => { req.resume(); manage(req); peer.cancel(); changed(); return { ok: true }; });
  app.route('POST', '/machines/revoke', async (req) => { manage(req); peer.revoke((await app.readJson(req)).id); return { ok: true }; });

  // ---- using them ----
  const none = () => { if (!vault.machines().length) throw fail(404, 'not found', 'request.notFound'); };
  function call(req, res, query) {
    none();
    const machine = find(query.get('machine'));
    const path = query.get('call');
    if (!S.sharedPath(path) || path === '/events') throw fail(501, `not available on another machine`, 'machine.unsupported', { name: machine.name, version: '' });
    query.delete('machine');
    query.delete('call');
    return links.get(machine.id).call(req, res, path, query);
  }
  for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) app.route(method, '/machines/call', call);

  // A websocket carries no X-Ghostdev header, so the page asks here first, where the header and
  // the sign-in are checked, and shows what it got: one use, 30 seconds.
  app.route('POST', '/machines/ticket', async (req) => {
    none();
    if (req.headers[PHONE] !== undefined) throw fail(501, 'terminals of other machines do not open through the relay yet', 'machine.throughRelay');
    const machine = find((await app.readJson(req)).machine);
    for (const [key, t] of tickets) if (t.until <= now()) tickets.delete(key);
    if (tickets.size >= 200) throw fail(503, 'too many terminals are opening', 'machine.busy', { name: machine.name });
    const ticket = crypto.randomBytes(24).toString('base64url');
    tickets.set(ticket, { machine: machine.id, session: app.auth.sessionOf(req), until: now() + TICKET_MS });
    return { url: '../api/machines/tty', ticket, echo: true };
  });

  async function terminal(req, socket, head, query) {
    const ticket = tickets.get(query.get('t') || '');
    tickets.delete(query.get('t') || '');
    if (!ticket || ticket.until <= now() || (app.auth.enabled && ticket.session && !app.auth.isAlive(ticket.session))) throw fail(403, 'the ticket is not good any more', 'machine.badTicket');
    const session = String(query.get('arg') || '').replace(`@${ticket.machine}`, '');
    const conn = accept(req, socket, head, { maxMessage: 4 * 1024 * 1024 });
    if (!conn) return;
    conn.pause();
    const entry = { machine: ticket.machine, session: ticket.session, conn };
    terminals.add(entry);
    conn.on('close', () => terminals.delete(entry));
    try { await links.get(ticket.machine).terminal(conn, session); } catch (e) { conn.resume(); conn.close(1013, 'not connected'); }
  }
  const offEnd = app.auth.onEnd((keys) => { for (const t of terminals) if (t.session && (keys === null || keys.includes(t.session))) t.conn.destroy(); });

  for (const m of vault.machines()) link(m.id);
  sync();
  app.events.on('shutdown', () => {
    closed = true;
    offEnd();
    jobs.stop();
    sync();
    peer.stop();
    for (const id of [...links.keys()]) unlink(id);
    for (const t of terminals) t.conn.destroy();
  });
};
exports.parseAddress = parseAddress;
