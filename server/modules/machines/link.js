'use strict';
/*
 * The side that uses: one link to one machine. It asks who answers, keeps that machine's event
 * stream open and says in which state it is; requests and terminals go through it. A machine
 * that is not online is answered for at once, so a dead one costs nobody a wait.
 *
 *   state        reason
 *   connecting
 *   online
 *   offline      unreachable, timeout, name, tls, gateway, silent
 *   refused      revoked (it says so), closed (nothing answers there: no pairing, or an old version)
 *   blocked      a sign-in page of a proxy answers instead of ghostdev
 *   incompatible older or newer, by protocol
 *   asleep       nobody has the interface open
 *
 * A machine added by SSH is reached through a tunnel (ssh-tunnel.js): its address is a port of
 * this computer, and `host` is what its server is called there.
 */
const http = require('http');
const https = require('https');
const { connect } = require('../relay/ws');
const S = require('./shared');

const TIMING = { hello: 8000, silent: 50 * 1000, first: 1000, longest: 60 * 1000, slow: 5 * 60 * 1000, steady: 30 * 1000, read: 30 * 1000, write: 11 * 60 * 1000 };
const MAX_CALLS = 48;

const REASONS = { ENOTFOUND: 'name', EAI_AGAIN: 'name', ETIMEDOUT: 'timeout', TIMEOUT: 'timeout', EPROTO: 'tls', HPE_INVALID_CONSTANT: 'tls' };
const reasonOf = (e) => REASONS[e.code] || (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO/.test(String(e.code)) ? 'tls' : 'unreachable');

// A small request to an address, its JSON answer: { status, marked, json, location }.
function ask(address, path, { method = 'GET', token = '', body, timeout = TIMING.hello, agent, host = '' } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${address}/api${path}`);
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = (url.protocol === 'https:' ? https : http).request(url, { method, agent, headers: Object.assign({ accept: 'application/json' },
      host ? { Host: host } : {}, token ? { [S.TOKEN_HEADER]: token } : {}, payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }) });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('no answer in time'), { code: 'TIMEOUT' })), timeout);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; if (text.length > 64 * 1024) req.destroy(new Error('answer too large')); });
      res.on('error', (e) => { clearTimeout(timer); reject(e); });
      res.on('end', () => {
        clearTimeout(timer);
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* a page */ }
        resolve({ status: res.statusCode, marked: res.headers[S.MARK] !== undefined, json });
      });
    });
    req.end(payload === null ? undefined : payload);
  });
}

// What an answer without what was asked for means: [state, reason].
function explain({ status, marked, json }) {
  if (marked && status === 401) return ['refused', 'revoked'];
  if (marked) return ['offline', 'gateway'];
  if (status === 404 && json && json.code === 'request.notFound') return ['refused', 'closed'];
  if (status >= 500) return ['offline', 'gateway'];
  return ['blocked', 'proxy'];
}

// machine(): the stored record. fail as in machines.js.
function createLink({ machine, fail, onState, onEvent, timing: given = {} }) {
  const timing = Object.assign({}, TIMING, given);
  const named = () => machine().name;
  // Who we are, and the name its server goes by.
  const headers = () => Object.assign({ [S.TOKEN_HEADER]: machine().token }, machine().host ? { Host: machine().host } : {});
  const secure = machine().address.startsWith('https:');
  const agent = new (secure ? https : http).Agent({ keepAlive: true, maxSockets: 64, timeout: 20 * 1000 });
  const open = new Set(); // functions that end what goes through this link
  let status = { state: 'connecting', reason: '', since: Date.now() };
  let facts = null;       // what the machine said about itself
  let stream = null, timer = null, attempt = 0, wait = 0, calls = 0, stopped = false, wanted = true;

  function set(state, reason = '') {
    if (stopped || (status.state === state && status.reason === reason)) return;
    status = { state, reason, since: Date.now() };
    onState();
  }
  function later(ms) {
    clearTimeout(timer);
    if (stopped || !wanted) return;
    timer = setTimeout(run, ms * (0.85 + Math.random() * 0.3));
    timer.unref();
  }
  function lost(state, reason) {
    if (stopped) return;
    if (stream) { const req = stream; stream = null; req.destroy(); }
    // Requests under way are to a machine that is not there: answered now, not in half a minute.
    if (state !== 'online') endAll();
    set(state, reason);
    wait = Math.min(timing.longest, wait ? wait * 2 : timing.first);
    // It answered, and the answer was no: asking every minute would change nothing.
    later(state === 'offline' ? wait : Math.max(wait, timing.slow));
  }
  function endAll() { for (const end of [...open]) end(); open.clear(); }

  async function run() {
    const mine = ++attempt;
    clearTimeout(timer);
    if (status.state === 'asleep') set('connecting');
    let answer;
    try { answer = await ask(machine().address, '/peer/hello', { token: machine().token, host: machine().host, timeout: timing.hello, agent }); } catch (e) {
      if (mine === attempt) lost('offline', reasonOf(e));
      return;
    }
    if (mine !== attempt || stopped) return;
    if (answer.status !== 200 || !answer.marked || !answer.json) { lost(...explain(answer)); return; }
    const { protocol, oldest, uid, name, version } = answer.json;
    facts = { version: String(version || '').slice(0, 40), name: S.cleanName(name, ''), uid };
    // ssh has already checked which machine this is; its server's id is new when its state was deleted.
    if (uid !== machine().uid && !machine().host) { lost('refused', 'other'); return; }
    if (!(protocol >= S.OLDEST) || !(oldest <= S.PROTOCOL)) { lost('incompatible', protocol >= S.OLDEST ? 'newer' : 'older'); return; }
    listen(mine);
  }

  function listen(mine) {
    const url = new URL(`${machine().address}/api/peer/call?call=/events`);
    const req = stream = (secure ? https : http).request(url, { agent: false, headers: Object.assign({ accept: 'text/event-stream' }, headers()) });
    let silent = null, since = 0;
    const heard = (ms) => { clearTimeout(silent); silent = setTimeout(() => over('offline', 'silent'), ms); silent.unref(); };
    const over = (state, reason) => {
      clearTimeout(silent);
      if (mine !== attempt || stream !== req) { req.destroy(); return; }
      if (since && Date.now() - since > timing.steady) wait = 0;
      lost(state, reason);
    };
    heard(timing.hello);
    req.on('error', (e) => over('offline', reasonOf(e)));
    req.on('response', (res) => {
      if (res.statusCode !== 200 || res.headers[S.MARK] === undefined) {
        res.resume();
        over(...explain({ status: res.statusCode, marked: res.headers[S.MARK] !== undefined, json: null }));
        return;
      }
      if (mine !== attempt) { req.destroy(); return; }
      since = Date.now();
      const read = S.eventReader((type, text) => {
        if (!S.EVENTS.has(type)) return;
        let data;
        try { data = JSON.parse(text); } catch (e) { return; }
        onEvent(type, data);
      });
      set('online');
      res.on('data', (chunk) => { heard(timing.silent); try { read(chunk); } catch (e) { over('offline', 'gateway'); } });
      res.on('error', () => over('offline', 'unreachable'));
      res.on('close', () => over('offline', 'unreachable'));
    });
    req.end();
  }

  function ready() {
    if (status.state === 'asleep') wake();
    if (status.state !== 'online') throw fail(503, `${named()} is not connected`, 'machine.offline', { name: named(), state: status.state, reason: status.reason });
  }
  function hold(end, emitter) {
    open.add(end);
    emitter.on('close', () => open.delete(end));
  }

  // The answer to `req` is the machine's to /<path>. Nothing but data comes back: no cookies,
  // no redirects, and a policy under which a document from there runs nothing in this origin.
  function call(req, res, path, query) {
    ready();
    if (calls >= MAX_CALLS) throw fail(503, `too many requests to ${named()} at once`, 'machine.busy', { name: named() });
    calls += 1;
    const url = new URL(`${machine().address}/api/peer/call`);
    url.searchParams.set('call', path);
    for (const [key, value] of query) url.searchParams.append(key, value);
    const reading = req.method === 'GET' || req.method === 'HEAD';
    return new Promise((resolve, reject) => {
      const up = (secure ? https : http).request(url, { method: req.method, agent, headers: Object.assign(S.pick(req.headers, S.REQUEST_HEADERS), { 'accept-encoding': 'identity' }, headers()) });
      let answered = false;
      const no = (error) => { if (answered) res.destroy(); else { answered = true; reject(error); } up.destroy(); };
      const gone = () => no(fail(503, `${named()} is not connected`, 'machine.offline', { name: named(), state: status.state, reason: status.reason }));
      const limit = setTimeout(() => no(fail(504, `${named()} did not answer in time`, 'machine.timeout', { name: named() })), reading ? timing.read : timing.write);
      hold(gone, up);
      up.on('close', () => { calls -= 1; clearTimeout(limit); });
      res.on('close', () => { up.destroy(); resolve(); });
      up.on('error', gone);
      up.on('response', (answer) => {
        clearTimeout(limit);
        if (answered) { answer.resume(); return; }
        const marked = answer.headers[S.MARK] !== undefined;
        if (!marked || (answer.statusCode >= 300 && answer.statusCode < 400 && answer.statusCode !== 304)) {
          answer.resume();
          no(fail(502, `${named()} did not answer as a ghostdev`, 'machine.badAnswer', { name: named() }));
          return;
        }
        if (answer.statusCode === 401) { answer.resume(); no(fail(502, `${named()} no longer lets this ghostdev in`, 'machine.refused', { name: named() })); lost('refused', 'revoked'); return; }
        if (answer.statusCode === 404 || answer.statusCode === 403 || answer.statusCode === 405) { missing(answer); return; }
        answered = true;
        res.writeHead(answer.statusCode, headersOf(answer));
        answer.on('error', () => res.destroy());
        answer.on('close', () => { if (!answer.complete) res.destroy(); });
        answer.pipe(res);
      });
      req.on('error', () => up.destroy());
      req.pipe(up);

      // "No such route" there is not "no such file": it is an older version, or not shared.
      function missing(answer) {
        const chunks = [];
        let size = 0;
        answer.on('data', (c) => { size += c.length; if (size <= 256 * 1024) chunks.push(c); });
        answer.on('error', gone);
        answer.on('end', () => {
          if (answered) return;
          const bytes = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(bytes.toString()); } catch (e) { /* a file */ }
          if (json && ['request.notFound', 'request.method', 'peer.notShared'].includes(json.code)) {
            no(fail(501, `${named()} (ghostdev ${facts ? facts.version : '?'}) cannot do this`, 'machine.unsupported', { name: named(), version: facts ? facts.version : '' }));
            return;
          }
          answered = true;
          const headers = headersOf(answer);
          delete headers['content-length'];
          res.writeHead(answer.statusCode, headers);
          res.end(bytes);
        });
      }
    });
  }
  const headersOf = (answer) => Object.assign(S.pick(answer.headers, S.RESPONSE_HEADERS), {
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no'
  });

  // A terminal: `conn` is the page's websocket, already open and paused.
  async function terminal(conn, session) {
    ready();
    const url = `${machine().address.replace(/^http/, 'ws')}/api/peer/tty?s=${encodeURIComponent(session)}`;
    let far;
    try { far = await connect(url, { headers: headers(), maxMessage: 4 * 1024 * 1024, timeout: timing.hello }); } catch (e) {
      if (e.status === 401) lost('refused', 'revoked');
      throw e;
    }
    if (stopped || conn.closed || conn.socket.destroyed) { far.destroy(); return; }
    hold(() => { far.destroy(); conn.close(1001, ''); }, far);
    S.join(conn, far);
    conn.resume();
  }

  function wake() {
    if (stopped || (wanted && status.state !== 'asleep')) return;
    wanted = true;
    set('connecting');
    run();
  }

  return {
    status: () => Object.assign({}, status, facts || {}),
    start: run,
    call,
    terminal,
    wake,
    // Try now, whatever the back-off says.
    retry() { if (stopped) return; wanted = true; wait = 0; if (status.state !== 'online') { set('connecting'); run(); } },
    // Nobody is looking: let go of the stream until somebody is. Terminals and requests stay.
    sleep() {
      if (stopped || !wanted || open.size) return;
      wanted = false;
      attempt += 1;
      clearTimeout(timer);
      if (stream) { const req = stream; stream = null; req.destroy(); }
      set('asleep');
    },
    stop() {
      stopped = true;
      attempt += 1;
      clearTimeout(timer);
      if (stream) { stream.destroy(); stream = null; }
      endAll();
      agent.destroy();
    }
  };
}

module.exports = { createLink, ask, explain, reasonOf };
