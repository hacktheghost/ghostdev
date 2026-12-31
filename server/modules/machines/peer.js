'use strict';
/*
 * The side that is used: lets other ghostdev servers in. Nothing below /peer answers (404, as a
 * path that does not exist) until the user makes a code or somebody is paired.
 *
 * A code pairs once, within 10 minutes. The other server gets a token of its own; its SHA-256
 * is kept here. Its requests are made again on this machine, to this server's own address, with
 * this server's own credentials: the token never becomes a browser session anywhere.
 *
 * The server that runs on a machine added by SSH has no codes: who may come in is in the folder
 * GHOSTDEV_SSH_KEYS, where ssh-remote.js puts it for whoever has a shell of this user already.
 */
const crypto = require('crypto');
const fs = require('fs');
const P = require('path');
const http = require('http');
const { accept, connect } = require('../relay/ws');
const { attachPty } = require('../shared/attach-pty');
const { attachTtyd, withToken: tokenFor } = require('../shared/attach-tty');
const S = require('./shared');

const CODE_MS = 10 * 60 * 1000;
const MAX_WRONG = 10, MAX_GRANTS = 20;
const SEEN_MS = 60 * 1000;
const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'; // no i, l, o, u

// 100 bits, in groups a person can type: gd-xxxxx-xxxxx-xxxxx-xxxxx.
function newCode() {
  const letters = Array.from(crypto.randomBytes(20), (b) => ALPHABET[b & 31]).join('');
  return `gd-${letters.match(/.{5}/g).join('-')}`;
}
// As typed: with or without the prefix and the dashes, and with letters that look like digits.
function plainCode(text) {
  const code = String(text || '').slice(0, 200).toLowerCase().replace(/[^0-9a-z]/g, '').replace(/[il]/g, '1').replace(/o/g, '0');
  return code.length === 22 ? code.replace(/^gd/, '') : code;
}

// fail(status, message, code, params); changed(): something the settings show is different.
function createPeer({ app, vault, version, fail, changed, now, codeMs = CODE_MS }) {
  let code = null;          // { id, text, expires, wrong }. In memory only.
  let lastPaired = null;    // { code, name }: for the page that shows the code
  let closed = false, offUpgrade = null;
  const live = new Map();   // grant id -> Set of what ends with it
  const sessions = new Map(); // grant id -> its session of the built-in sign-in

  const liveCode = () => (code && code.expires > now() ? code : (code = null));
  const stale = (g) => g.epoch !== app.auth.epoch();
  const active = () => !closed && (vault.grants().length > 0 || !!liveCode());

  function sync() {
    const wanted = !closed && vault.grants().length > 0;
    if (wanted && !offUpgrade) offUpgrade = app.server.onUpgrade('/peer/tty', terminal);
    else if (!wanted && offUpgrade) { offUpgrade(); offUpgrade = null; }
  }

  // Everything it has open ends here and now.
  function cut(id) {
    const session = sessions.get(id);
    sessions.delete(id);
    if (session) app.auth.end(session.key);
    for (const end of live.get(id) || []) end();
    live.delete(id);
  }
  function drop(ids) {
    if (!ids.length) return;
    vault.set({ grants: vault.grants().filter((g) => !ids.includes(g.id)) });
    ids.forEach(cut);
    sync();
    changed();
  }
  const sweep = () => drop(vault.grants().filter(stale).map((g) => g.id));

  function hold(id, res, end) {
    if (!live.has(id)) live.set(id, new Set());
    live.get(id).add(end);
    res.on('close', () => { const set = live.get(id); if (set) set.delete(end); });
  }

  // ---- let in through SSH ----
  const keysDir = app.cfg.env.GHOSTDEV_SSH_KEYS || '';
  function readKeys() {
    let files = [];
    try { files = fs.readdirSync(keysDir).filter((f) => /^[\w-]{16,64}\.json$/.test(f)); } catch (e) { /* nobody yet */ }
    for (const file of files) {
      let key = {};
      try { key = JSON.parse(fs.readFileSync(P.join(keysDir, file), 'utf8')) || {}; } catch (e) { /* being written */ }
      if (`${key.uid}.json` !== file || !/^[0-9a-f]{64}$/.test(key.hash)) continue;
      const old = vault.grants().find((g) => g.uid === key.uid);
      if (old && old.hash === key.hash) continue;
      const grant = { id: crypto.randomBytes(9).toString('base64url'), uid: key.uid, name: S.cleanName(key.name, 'ghostdev'), hash: key.hash, created: now(), seen: now(), epoch: app.auth.epoch(), ssh: true };
      vault.set({ grants: [...vault.grants().filter((g) => g.uid !== key.uid), grant] });
      if (old) cut(old.id);
    }
    sync();
  }
  const holds = (req) => typeof req.headers[S.TOKEN_HEADER] === 'string' && vault.grants().some((g) => g.hash === S.sha(req.headers[S.TOKEN_HEADER]).toString('hex'));

  const nothing = () => fail(404, 'not found', 'request.notFound');
  function grantOf(req) {
    if (!active()) throw nothing();
    sweep();
    const sent = req.headers[S.TOKEN_HEADER];
    // Found by its hash: how long the search takes says nothing about a token.
    const hash = typeof sent === 'string' && sent.length <= 128 ? S.sha(sent).toString('hex') : '';
    const grant = hash && vault.grants().find((g) => g.hash === hash);
    if (!grant) throw fail(401, 'this machine does not let that one in', 'peer.refused');
    if (grant.seen + SEEN_MS < now()) vault.set({ grants: vault.grants().map((g) => (g.id === grant.id ? Object.assign({}, g, { seen: now() }) : g)) });
    return grant;
  }
  // Errors thrown after this carry the mark too; "not found" while nobody may come in does not.
  function enter(req, res) {
    if (keysDir && !holds(req)) readKeys();
    if (active()) res.setHeader(S.MARK, '1');
    return grantOf(req);
  }

  // What lets a request of ours through our own gateway and sign-in.
  function credentials(grant) {
    const front = app.front();
    const cookies = front.cookie ? [front.cookie] : [];
    if (app.auth.enabled) {
      let session = sessions.get(grant.id);
      if (!session || !app.auth.isAlive(session.key)) {
        session = app.auth.openFor();
        if (session) sessions.set(grant.id, session); else sessions.delete(grant.id);
      }
      if (session) cookies.push(session.cookie);
    }
    return cookies.length ? { cookie: cookies.join('; ') } : {};
  }

  // ---- routes ----
  app.hookRoute('POST', '/peer/pair', async (req, res) => {
    if (!liveCode()) throw nothing();
    res.setHeader(S.MARK, '1');
    const body = await app.readJson(req);
    const current = liveCode(); // it may have been used while the body arrived
    if (!current) throw nothing();
    if (!S.sameText(plainCode(body.code), plainCode(current.text))) {
      current.wrong += 1;
      if (current.wrong >= MAX_WRONG) { code = null; changed(); }
      throw fail(401, 'wrong code', 'peer.badCode');
    }
    if (typeof body.uid !== 'string' || !/^[\w-]{16,64}$/.test(body.uid)) throw fail(400, 'invalid request', 'request.invalid');
    if (body.uid === vault.uid()) throw fail(409, 'a machine cannot be added to itself', 'peer.self');
    const again = vault.grants().find((g) => g.uid === body.uid);
    if (!again && vault.grants().length >= MAX_GRANTS) throw fail(409, `at most ${MAX_GRANTS} machines may use this one`, 'peer.tooMany', { max: MAX_GRANTS });
    const token = crypto.randomBytes(32).toString('base64url');
    const grant = { id: crypto.randomBytes(9).toString('base64url'), uid: body.uid, name: S.cleanName(body.name, 'ghostdev'), hash: S.sha(token).toString('hex'), created: now(), seen: now(), epoch: app.auth.epoch() };
    vault.set({ grants: [...vault.grants().filter((g) => g.uid !== body.uid), grant] });
    if (again) cut(again.id);
    lastPaired = { code: current.id, name: grant.name };
    code = null; // once
    sync();
    app.notify({ level: 'attention', title: 'Another machine can use this one', body: `"${grant.name}" can now open terminals here. If that was not you, remove it in the settings, under Machines.`, code: 'machine.paired', params: { name: grant.name } });
    changed();
    return { token, uid: vault.uid(), name: app.cfg.label, version, protocol: S.PROTOCOL, oldest: S.OLDEST };
  });

  app.hookRoute('GET', '/peer/hello', (req, res) => {
    enter(req, res);
    return { protocol: S.PROTOCOL, oldest: S.OLDEST, uid: vault.uid(), name: app.cfg.label, version };
  });

  // The other side gives its access back.
  app.hookRoute('POST', '/peer/leave', (req, res) => {
    const grant = enter(req, res);
    req.resume();
    if (grant.ssh) fs.rmSync(P.join(keysDir, `${grant.uid}.json`), { force: true });
    setTimeout(() => {
      drop([grant.id]);
      // Nobody is left who could reach it. Its tmux sessions go on, and the next one starts it again.
      if (keysDir) readKeys(); // another one may be on its way
      if (keysDir && !vault.grants().length) process.kill(process.pid, 'SIGTERM');
    }, 50).unref(); // after the answer, which ends with it
    return { ok: true };
  });

  // One request of the API: ?call=/git/status and the query of that route.
  function call(req, res, query) {
    const grant = enter(req, res);
    const path = query.get('call');
    if (!S.sharedPath(path)) throw fail(403, 'not shared with other machines', 'peer.notShared');
    query.delete('call');
    const front = app.front();
    if (!front) throw fail(503, 'the server is starting', 'peer.starting');
    const own = new URL(front.origin);
    const text = query.toString();
    const headers = Object.assign(S.pick(req.headers, S.REQUEST_HEADERS), credentials(grant), { host: own.host, 'accept-encoding': 'identity' });
    // The other server checked that its page meant it; the token says it is that server.
    if (req.method !== 'GET' && req.method !== 'HEAD') headers['x-ghostdev'] = '1';
    return new Promise((resolve) => {
      const up = http.request({ host: own.hostname, port: own.port, method: req.method, path: (front.gateway ? '/api' : '') + path + (text ? `?${text}` : ''), headers, agent: false });
      hold(grant.id, res, () => res.destroy());
      res.on('close', () => { up.destroy(); resolve(); });
      up.on('error', () => {
        if (res.headersSent || res.destroyed) { res.destroy(); return; }
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'the server is not answering', code: 'peer.upstream', params: {} }));
      });
      up.on('response', (answer) => {
        answer.on('error', () => res.destroy());
        answer.on('close', () => { if (!answer.complete) res.destroy(); });
        // "Sign in first" here means no password is set on this machine: not the caller's session.
        res.writeHead(answer.statusCode === 401 ? 503 : answer.statusCode, Object.assign(S.pick(answer.headers, S.RESPONSE_HEADERS), { 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' }));
        if (path !== '/events') { answer.pipe(res); return; }
        // Only what is shared: above all, nothing about the machines this one has itself.
        res.write(': ok\n\n');
        const read = S.eventReader((type, data) => {
          if (!S.EVENTS.has(type)) return;
          if (res.writableLength > 4 * 1024 * 1024) { res.destroy(); return; }
          res.write(`event: ${type}\ndata: ${data}\n\n`);
        });
        const beat = setInterval(() => { if (!res.destroyed) res.write(': ping\n\n'); }, 15000);
        beat.unref();
        res.on('close', () => clearInterval(beat));
        answer.on('data', (chunk) => { try { read(chunk); } catch (e) { res.destroy(); } });
        answer.on('end', () => res.end());
      });
      req.pipe(up);
    });
  }
  for (const method of METHODS) app.hookRoute(method, '/peer/call', call);

  // ---- terminals ----
  // Where a terminal of this machine is attached: the session host's websocket, or ttyd's. Where
  // it was added by SSH there is no ttyd: a pty of our own.
  async function attach(session) {
    const front = app.front();
    if (app.terminal.ticket) {
      const { url, ticket } = await app.terminal.ticket(front.origin);
      return connect(`${url}${url.includes('?') ? '&' : '?'}arg=${encodeURIComponent(session)}&t=${encodeURIComponent(ticket)}`, { headers: { origin: front.origin }, maxMessage: 4 * 1024 * 1024 });
    }
    return keysDir ? attachPty(app.cfg, session) : attachTtyd(app.cfg.env, session);
  }
  const withToken = (data) => (app.terminal.ticket || keysDir ? data : tokenFor(app.cfg.env, data));

  async function terminal(req, socket, head, query) {
    const grant = grantOf(req);
    const session = query.get('s') || '';
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/.test(session)) throw fail(400, 'invalid session name', 'session.badName');
    // Only to a session that exists: ttyd would start one.
    const there = async () => (await app.sessions.list()).some((s) => s.name === session);
    const running = await there() || await new Promise((r) => { setTimeout(r, 1200); }).then(there);
    if (!vault.grants().some((g) => g.id === grant.id)) throw fail(401, 'this machine does not let that one in', 'peer.refused');
    const conn = accept(req, socket, head, { maxMessage: 4 * 1024 * 1024 });
    if (!conn) return;
    hold(grant.id, socket, () => socket.destroy());
    if (!running) { conn.close(4004, 'not running'); return; }
    conn.pause();
    let shell;
    try { shell = await attach(session); } catch (e) { conn.resume(); conn.close(1013, 'no terminal'); return; }
    if (conn.closed || socket.destroyed) { shell.destroy(); return; }
    S.join(conn, shell, { first: withToken });
    conn.resume();
  }

  // "Sign everybody out" and a new password: whoever was let in under the old one is out.
  const offEnd = app.auth.onEnd((keys) => { if (keys === null) drop(vault.grants().map((g) => g.id)); });
  sync();

  return {
    grants: () => { sweep(); return vault.grants().map((g) => ({ id: g.id, name: g.name, created: g.created, seen: g.seen, connected: !!(live.get(g.id) && live.get(g.id).size) })); },
    pairing: () => (liveCode() ? { id: code.id, expires: code.expires } : null),
    paired: () => lastPaired,
    allow() {
      code = { id: crypto.randomBytes(6).toString('base64url'), text: newCode(), expires: now() + codeMs, wrong: 0 };
      return { id: code.id, code: code.text, expires: code.expires };
    },
    cancel() { code = null; },
    revoke(id) {
      if (!vault.grants().some((g) => g.id === id)) throw fail(404, 'no such machine', 'machine.unknown');
      drop([id]);
    },
    stop() {
      closed = true;
      code = null;
      offEnd();
      sync();
      for (const id of new Set([...live.keys(), ...sessions.keys()])) cut(id);
    }
  };
}

module.exports = { createPeer, plainCode, newCode };
