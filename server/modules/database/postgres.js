'use strict';
/*
 * A small PostgreSQL client: protocol 3.0 over TCP, TLS or a Unix socket, with the sign-in
 * methods trust, password, md5 and SCRAM-SHA-256.
 *
 * Why not psql: what a user types may hold several statements, and psql sends them as they are, so
 * "COMMIT; DELETE ..." leaves the read-only transaction it was put in. The extended protocol
 * takes one statement per message; the server itself refuses a second one. It also ends a result
 * after a number of rows, tells NULL from text, and needs no program on the machine.
 */
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { promisify } = require('util');
const { DbError, timedOut, cancelled, ONE, textCell } = require('./common');

const pbkdf2 = promisify(crypto.pbkdf2);
const CONNECT_MS = 8000;
const MAX_ITERATIONS = 2000000; // a server that asks for more only wants to keep this machine busy
const CONTROL_MAX = 1 << 20;    // any message that is not a row

const BOOL = 16;
const NUMERIC = new Set([20, 21, 23, 26, 700, 701, 790, 1700]);
const TYPES = { 16: 'boolean', 17: 'bytea', 18: 'char', 19: 'name', 20: 'bigint', 21: 'smallint', 23: 'integer', 25: 'text', 26: 'oid', 114: 'json', 700: 'real', 701: 'double precision', 790: 'money',
  1042: 'char', 1043: 'varchar', 1082: 'date', 1083: 'time', 1114: 'timestamp', 1184: 'timestamptz', 1186: 'interval', 1266: 'timetz', 1700: 'numeric', 2950: 'uuid', 3802: 'jsonb', 869: 'inet' };

const int32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const int16 = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const cstr = (s) => Buffer.from(`${s}\0`, 'utf8');
function message(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
}

const isLoopback = (host) => host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);

// ---- what comes in -----------------------------------------------------------------------------

function errorOf(body) {
  const fields = {};
  for (let i = 0; i < body.length && body[i];) {
    const end = body.indexOf(0, i + 1);
    fields[String.fromCharCode(body[i])] = body.toString('utf8', i + 1, end < 0 ? body.length : end);
    i = end < 0 ? body.length : end + 1;
  }
  const code = fields.C || '';
  if (fields.R === 'exec_parse_message' && code === '42601') return new DbError('oneStatement', ONE);
  const text = [fields.M || 'the server reported an error', fields.D, fields.H && `Hint: ${fields.H}`].filter(Boolean).join('\n');
  const kind = /^28/.test(code) ? 'auth' : code === '25006' ? 'readOnly' : code === '57014' ? 'timeout' : /^(3D|08|53)/.test(code) || code === '57P03' ? 'connect' : 'sql';
  return new DbError(kind, `${text}${fields.P ? ` (at character ${fields.P})` : ''}`);
}

function columnsOf(body) {
  const columns = [];
  let i = 2;
  for (let n = body.readInt16BE(0); n > 0; n--) {
    const end = body.indexOf(0, i);
    const oid = body.readUInt32BE(end + 7);
    columns.push({ name: body.toString('utf8', i, end), type: TYPES[oid] || '', num: NUMERIC.has(oid), oid });
    i = end + 19;
  }
  return columns;
}

function rowOf(body, columns, max) {
  const row = [];
  let i = 2;
  for (let n = body.readInt16BE(0); n > 0; n--) {
    const size = body.readInt32BE(i);
    i += 4;
    if (size < 0) { row.push(null); continue; }
    // Not more than is shown is decoded: a character is four bytes at most.
    const text = max && size > max * 4 ? null : body.toString('utf8', i, i + size);
    const { oid } = columns[row.length] || {};
    if (text === null) row.push({ text: textCell(body.toString('utf8', i, i + max * 4), max).text, size });
    else row.push(oid === BOOL ? (text === 't' ? 'true' : 'false') : textCell(text, max));
    i += size;
  }
  return row;
}

// Messages of a socket, one at a time: next() -> { type, body }.
function reader(socket, maxMessage) {
  let chunks = [], have = 0, need = 5, failure = null, waiting = null;
  const ready = [];
  const wake = () => {
    if (!waiting || (!ready.length && !failure)) return;
    const { resolve, reject } = waiting;
    waiting = null;
    if (ready.length) resolve(ready.shift()); else reject(failure);
    if (ready.length < 500) socket.resume();
  };
  const fail = (e) => { if (!failure) failure = e; wake(); };
  function take(chunk) {
    chunks.push(chunk);
    have += chunk.length;
    if (have < need) return;
    let buf = Buffer.concat(chunks, have);
    need = 5;
    while (buf.length >= 5) {
      const size = buf.readInt32BE(1);
      const type = String.fromCharCode(buf[0]);
      if (size < 4) return broken(new DbError('connect', 'the server does not speak the PostgreSQL protocol'));
      if (size > (type === 'D' ? maxMessage : CONTROL_MAX)) return broken(new DbError('tooLarge', 'a row is too large to show'));
      if (buf.length < size + 1) { need = size + 1; break; }
      ready.push({ type, body: buf.subarray(5, size + 1) });
      buf = buf.subarray(size + 1);
    }
    chunks = [buf];
    have = buf.length;
    if (ready.length > 2000) socket.pause();
    wake();
    return undefined;
  }
  function broken(e) { fail(e); socket.destroy(); }
  socket.on('data', take);
  socket.on('error', (e) => fail(new DbError('connect', e.message)));
  socket.on('close', () => fail(new DbError('connect', 'the server closed the connection')));
  return {
    fail,
    next: () => new Promise((resolve, reject) => { waiting = { resolve, reject }; wake(); })
  };
}

// ---- connecting -----------------------------------------------------------------------------------

const addressOf = ({ host, port }) => (host.startsWith('/') ? { path: `${host.replace(/\/+$/, '')}/.s.PGSQL.${port}` } : { host, port });

function open(target, stop) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(addressOf(target));
    const done = (fn, value) => { clearTimeout(timer); socket.removeListener('error', failed); stop.off(end); fn(value); };
    const failed = (e) => { socket.destroy(); done(reject, new DbError('connect', e.message || e.code || 'no connection')); };
    const timer = setTimeout(() => failed(new Error('no answer')), CONNECT_MS);
    const end = (e) => { socket.destroy(); done(reject, e); };
    socket.once('error', failed);
    socket.once('connect', () => { socket.setNoDelay(true); done(resolve, socket); });
    stop.on(end);
  });
}

// "prefer" as in psql: encrypted when the server can. "verify": with a certificate that names it.
async function secure(socket, target, stop) {
  if (target.tls === 'disable' || target.host.startsWith('/')) return socket;
  const said = await new Promise((resolve, reject) => {
    const off = () => { clearTimeout(timer); socket.removeListener('data', data); socket.removeListener('error', bad); socket.removeListener('close', bad); stop.off(end); };
    const data = (c) => { off(); resolve(c); };
    const bad = () => { off(); reject(new DbError('connect', 'the server closed the connection')); };
    const end = (e) => { off(); reject(e); };
    const timer = setTimeout(() => { off(); reject(new DbError('connect', 'no answer')); }, CONNECT_MS);
    socket.once('data', data);
    socket.once('error', bad);
    socket.once('close', bad);
    stop.on(end);
    socket.write(Buffer.concat([int32(8), int32(80877103)]));
  });
  // More than the one letter would be text somebody put in before the encryption starts.
  if (said.length !== 1) throw new DbError('tls', 'the server does not speak the PostgreSQL protocol');
  if (said[0] !== 0x53) {
    if (target.tls === 'prefer') return socket;
    throw new DbError('tls', 'the server does not offer an encrypted connection');
  }
  return new Promise((resolve, reject) => {
    const verify = target.tls === 'verify';
    const wrapped = tls.connect(Object.assign({ socket, rejectUnauthorized: verify, host: target.host }, net.isIP(target.host) ? {} : { servername: target.host }));
    const off = () => { clearTimeout(timer); wrapped.removeListener('error', bad); stop.off(end); };
    const bad = (e) => { off(); wrapped.destroy(); reject(new DbError('tls', `no encrypted connection: ${e.message}`)); };
    const end = (e) => { off(); wrapped.destroy(); reject(e); };
    const timer = setTimeout(() => bad(new Error('no answer')), CONNECT_MS);
    wrapped.once('error', bad);
    wrapped.once('secureConnect', () => { off(); resolve(wrapped); });
    stop.on(end);
  });
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const md5 = (...parts) => { const h = crypto.createHash('md5'); for (const p of parts) h.update(p); return h.digest('hex'); };

async function scram(password, send, next) {
  const nonce = crypto.randomBytes(18).toString('base64');
  const first = `n=,r=${nonce}`;
  const hello = Buffer.from(`n,,${first}`);
  send(message('p', cstr('SCRAM-SHA-256'), int32(hello.length), hello));
  const challenge = (await next(11)).toString('utf8');
  const m = /^r=([^,]+),s=([^,]+),i=(\d+)(?:,|$)/.exec(challenge);
  if (!m || !m[1].startsWith(nonce) || m[1].length === nonce.length || !(Number(m[3]) > 0 && Number(m[3]) <= MAX_ITERATIONS)) throw new DbError('auth', 'the server sent a sign-in challenge that is not valid');
  const salted = await pbkdf2(Buffer.from(password.normalize('NFKC'), 'utf8'), Buffer.from(m[2], 'base64'), Number(m[3]), 32, 'sha256');
  const clientKey = hmac(salted, 'Client Key');
  const bare = `c=biws,r=${m[1]}`;
  const signed = `${first},${challenge},${bare}`;
  const signature = hmac(sha256(clientKey), signed);
  const proof = Buffer.from(clientKey.map((b, i) => b ^ signature[i])).toString('base64');
  send(message('p', Buffer.from(`${bare},p=${proof}`)));
  const last = /^v=([^,]+)/.exec((await next(12)).toString('utf8'));
  const own = hmac(hmac(salted, 'Server Key'), signed);
  const theirs = Buffer.from(last ? last[1] : '', 'base64');
  // Only a server that knows the password can say this.
  if (theirs.length !== own.length || !crypto.timingSafeEqual(theirs, own)) throw new DbError('auth', 'the server could not prove that it knows this account');
}

async function signIn(conn, target) {
  const { send, input } = conn;
  const { user, password = '', database } = target;
  const start = Buffer.concat([int32(196608), ...['user', user, 'database', database, 'application_name', 'ghostdev', 'client_encoding', 'UTF8'].map(cstr), Buffer.from([0])]);
  send(Buffer.concat([int32(start.length + 4), start]));
  let proved = true;
  const auth = async (want) => {
    for (;;) {
      const { type, body } = await input.next();
      if (type === 'E') throw errorOf(body);
      if (type === 'N') continue;
      if (type !== 'R') throw new DbError('connect', 'the server does not speak the PostgreSQL protocol');
      const kind = body.readInt32BE(0);
      if (want !== undefined && kind !== want) throw new DbError('auth', 'the server left the sign-in half way');
      return want === undefined ? { kind, rest: body.subarray(4) } : body.subarray(4);
    }
  };
  for (;;) {
    const { kind, rest } = await auth();
    if (kind === 0) break;
    if (!password) throw new DbError('auth', 'the server asks for a password');
    if (kind === 3) {
      // Whoever answers at that address would read it.
      const safe = target.host.startsWith('/') || isLoopback(target.host) || (conn.encrypted && target.tls === 'verify');
      if (!safe) throw new DbError('auth', 'the server asks for the password as it is; that is only sent to this machine or over a verified encrypted connection (TLS: verify)');
      send(message('p', cstr(password)));
    } else if (kind === 5) send(message('p', cstr(`md5${md5(md5(password, user), rest.subarray(0, 4))}`)));
    else if (kind === 10) {
      if (!rest.toString('latin1').split('\0').includes('SCRAM-SHA-256')) throw new DbError('auth', 'the server asks for a sign-in method that is not supported');
      proved = false;
      await scram(password, send, auth);
      proved = true;
    } else throw new DbError('auth', 'the server asks for a sign-in method that is not supported (Kerberos, SSPI)');
  }
  if (!proved) throw new DbError('auth', 'the server left the sign-in half way');
  for (;;) {
    const { type, body } = await input.next();
    if (type === 'E') throw errorOf(body);
    if (type === 'K') conn.key = Buffer.from(body);
    if (type === 'Z') return;
  }
}

// ---- statements --------------------------------------------------------------------------------------

// ghostdev's own: the simple protocol, no result.
async function command({ send, input }, sql) {
  send(message('Q', cstr(sql)));
  let failed = null;
  for (;;) {
    const { type, body } = await input.next();
    if (type === 'E') failed = errorOf(body);
    if (type === 'Z') { if (failed) throw failed; return; }
  }
}

async function statement({ send, input }, { sql, params = [] }, o) {
  const until = async (...types) => {
    for (;;) {
      const m = await input.next();
      if (m.type === 'E') throw errorOf(m.body);
      if (types.includes(m.type)) return m;
    }
  };
  send(message('P', cstr(''), cstr(sql), int16(0)), message('D', Buffer.from('S'), cstr('')), message('H'));
  const shape = await until('T', 'n');
  const columns = shape.type === 'T' ? columnsOf(shape.body) : [];
  // Read only: what gives no rows (DO, CALL, COPY, SET, COMMIT) has nothing to show, and COPY and
  // DO can act outside the transaction.
  if (!o.write && !columns.length && sql.trim()) throw new DbError('noRows', 'only statements that return rows run on a read-only connection');
  const values = params.map((p) => { const b = Buffer.from(String(p), 'utf8'); return Buffer.concat([int32(b.length), b]); });
  send(message('B', cstr(''), cstr(''), int16(0), int16(values.length), ...values, int16(0)), message('E', cstr(''), int32(o.rows + 1)), message('S'));

  const rows = [];
  let size = 0, truncated = false, tag = '';
  for (;;) {
    const { type, body } = await input.next();
    if (type === 'D') {
      size += body.length;
      if (rows.length >= o.rows || size > o.bytes) {
        truncated = true;
        // Leaving now would undo a statement that writes: its other rows are read and dropped.
        if (!o.write && size > o.bytes) return { columns, rows, truncated, changes: null, cut: true };
      } else rows.push(rowOf(body, columns, o.cell));
    } else if (type === 'E') throw errorOf(body);
    else if (type === 'I') throw new DbError('empty', 'there is no statement');
    else if (type === 'G' || type === 'H' || type === 'W') throw new DbError('sql', 'COPY from or to this window is not possible');
    else if (type === 's') truncated = true;
    else if (type === 'C') tag = body.toString('utf8', 0, body.length - 1);
    else if (type === 'Z') break;
  }
  const m = /^(?:INSERT \d+|UPDATE|DELETE|MERGE|COPY) (\d+)$/.exec(tag);
  return { columns, rows, truncated, changes: m ? Number(m[1]) : null };
}

// Asks the server to stop what that connection does. Best effort, on a connection of its own.
function cancel(target, key) {
  if (!key || key.length !== 8) return;
  const socket = net.connect(addressOf(target));
  const timer = setTimeout(() => socket.destroy(), 3000);
  socket.on('error', () => {});
  socket.on('close', () => clearTimeout(timer));
  socket.on('connect', () => socket.end(Buffer.concat([int32(16), int32(80877102), key])));
}

async function run(target, statements, o) {
  if (o.signal && o.signal.aborted) throw cancelled();
  // What ends everything at once: the time, or the caller.
  let reason = null;
  const listeners = new Set();
  const stop = { on: (fn) => { if (reason) fn(reason); else listeners.add(fn); }, off: (fn) => listeners.delete(fn) };
  const end = (e) => { if (reason) return; reason = e; for (const fn of [...listeners]) fn(e); };
  const giveUp = () => end(cancelled());
  if (o.signal) o.signal.addEventListener('abort', giveUp, { once: true });
  const timer = setTimeout(() => end(timedOut(o.timeoutMs)), o.timeoutMs + 1500);
  let socket = null, busy = false;
  const conn = { key: null };
  try {
    socket = await secure(await open(target, stop), target, stop);
    conn.encrypted = !!socket.encrypted;
    conn.input = reader(socket, o.bytes + CONTROL_MAX);
    conn.send = (...messages) => { socket.write(Buffer.concat(messages)); };
    stop.on((e) => { if (busy) cancel(target, conn.key); conn.input.fail(e); socket.destroy(); });
    await signIn(conn, target);
    busy = true;
    await command(conn, `SET statement_timeout = ${Math.round(o.timeoutMs)}`);
    if (!o.write) {
      await command(conn, 'BEGIN READ ONLY');
      // From its first query on, the server lets nobody make this transaction read-write.
      await command(conn, 'SELECT 1');
    }
    const results = [];
    for (const s of statements) {
      const { cut, ...result } = await statement(conn, s, o);
      results.push(result);
      if (cut) { cancel(target, conn.key); break; }
    }
    busy = false;
    return results;
  } catch (e) {
    if (reason) throw reason;
    throw e.kind === 'timeout' ? timedOut(o.timeoutMs) : e;
  } finally {
    clearTimeout(timer);
    if (o.signal) o.signal.removeEventListener('abort', giveUp);
    // Without a COMMIT: a read-only transaction has nothing to keep, and the rest was committed.
    if (socket) { if (!socket.destroyed) socket.end(message('X')); setTimeout(() => socket.destroy(), 1000).unref(); }
  }
}

module.exports = { run, isLoopback };
