'use strict';
/*
 * Built-in sign-in, off unless GHOSTDEV_AUTH=password. One user and one password:
 *
 *   <state>/auth.json           user, scrypt parameters, salt and hash, and an epoch that
 *                               changes with every new password (0600)
 *   <state>/auth-sessions.json  SHA-256 of each session token, never the token (0600)
 *   <state>/auth-local.token    what programs of this machine and user send instead of a
 *                               session (the Telegram bridge); made at every start (0600)
 *
 * The router asks gate() before every route. Design and limits: docs/SECURITY.md,
 * "Built-in sign-in".
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { HttpError, readJson } = require('./http');
const { isLocal } = require('./hooks');
const { renameRetrySync } = require('./util');

const MODES = ['off', 'password'];
const FILE = 'auth.json';
const SESSIONS_FILE = 'auth-sessions.json';
const LOCAL_FILE = 'auth-local.token';
const LOCAL_HEADER = 'x-ghostdev-local';
const COOKIE = 'gd_session';
const SECURE_COOKIE = '__Host-gd_session'; // browsers accept it only over https, for this host alone

// scrypt: 64 MB per guess. Stored with the hash, so they can be raised without a migration.
const SCRYPT = { N: 1 << 16, r: 8, p: 1, keylen: 64 };
const MIN_PASSWORD = 8, MAX_PASSWORD = 1024, MAX_USER = 64;
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

const HOUR = 3600 * 1000;
const FREE_ATTEMPTS = 5;            // failures of one address before it has to wait
const FIRST_WAIT = 5 * 1000;        // doubles with every further failure
const MAX_WAIT = 15 * 60 * 1000;
const FORGET_AFTER = HOUR;          // a quiet address starts again
const MAX_ADDRESSES = 5000;
const GLOBAL_WINDOW = 60 * 1000, GLOBAL_FAILURES = 60; // failures of all addresses together
const MAX_HASHING = 4;              // sign-in attempts being hashed at once
const MAX_SESSIONS = 50;
const SWEEP_MS = 15 * 1000;
const SEEN_WRITE_MS = 60 * 1000;

const sha = (text) => crypto.createHash('sha256').update(String(text)).digest();
// Constant time whatever the lengths: both sides are hashed first.
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const refuse = (status, message, code, extra = {}) => new HttpError(status, message, Object.assign({ code, params: {} }, extra));

function parseMode(value) {
  const mode = String(value || 'off').trim().toLowerCase();
  if (!MODES.includes(mode)) throw new Error(`GHOSTDEV_AUTH must be off or password, not "${value}"`);
  return mode;
}

function hours(value, fallback) {
  const n = Number(value);
  return (Number.isFinite(n) && n > 0 ? n : fallback) * HOUR;
}

// cfg.auth, from the environment.
function authConfig(env) {
  const hops = Number(env.GHOSTDEV_AUTH_PROXY_HOPS);
  return {
    mode: parseMode(env.GHOSTDEV_AUTH),
    sessionMs: hours(env.GHOSTDEV_AUTH_SESSION_HOURS, 30 * 24),
    idleMs: hours(env.GHOSTDEV_AUTH_IDLE_HOURS, 7 * 24),
    // How many proxies of yours a request passes: whose word about the client address counts.
    proxyHops: Number.isInteger(hops) && hops >= 0 && hops <= 8 ? hops : 1,
    https: /^https:/i.test(String(env.GHOSTDEV_PUBLIC_ORIGIN || '').trim())
  };
}

// ---- the password file ----

function scryptHash(password, salt, { N, r, p, keylen }) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(Buffer.from(String(password).normalize('NFKC'), 'utf8'), salt, keylen, { N, r, p, maxmem: 256 * N * r }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

function checkUser(user) {
  if (typeof user !== 'string' || !user || user.length > MAX_USER || !USER_RE.test(user)) {
    throw new Error(`the user name takes letters, digits and . _ @ - (${MAX_USER} at most), starting with a letter or digit`);
  }
  return user;
}

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new Error(`the password needs at least ${MIN_PASSWORD} characters`);
  if (password.length > MAX_PASSWORD) throw new Error(`the password takes at most ${MAX_PASSWORD} characters`);
  if (/[\r\n\0]/.test(password)) throw new Error('the password cannot hold line breaks');
  return password;
}

// Replace `file` in one step, private from its first byte.
function writePrivate(file, text) {
  fs.mkdirSync(P.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600); // whatever the umask
    renameRetrySync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* never made */ }
    throw e;
  }
}

function readCredentials(stateDir) {
  let data;
  try { data = JSON.parse(fs.readFileSync(P.join(stateDir, FILE), 'utf8')); } catch (e) { return null; }
  const s = data && data.scrypt;
  if (!s || typeof data.user !== 'string' || typeof data.epoch !== 'string' || !data.epoch) return null;
  const salt = Buffer.from(String(s.salt || ''), 'base64'), hash = Buffer.from(String(s.hash || ''), 'base64');
  const sane = Number.isInteger(s.N) && s.N >= 1 << 14 && s.N <= 1 << 20 && (s.N & (s.N - 1)) === 0 &&
    Number.isInteger(s.r) && s.r >= 1 && s.r <= 32 && Number.isInteger(s.p) && s.p >= 1 && s.p <= 16;
  if (!sane || salt.length < 16 || hash.length < 32) return null;
  return { user: data.user, epoch: data.epoch, changed: Number(data.changed) || 0, params: { N: s.N, r: s.r, p: s.p, keylen: hash.length }, salt, hash };
}

// Store a new password. Every session made under the old one ends: the epoch changes.
// options.scrypt: other parameters (tests).
async function setPassword(stateDir, { user, password, scrypt = {} }) {
  checkUser(user);
  checkPassword(password);
  const params = Object.assign({}, SCRYPT, scrypt);
  const salt = crypto.randomBytes(16);
  const hash = await scryptHash(password, salt, params);
  writePrivate(P.join(stateDir, FILE), JSON.stringify({
    version: 1, user, changed: Date.now(), epoch: crypto.randomBytes(12).toString('base64url'),
    scrypt: { N: params.N, r: params.r, p: params.p, salt: salt.toString('base64'), hash: hash.toString('base64') }
  }, null, 2) + '\n');
  return { user, file: P.join(stateDir, FILE) };
}

// End every session without changing the password. False when there is no password.
function revokeAll(stateDir) {
  const file = P.join(stateDir, FILE);
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return false; }
  if (!readCredentials(stateDir)) return false;
  data.epoch = crypto.randomBytes(12).toString('base64url');
  writePrivate(file, JSON.stringify(data, null, 2) + '\n');
  return true;
}

// ---- addresses ----

// What failures are counted by: an IPv4 address, or the /64 of an IPv6 one (whoever has one
// address there has all of them).
function addressKey(address) {
  let text = String(address || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text);
  if (mapped) text = mapped[1];
  if (net.isIPv4(text)) return text;
  if (!net.isIPv6(text)) return 'unknown';
  const [head, tail = ''] = text.toLowerCase().split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = text.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const fromProxy = (req) => LOOPBACK.has(req.socket.remoteAddress);

// The address a sign-in attempt is counted against. X-Forwarded-For counts only when the
// request comes from this machine (the proxy), and only the entry our own proxies wrote: the
// last `hops` ones. Anything further left is the client's word.
function clientAddress(req, hops = 1) {
  const peer = req.socket.remoteAddress || '';
  if (!hops || !fromProxy(req)) return addressKey(peer);
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!chain.length) return addressKey(peer);
  return addressKey(chain[Math.max(0, chain.length - hops)]);
}

function cookiesOf(req, name) {
  const found = [];
  for (const part of String(req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) found.push(part.slice(at + 1).trim());
  }
  return found;
}

// ---- the running server's side ----

/**
 * createAuth({ cfg, now }) -> the gate, the /auth routes and what other parts need.
 * cfg.auth comes from authConfig(); cfg.stateDir holds the files.
 */
function createAuth({ cfg, now = Date.now, log = (line) => console.error(line) }) {
  const settings = cfg.auth || authConfig({});
  const enabled = settings.mode === 'password';
  const stateDir = cfg.stateDir;
  const sessions = new Map();   // sha256 hex of the token -> { created, seen, expires }
  const streams = new Map();    // the same key -> responses still open for that session
  const attempts = new Map();   // address -> { fails, until, last }
  const listeners = new Set();  // told when sessions end: (keys | null for all)
  let globalFails = [];
  let hashing = 0;
  let creds = null, credsStamp = '', credsChecked = 0;
  let epoch = '';
  let dirty = false, lastWrite = 0;
  let localToken = '';
  let timer = null;

  // ---- credentials, read again when the file changes (the CLI writes it) ----
  function credentials() {
    if (now() - credsChecked < 1000 && credsChecked) return creds;
    credsChecked = now();
    let stamp = '';
    try { const st = fs.statSync(P.join(stateDir, FILE)); stamp = `${st.mtimeMs}:${st.size}:${st.ino}`; } catch (e) { /* none */ }
    if (stamp === credsStamp) return creds;
    credsStamp = stamp;
    creds = stamp ? readCredentials(stateDir) : null;
    const next = creds ? creds.epoch : '';
    if (next !== epoch) {
      // A new password, or "sign out everywhere" from the command line.
      if (epoch || sessions.size) endAll();
      epoch = next;
    }
    return creds;
  }

  // ---- sessions ----
  function persist(force) {
    if (!enabled) return;
    if (!force && now() - lastWrite < SEEN_WRITE_MS) { dirty = true; return; }
    dirty = false;
    lastWrite = now();
    const out = {};
    for (const [key, s] of sessions) out[key] = s;
    try { writePrivate(P.join(stateDir, SESSIONS_FILE), JSON.stringify({ epoch, sessions: out })); } catch (e) { log(`[auth] cannot save sessions: ${e.message}`); }
  }

  function load() {
    let data;
    try { data = JSON.parse(fs.readFileSync(P.join(stateDir, SESSIONS_FILE), 'utf8')); } catch (e) { return; }
    if (!data || data.epoch !== epoch || !data.sessions || typeof data.sessions !== 'object') return;
    for (const [key, s] of Object.entries(data.sessions)) {
      if (/^[0-9a-f]{64}$/.test(key) && s && Number(s.expires) > now()) sessions.set(key, { created: Number(s.created) || 0, seen: Number(s.seen) || 0, expires: Number(s.expires) });
    }
  }

  const alive = (s) => !!s && s.expires > now() && s.seen + settings.idleMs > now();

  // `keep`: the response that is answering the request that ended the session.
  function closeStreams(key, keep) {
    const open = streams.get(key);
    streams.delete(key);
    if (open) for (const res of open) if (res !== keep) res.destroy();
  }

  function tell(keys) {
    for (const fn of listeners) { try { fn(keys); } catch (e) { log(`[auth] listener: ${e.message}`); } }
  }

  function end(key) {
    if (!sessions.delete(key)) return false;
    closeStreams(key);
    tell([key]);
    return true;
  }

  function endAll(keep) {
    const keys = [...sessions.keys()];
    sessions.clear();
    for (const key of [...streams.keys()]) closeStreams(key, keep);
    tell(null);
    persist(true);
    return keys.length;
  }

  // The session a request carries, as its key; '' when it carries none that is still good.
  function sessionKey(req) {
    if (!enabled) return '';
    credentials(); // a changed password ends sessions before this one is looked at
    for (const name of [SECURE_COOKIE, COOKIE]) {
      for (const token of cookiesOf(req, name)) {
        if (token.length < 32 || token.length > 128) continue;
        // Looked up by the hash of what was sent: how long the lookup takes says nothing
        // about a token, and the file never holds one.
        const key = sha(token).toString('hex');
        const s = sessions.get(key);
        if (!s) continue;
        if (!alive(s)) { end(key); persist(true); continue; }
        return key;
      }
    }
    return '';
  }

  const isHttps = (req) => settings.https || (fromProxy(req) && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');

  function cookieLine(req, token, maxAgeMs) {
    const secure = isHttps(req);
    return `${secure ? SECURE_COOKIE : COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.round(maxAgeMs / 1000))}${secure ? '; Secure' : ''}`;
  }
  // Both names, so a browser that got one over http and one over https forgets both.
  const clearCookies = () => [`${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`, `${SECURE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`];

  // A new session: { key, session, token }.
  function mint() {
    // The token is made here and nowhere else: nothing a browser sends is ever adopted as one.
    const token = crypto.randomBytes(32).toString('base64url');
    const key = sha(token).toString('hex');
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions].sort((a, b) => a[1].seen - b[1].seen)[0];
      if (oldest) end(oldest[0]);
    }
    const session = { created: now(), seen: now(), expires: now() + settings.sessionMs };
    sessions.set(key, session);
    persist(true);
    return { key, session, token };
  }
  function open(req) {
    const { key, session, token } = mint();
    return { key, session, cookie: cookieLine(req, token, settings.sessionMs) };
  }

  // ---- attempts ----
  function waitFor(address) {
    globalFails = globalFails.filter((at) => at > now() - GLOBAL_WINDOW);
    const a = attempts.get(address);
    if (a && a.last + FORGET_AFTER <= now() && a.until <= now()) attempts.delete(address);
    const own = a && a.until > now() ? a.until - now() : 0;
    const all = globalFails.length >= GLOBAL_FAILURES ? globalFails[0] + GLOBAL_WINDOW - now() : 0;
    return Math.max(own, all);
  }

  function failed(address) {
    globalFails.push(now());
    if (!attempts.has(address) && attempts.size >= MAX_ADDRESSES) {
      for (const [key, a] of attempts) if (a.until <= now() && a.last + FORGET_AFTER <= now()) attempts.delete(key);
      // Still full of addresses that are waiting: the rest share one count.
      if (attempts.size >= MAX_ADDRESSES) address = 'overflow';
    }
    const a = attempts.get(address) || { fails: 0, until: 0, last: 0 };
    a.fails += 1;
    a.last = now();
    if (a.fails >= FREE_ATTEMPTS) a.until = now() + Math.min(MAX_WAIT, FIRST_WAIT * 2 ** Math.min(20, a.fails - FREE_ATTEMPTS));
    attempts.set(address, a);
  }

  const throttled = (ms) => refuse(429, 'too many attempts: wait before trying again', 'auth.throttled', { retryAfter: Math.ceil(ms / 1000), params: { seconds: Math.ceil(ms / 1000) } });

  async function login(req, res) {
    const address = clientAddress(req, settings.proxyHops);
    let wait = waitFor(address);
    if (wait > 0) { req.resume(); res.setHeader('Retry-After', String(Math.ceil(wait / 1000))); throw throttled(wait); }
    const body = await readJson(req);
    const known = credentials();
    if (!known) throw refuse(503, 'no password has been set: run "ghostdev auth set-password" on the server', 'auth.notConfigured');
    if (hashing >= MAX_HASHING) { res.setHeader('Retry-After', '2'); throw throttled(2000); }
    const user = typeof body.user === 'string' ? body.user : '';
    const password = typeof body.password === 'string' && body.password.length <= MAX_PASSWORD ? body.password : '';
    hashing += 1;
    let hash;
    try { hash = await scryptHash(password, known.salt, known.params); } finally { hashing -= 1; }
    // Both are always compared, and the answer is the same whichever was wrong.
    const userOk = same(user, known.user);
    const passwordOk = hash.length === known.hash.length && crypto.timingSafeEqual(hash, known.hash);
    // Others may have failed while this one was being hashed.
    wait = waitFor(address);
    if (wait > 0) { res.setHeader('Retry-After', String(Math.ceil(wait / 1000))); throw throttled(wait); }
    if (!(userOk && passwordOk) || !password) {
      failed(address);
      throw refuse(401, 'wrong user or password', 'auth.invalid');
    }
    attempts.delete(address);
    // Whatever session this browser came with is not carried over.
    const before = sessionKey(req);
    if (before) end(before);
    const opened = open(req);
    res.setHeader('Set-Cookie', opened.cookie);
    return { ok: true, user: known.user, expires: opened.session.expires };
  }

  // ---- the gate ----
  const OPEN = new Set(['/healthz', '/auth/status', '/auth/login', '/auth/logout', '/auth/check']);

  function localCaller(req) {
    const sent = req.headers[LOCAL_HEADER];
    return !!localToken && typeof sent === 'string' && isLocal(req) && same(sent, localToken);
  }

  function track(key, res) {
    let open = streams.get(key);
    if (!open) streams.set(key, open = new Set());
    open.add(res);
    res.on('close', () => { open.delete(res); if (!open.size && streams.get(key) === open) streams.delete(key); });
  }

  // Throws 401 unless the request may go on. `match` is the route found, if any.
  function gate(req, res, path, match) {
    if (!enabled || OPEN.has(path)) return;
    // Routes that check a secret of their own: agents' session tokens, hook tokens, webhooks.
    if (match && (match.options.agent || match.options.hook)) return;
    if (localCaller(req)) { req.authLocal = true; return; }
    const key = sessionKey(req);
    if (!key) throw refuse(401, 'sign in first', 'auth.required');
    const s = sessions.get(key);
    s.seen = now();
    persist(false);
    req.authSession = key;
    if (res) track(key, res);
  }

  // ---- routes ----
  function routes(route) {
    route('GET', '/auth/status', (req) => {
      if (!enabled) return { mode: 'off', authenticated: true };
      const known = credentials();
      const key = sessionKey(req);
      const s = key && sessions.get(key);
      // Behind nginx the terminal is nginx's to protect: the page checks that it does.
      return Object.assign({ mode: settings.mode, configured: !!known, authenticated: !!s, proxiedTerminal: !cfg.webRoot },
        s ? { user: known.user, expires: Math.min(s.expires, s.seen + settings.idleMs) } : {});
    });
    route('POST', '/auth/login', async (req, res) => {
      if (!enabled) throw refuse(404, 'sign-in is off', 'auth.off');
      return login(req, res);
    });
    route('POST', '/auth/logout', (req, res) => {
      req.resume();
      const key = sessionKey(req);
      if (key) { end(key); persist(true); }
      if (enabled) res.setHeader('Set-Cookie', clearCookies());
      return { ok: true };
    });
    // Gated like any other route: only someone signed in ends everybody's sessions.
    route('POST', '/auth/logout-all', (req, res) => {
      req.resume();
      const ended = endAll(res);
      if (enabled) res.setHeader('Set-Cookie', clearCookies());
      return { ok: true, ended };
    });
    // For nginx's auth_request in front of what this server does not serve (the terminal).
    route('GET', '/auth/check', (req, res) => {
      const ok = !enabled || !!sessionKey(req);
      res.writeHead(ok ? 204 : 401, { 'Cache-Control': 'no-store', 'Content-Length': 0 });
      res.end();
    });
  }

  function sweep() {
    credentials();
    let ended = false;
    for (const [key, s] of sessions) if (!alive(s)) ended = end(key) || ended;
    if (ended || dirty) persist(ended);
    for (const [key, a] of attempts) if (a.until <= now() && a.last + FORGET_AFTER <= now()) attempts.delete(key);
  }

  function start() {
    if (!enabled) return;
    creds = readCredentials(stateDir);
    credentials();
    load();
    localToken = crypto.randomBytes(32).toString('base64url');
    try { writePrivate(P.join(stateDir, LOCAL_FILE), localToken + '\n'); } catch (e) { localToken = ''; log(`[auth] cannot write ${LOCAL_FILE}: ${e.message}`); }
    if (!creds) log('[auth] GHOSTDEV_AUTH=password but no password is set: nobody can sign in. Run: ghostdev auth set-password');
    timer = setInterval(sweep, SWEEP_MS);
    timer.unref();
  }
  start();

  return {
    enabled,
    mode: settings.mode,
    gate,
    routes,
    // The session of a request the gate let through ('' when sign-in is off or the caller is local).
    sessionOf: (req) => (enabled && req.authSession) || '',
    isAlive: (key) => alive(sessions.get(key)),
    // For a caller that another credential vouches for (a paired phone, modules/relay.js), which
    // checks it: { key, cookie } of a session of its own, or null when there is no password.
    openFor() {
      if (!enabled || !credentials()) return null;
      const { key, token } = mint();
      return { key, cookie: `${COOKIE}=${token}` };
    },
    end(key) { if (end(key)) persist(true); },
    // Changes with every new password; '' when sign-in is off.
    epoch() { if (enabled) credentials(); return enabled ? epoch : ''; },
    // fn(keys): sessions ended; null for all of them.
    onEnd: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    sweep,
    stop() {
      clearInterval(timer);
      if (enabled && dirty) persist(true);
      if (enabled) { try { fs.unlinkSync(P.join(stateDir, LOCAL_FILE)); } catch (e) { /* gone */ } }
    }
  };
}

// ---- the command line: `ghostdev auth ...` (bin/ghostdev finds this file) ----

function defaultUser() {
  try { return os.userInfo().username; } catch (e) { return 'ghost'; }
}

function readHidden(prompt, input, output) {
  return new Promise((resolve, reject) => {
    // Echo goes off before the prompt appears: whoever types at the prompt is never echoed.
    input.setRawMode(true);
    input.resume();
    output.write(prompt);
    input.setEncoding('utf8');
    let text = '';
    const done = (fn, value) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      output.write('\n');
      fn(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return done(resolve, text);
        if (ch === '\u0003') return done(reject, Object.assign(new Error('cancelled'), { usage: true }));
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else if (ch >= ' ') text += ch;
      }
      return undefined;
    };
    input.on('data', onData);
  });
}

function readFirstLine(stream) {
  return new Promise((resolve, reject) => {
    let text = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { text += chunk; if (text.length > 64 * 1024) { stream.destroy(); reject(new Error('too much input')); } });
    stream.on('end', () => resolve(text.split(/\r?\n/)[0]));
    stream.on('error', reject);
  });
}

/**
 * cli(words, flags, io) -> text to print. The password never comes from an argument: it is
 * typed twice on a terminal, read from standard input, or from the first line of --file.
 * flags: 'state-dir', user, file. io: { env, stdin, stderr } (tests).
 */
async function cli(words, flags = {}, io = {}) {
  const env = io.env || process.env, stdin = io.stdin || process.stdin, stderr = io.stderr || process.stderr;
  const fail = (message) => Object.assign(new Error(message), { usage: true });
  const stateDir = P.resolve(flags['state-dir'] || env.GHOSTDEV_STATE_DIR || P.join(env.HOME || os.homedir(), '.ghostdev'));
  const action = words[0];
  if (words.length > 1) throw fail('the password is never given as an argument: it is typed, piped in, or read from --file');
  if (action === 'set-password') {
    const current = readCredentials(stateDir);
    const user = checkUserFor(fail, flags.user || (current && current.user) || defaultUser());
    let password;
    if (flags.file) {
      const text = fs.readFileSync(String(flags.file), 'utf8');
      password = text.split(/\r?\n/)[0];
    } else if (stdin.isTTY) {
      password = await readHidden(`New password for ${user}: `, stdin, stderr);
      if (await readHidden('Again: ', stdin, stderr) !== password) throw fail('the two passwords differ');
    } else {
      password = await readFirstLine(stdin);
    }
    try { checkPassword(password); } catch (e) { throw fail(e.message); }
    const saved = await setPassword(stateDir, { user, password });
    return `password set for user "${saved.user}" (${saved.file}); every earlier session is signed out.\n` +
      (parseModeSoft(env.GHOSTDEV_AUTH) === 'password' ? '' : 'It takes effect once the server runs with GHOSTDEV_AUTH=password.\n');
  }
  if (action === 'logout-all') {
    if (!revokeAll(stateDir)) throw fail(`no password is set in ${stateDir}`);
    return 'every session is signed out.\n';
  }
  if (action === 'status') {
    const current = readCredentials(stateDir);
    return current ? `user "${current.user}", password set ${new Date(current.changed).toISOString()} (${P.join(stateDir, FILE)})\n` : `no password is set in ${stateDir}\n`;
  }
  throw fail('usage: ghostdev auth set-password [--user NAME] [--file PATH] [--state-dir DIR] | logout-all | status');
}

function checkUserFor(fail, user) {
  try { return checkUser(String(user)); } catch (e) { throw fail(e.message); }
}
function parseModeSoft(value) {
  try { return parseMode(value); } catch (e) { return 'off'; }
}

module.exports = {
  createAuth, authConfig, parseMode, setPassword, revokeAll, readCredentials, clientAddress, addressKey, cli,
  COOKIE, SECURE_COOKIE, LOCAL_FILE, LOCAL_HEADER, FILE, SESSIONS_FILE, SCRYPT
};
