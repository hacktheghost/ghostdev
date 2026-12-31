'use strict';
/*
 * Terminals of the people this server is shared with (docs/sharing.md). ttyd gives a shell to
 * whoever reaches it, so they never do: nginx refuses them /tty (GET /auth/check), and their
 * terminals pass through here.
 *
 *   POST /shared/ticket { s }   access.js has checked that the session is shared; -> { url, ticket, echo, readOnly }
 *   websocket /shared/tty?t=    one use, 30 seconds, and only with the cookie that asked for it
 *
 * Whether somebody may type is read from who they are when the socket opens, and nothing the
 * page sends changes it. For a Viewer only the size of the page goes on, written again here:
 * no byte they send reaches the terminal. It is attached read-only (tmux attach -r) as well.
 * It ends with their session: signed out, removed, or with another role.
 */
const crypto = require('crypto');
const { STATUS_CODES } = require('http');
const { HttpError, readJson } = require('./http');
const { SESSION_RE } = require('./launches');
const { accept } = require('../modules/relay/ws');
const { join, isEcho } = require('../modules/machines/shared');
const { attachTtyd, withToken, MAX_MESSAGE } = require('../modules/shared/attach-tty');

const TICKET_MS = 30 * 1000;
const MAX_TICKETS = 200;
const RESIZE = 0x31; // "1" and { columns, rows }, as ttyd takes it

const refuse = (status, message, code) => new HttpError(status, message, { code, params: {} });

const side = (value, fallback) => (Number.isInteger(value) && value >= 1 && value <= 1000 ? value : fallback);
function sizeOf(bytes) {
  let said;
  try { said = JSON.parse(bytes.toString('utf8')); } catch (e) { return null; }
  if (!said || typeof said !== 'object') return null;
  return { columns: side(said.columns, 80), rows: side(said.rows, 24) };
}

// What of a Viewer's messages goes on to the terminal: () -> (data) -> Buffer or null.
function viewerFilter() {
  let first = true;
  return (data) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    if (first) {
      first = false;
      return Buffer.from(JSON.stringify(sizeOf(bytes) || { columns: 80, rows: 24 }));
    }
    const size = bytes.length <= 200 && bytes[0] === RESIZE ? sizeOf(bytes.subarray(1)) : null;
    return size && Buffer.concat([Buffer.from([RESIZE]), Buffer.from(JSON.stringify(size))]);
  };
}

// A Viewer's end of a terminal as join() uses it, with everything but sizes left out.
function onlyWatching(conn) {
  const pass = viewerFilter();
  const on = conn.on.bind(conn);
  return new Proxy(conn, {
    get(target, key) {
      if (key === 'on') return (type, fn) => on(type, type === 'message' ? (data) => { if (isEcho(data)) { conn.send(data); return; } const kept = pass(data); if (kept) fn(kept); } : fn);
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

// parts: { cfg, auth, access, sessions, terminal, upgrades, now }
function registerSharedTty(route, { cfg, auth, access, sessions, terminal, upgrades, now = Date.now }) {
  const tickets = new Map(); // ticket -> { key, session, until }
  const open = new Set();    // { key, conn }

  route('POST', '/shared/ticket', async (req) => {
    const { s } = await readJson(req);
    if (!auth.enabled) throw refuse(404, 'not found', 'request.notFound');
    // The session host (Windows, the desktop application) takes no such clients.
    if (typeof terminal.ticket === 'function') throw refuse(501, 'terminals of this server cannot be shared', 'shared.noTerminal');
    const key = auth.sessionOf(req), person = auth.personOf(key);
    if (!person) throw refuse(403, 'sign in first', 'auth.required');
    if (typeof s !== 'string' || !SESSION_RE.test(s)) throw refuse(400, 'only sessions of a workspace are shared', 'session.badName');
    for (const [name, t] of tickets) if (t.until <= now()) tickets.delete(name);
    if (tickets.size >= MAX_TICKETS) throw refuse(503, 'too many terminals are opening', 'shared.busy');
    const ticket = crypto.randomBytes(24).toString('base64url');
    tickets.set(ticket, { key, session: s, until: now() + TICKET_MS });
    return { url: '../api/shared/tty', ticket, echo: true, readOnly: person.role === 'viewer' };
  });

  // Who may have this terminal now; null for nobody.
  function holder(ticket) {
    const person = auth.personOf(ticket.key);
    if (!person) return null;
    return person.role === 'owner' || access.viewOf(person).session(ticket.session) ? person : null;
  }

  if (!auth.enabled) return { stop() {} };
  const offUpgrade = upgrades.on('/shared/tty', async (req, socket, head, query) => {
    const name = query.get('t') || '';
    const ticket = tickets.get(name);
    tickets.delete(name);
    if (!ticket || ticket.until <= now() || auth.sessionKey(req) !== ticket.key || !holder(ticket)) throw refuse(403, 'the ticket is not good any more', 'shared.badTicket');
    const conn = accept(req, socket, head, { maxMessage: MAX_MESSAGE });
    if (!conn) return;
    const entry = { key: ticket.key, conn };
    open.add(entry);
    conn.on('close', () => open.delete(entry));
    conn.pause();
    const stop = (code, reason) => { conn.resume(); conn.close(code, reason); };
    let shell = null;
    try {
      // Only to a session that exists: ttyd is never asked to start one.
      if (!(await sessions.list()).some((s) => s.name === ticket.session)) { stop(4004, 'not running'); return; }
      const person = holder(ticket);
      if (!person) { stop(1008, 'not allowed'); return; }
      // Anything but a role that may type only watches.
      const typing = person.role === 'owner' || person.role === 'editor';
      shell = await attachTtyd(cfg.env, ticket.session, { view: !typing });
      // The role may have changed while the terminal was opening.
      const still = holder(ticket);
      if (conn.closed || socket.destroyed || !still || still.role !== person.role) { shell.destroy(); conn.destroy(); return; }
      join(typing ? conn : onlyWatching(conn), shell, { first: (data) => withToken(cfg.env, data) });
      conn.resume();
    } catch (e) {
      if (shell) shell.destroy();
      stop(1013, 'no terminal');
    }
  });

  // A proxy that passes the handshake's own headers on when it asks: not a websocket for that.
  const offCheck = upgrades.on('/auth/check', (req, socket) => {
    const status = auth.terminalStatus(req);
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nCache-Control: no-store\r\n${status === 204 ? '' : 'Content-Length: 0\r\n'}Connection: close\r\n\r\n`);
  });

  const offEnd = auth.onEnd((keys) => {
    for (const entry of [...open]) if (keys === null || keys.includes(entry.key)) entry.conn.destroy();
  });
  return { stop() { offUpgrade(); offCheck(); offEnd(); for (const entry of [...open]) entry.conn.destroy(); } };
}

module.exports = { registerSharedTty, viewerFilter };
