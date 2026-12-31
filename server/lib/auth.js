'use strict';
/*
 * Who is asking. Off unless GHOSTDEV_AUTH says how people sign in: "password", here, or "proxy",
 * at the reverse proxy in front, which names them in a header (proxy-identity.js). One Owner, and
 * the people the Owner shares the server with (people.js). With passwords:
 *
 *   <state>/auth.json           the Owner: user, scrypt parameters, salt and hash, and an epoch that
 *                               changes with every new password (0600)
 *   <state>/auth-sessions.json  SHA-256 of each session token, never the token (0600)
 *   <state>/auth-people-sessions.json  the same for the sessions of everybody else. A file of its
 *                               own: a version from before roles would take them for the Owner's
 *   <state>/auth-local.token    what programs of this machine and user send instead of a
 *                               session (the Telegram bridge); made at every start (0600)
 *
 * With a proxy there are no passwords and no cookie of ours: each request says who it is. What
 * hangs on a session elsewhere (open terminals and streams, previews, tickets) hangs on one kept
 * in memory per person, which is over when no request of theirs has come for a while.
 *   <state>/auth-proxy.json     the Owner's name, and an epoch like that of auth.json (0600)
 *
 * The router asks gate() before every route: it says who it is (req.person), and access.js what
 * that person may do. Design and limits: docs/SECURITY.md,
 * "Built-in sign-in".
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { HttpError, readJson } = require('./http');
const { isLocal } = require('./hooks');
const { logLimited } = require('./util');
const People = require('./people');
const audit = require('./audit');
const peopleCli = require('./people-cli');
const { routesFor } = require('./access');
const { proxyConfig, createProxyIdentity } = require('./proxy-identity');

const { writePrivate } = People;

const MODES = ['off', 'password', 'proxy'];
const FILE = 'auth.json';
const SESSIONS_FILE = 'auth-sessions.json';
const PEOPLE_SESSIONS_FILE = 'auth-people-sessions.json';
const PROXY_FILE = 'auth-proxy.json';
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
const MAX_SESSIONS = 50;            // of the Owner
const MAX_PERSON_SESSIONS = 10;     // of each other person: they never push the Owner's out
// Failures against one user name, from any address. Bounded low, because it also holds up the
// person it protects; an address they signed in from before is not held up by it.
const USER_FREE_ATTEMPTS = 10, USER_MAX_WAIT = 60 * 1000;
const MAX_KNOWN = 1000;
// Signed in by a proxy: how long after somebody's last request what they have open is closed. A
// page asks every few minutes (web/js/app/auth.js), so that signing out at the proxy counts here.
const PROXY_LAPSE_MS = 30 * 60 * 1000;
const SWEEP_MS = 15 * 1000;
const SEEN_WRITE_MS = 60 * 1000;

const sha = (text) => crypto.createHash('sha256').update(String(text)).digest();
// Constant time whatever the lengths: both sides are hashed first.
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const refuse = (status, message, code, extra = {}) => new HttpError(status, message, Object.assign({ code, params: {} }, extra));

function parseMode(value) {
  const mode = String(value || 'off').trim().toLowerCase();
  if (!MODES.includes(mode)) throw new Error(`GHOSTDEV_AUTH must be off, password or proxy, not "${value}"`);
  return mode;
}

function hours(value, fallback) {
  const n = Number(value);
  return (Number.isFinite(n) && n > 0 ? n : fallback) * HOUR;
}

// cfg.auth, from the environment.
function authConfig(env) {
  const hops = Number(env.GHOSTDEV_AUTH_PROXY_HOPS);
  const mode = parseMode(env.GHOSTDEV_AUTH);
  return {
    mode,
    proxy: mode === 'proxy' ? proxyConfig(env, checkUser) : null, // throws unless it is whole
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

const isUser = (user) => { try { return !!checkUser(user); } catch (e) { return false; } };

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new Error(`the password needs at least ${MIN_PASSWORD} characters`);
  if (password.length > MAX_PASSWORD) throw new Error(`the password takes at most ${MAX_PASSWORD} characters`);
  if (/[\r\n\0]/.test(password)) throw new Error('the password cannot hold line breaks');
  return password;
}

// A stored hash as it is used, or null when it is not whole or its cost is not sane.
function readHash(s) {
  if (!s || typeof s !== 'object') return null;
  const salt = Buffer.from(String(s.salt || ''), 'base64'), hash = Buffer.from(String(s.hash || ''), 'base64');
  const sane = Number.isInteger(s.N) && s.N >= 1 << 14 && s.N <= 1 << 20 && (s.N & (s.N - 1)) === 0 &&
    Number.isInteger(s.r) && s.r >= 1 && s.r <= 32 && Number.isInteger(s.p) && s.p >= 1 && s.p <= 16;
  if (!sane || salt.length < 16 || hash.length < 32) return null;
  return { params: { N: s.N, r: s.r, p: s.p, keylen: hash.length }, salt, hash };
}

function readCredentials(stateDir) {
  let data;
  try { data = JSON.parse(fs.readFileSync(P.join(stateDir, FILE), 'utf8')); } catch (e) { return null; }
  if (!data || typeof data.user !== 'string' || typeof data.epoch !== 'string' || !data.epoch) return null;
  const stored = readHash(data.scrypt);
  return stored && { user: data.user, epoch: data.epoch, changed: Number(data.changed) || 0, ...stored };
}

// What is kept of a password: { N, r, p, salt, hash }.
async function hashPassword(password, scrypt = {}) {
  const params = Object.assign({}, SCRYPT, scrypt);
  const salt = crypto.randomBytes(16);
  const hash = await scryptHash(password, salt, params);
  return { N: params.N, r: params.r, p: params.p, salt: salt.toString('base64'), hash: hash.toString('base64') };
}

// Store a new password. Every session made under the old one ends: the epoch changes.
// options.scrypt: other parameters (tests).
async function setPassword(stateDir, { user, password, scrypt = {} }) {
  checkUser(user);
  checkPassword(password);
  if (People.readPeople(stateDir).people.some((p) => People.sameName(p.user, user))) throw new Error(`"${user}" is somebody this server is shared with: the owner needs another name`);
  const kept = await hashPassword(password, scrypt);
  writePrivate(P.join(stateDir, FILE), JSON.stringify({
    version: 1, user, changed: Date.now(), epoch: crypto.randomBytes(12).toString('base64url'),
    scrypt: kept
  }, null, 2) + '\n');
  return { user, file: P.join(stateDir, FILE) };
}

// The Owner of a server whose people a proxy signs in: { user, epoch }, or null.
function readProxyOwner(stateDir) {
  let data;
  try { data = JSON.parse(fs.readFileSync(P.join(stateDir, PROXY_FILE), 'utf8')); } catch (e) { return null; }
  return data && typeof data.user === 'string' && data.user && typeof data.epoch === 'string' && data.epoch ? { user: data.user, epoch: data.epoch } : null;
}
function writeProxyOwner(stateDir, user) {
  const owner = { user, epoch: crypto.randomBytes(12).toString('base64url') };
  writePrivate(P.join(stateDir, PROXY_FILE), JSON.stringify(Object.assign({ version: 1 }, owner), null, 2) + '\n');
  return owner;
}

// End every session without changing the password. False when nobody signs in here.
function revokeAll(stateDir) {
  const proxied = readProxyOwner(stateDir);
  if (proxied) writeProxyOwner(stateDir, proxied.user);
  const file = P.join(stateDir, FILE);
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return !!proxied; }
  if (!readCredentials(stateDir)) return !!proxied;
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
  const enabled = settings.mode !== 'off';
  const passwords = settings.mode === 'password'; // otherwise, when enabled, a proxy signs people in
  const proxy = enabled && !passwords ? settings.proxy : null;
  const identify = proxy && createProxyIdentity(proxy, { isUser });
  const viaSecret = crypto.randomBytes(32); // names the sessions of people a proxy signs in: never a hash of something they could send
  const stateDir = cfg.stateDir;
  const sessions = new Map();   // sha256 hex of the token -> { created, seen, expires, person?, epoch?, via? } (person: not the Owner; via: signed in by the proxy, no token)
  const streams = new Map();    // the same key -> responses still open for that session
  const attempts = new Map();   // address -> { fails, until, last }
  const userAttempts = new Map(); // the same by user name
  const knownFrom = new Set();  // "name address": signed in from there since this server started
  let people = { people: [], invites: [] }, peopleStamp = '';
  const listeners = new Set();  // told when sessions end: (keys | null for all)
  let globalFails = [];
  let hashing = 0;
  let creds = null, credsStamp = '', credsChecked = 0;
  let epoch = '';
  let dirty = false, lastWrite = 0;
  let localToken = '';
  let timer = null;
  let projectOf = null;

  // ---- credentials, read again when the files change (the CLI writes them) ----
  function stampOf(name) {
    try { const st = fs.statSync(P.join(stateDir, name)); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch (e) { return ''; }
  }
  // Somebody removed, signed out, or with another role: their sessions end here.
  function readPeopleAgain() {
    const stamp = stampOf(People.FILE);
    if (stamp === peopleStamp) return;
    peopleStamp = stamp;
    people = People.readPeople(stateDir);
    let ended = false;
    for (const [key, s] of [...sessions]) if (s.person && !personOf(s)) ended = end(key) || ended;
    if (ended) persist(true);
  }
  // Who a session belongs to, as they are now: null when that person is gone or was changed.
  const OWNER = () => ({ id: '', user: creds ? creds.user : '', role: 'owner', projects: [] });
  function personOf(s) {
    if (!s.person) return OWNER();
    const p = people.people.find((x) => x.id === s.person);
    return p && p.epoch === s.epoch ? { id: p.id, user: p.user, role: p.role, projects: p.projects } : null;
  }
  function credentials() {
    if (now() - credsChecked < 1000 && credsChecked) return creds;
    credsChecked = now();
    readPeopleAgain();
    const file = proxy ? PROXY_FILE : FILE;
    let stamp = stampOf(file);
    if (stamp === credsStamp && !(proxy && !stamp)) return creds;
    if (proxy) {
      // Another owner in the settings, or no whole file: nothing that hung on the old one goes on.
      const kept = readProxyOwner(stateDir);
      if (kept && kept.user === proxy.owner) creds = kept;
      else {
        try { creds = writeProxyOwner(stateDir, proxy.owner); } catch (e) {
          log(`[auth] cannot write ${PROXY_FILE}: ${e.message}`);
          if (!creds) creds = { user: proxy.owner, epoch: crypto.randomBytes(12).toString('base64url') };
        }
        stamp = stampOf(file);
      }
    } else creds = stamp ? readCredentials(stateDir) : null;
    credsStamp = stamp;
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
    if (!passwords) return; // a proxy says who it is with every request: nothing to remember
    if (!force && now() - lastWrite < SEEN_WRITE_MS) { dirty = true; return; }
    dirty = false;
    lastWrite = now();
    const out = {}, others = {};
    for (const [key, s] of sessions) (s.person ? others : out)[key] = s;
    try {
      writePrivate(P.join(stateDir, SESSIONS_FILE), JSON.stringify({ epoch, sessions: out }));
      if (Object.keys(others).length || fs.existsSync(P.join(stateDir, PEOPLE_SESSIONS_FILE))) writePrivate(P.join(stateDir, PEOPLE_SESSIONS_FILE), JSON.stringify({ epoch, sessions: others }));
    } catch (e) { log(`[auth] cannot save sessions: ${e.message}`); }
  }

  function load(name, others) {
    let data;
    try { data = JSON.parse(fs.readFileSync(P.join(stateDir, name), 'utf8')); } catch (e) { return; }
    if (!data || data.epoch !== epoch || !data.sessions || typeof data.sessions !== 'object') return;
    for (const [key, s] of Object.entries(data.sessions)) {
      if (!/^[0-9a-f]{64}$/.test(key) || !s || !(Number(s.expires) > now())) continue;
      // Whose it is must be said in the one file and not in the other.
      if (others !== (typeof s.person === 'string' && !!s.person) || (!others && s.person !== undefined)) continue;
      const session = Object.assign({ created: Number(s.created) || 0, seen: Number(s.seen) || 0, expires: Number(s.expires) }, others ? { person: s.person, epoch: String(s.epoch || '') } : {});
      if (personOf(session)) sessions.set(key, session);
    }
  }

  const alive = (s) => !!s && s.expires > now() && s.seen + (s.via ? PROXY_LAPSE_MS : settings.idleMs) > now();

  // `keep`: the response that is answering the request that ended the session.
  function closeStreams(key, keep) {
    const open = streams.get(key);
    streams.delete(key);
    if (open) for (const res of open) if (res !== keep) res.destroy();
  }

  function tell(keys) {
    for (const fn of listeners) { try { fn(keys); } catch (e) { log(`[auth] listener: ${e.message}`); } }
  }

  function end(key, keep) {
    if (!sessions.delete(key)) return false;
    closeStreams(key, keep);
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

  // Somebody the proxy names whom the Owner has not added: nobody, or a Viewer of nothing.
  function arrive(user) {
    if (proxy.arrivals !== 'viewer') return null;
    try { People.add(stateDir, { user, role: 'viewer', projects: [], arrived: true, owner: proxy.owner, now: now() }); } catch (e) {
      logLimited('auth proxy arrival', `${user} cannot be added: ${e.message}`);
      return null;
    }
    changedPeople();
    return people.people.find((p) => p.user === user) || null;
  }
  // The session of whoever the proxy says is asking: { key } or { problem, user? }.
  function proxied(req) {
    const said = identify(req);
    if (said.problem) return said;
    // Names are compared letter by letter: "Ada" is not "ada", who may be somebody else there.
    const person = said.user === proxy.owner ? null : people.people.find((p) => p.user === said.user) || arrive(said.user);
    if (!person && said.user !== proxy.owner) return { problem: 'unknown', user: said.user };
    const key = crypto.createHmac('sha256', viaSecret).update(JSON.stringify(person ? [person.id, person.epoch] : ['', epoch])).digest('hex');
    let s = sessions.get(key);
    if (!alive(s)) {
      if (s) end(key);
      s = Object.assign({ created: now(), seen: now(), expires: Infinity, via: 'proxy' }, person ? { person: person.id, epoch: person.epoch } : {});
      sessions.set(key, s);
      note(personOf(s), 'POST /auth/login', 200);
    }
    s.seen = now();
    return { key };
  }

  // The session a request carries, as its key; '' when it carries none that is still good.
  function sessionKey(req) {
    if (!enabled) return '';
    credentials(); // a changed password ends sessions before this one is looked at
    return tokenKey(req) || (proxy && proxied(req).key) || '';
  }
  // By a token of ours in a cookie. With a proxy those are only the ones openFor() made, which
  // never leave this machine.
  function tokenKey(req) {
    for (const name of [SECURE_COOKIE, COOKIE]) {
      for (const token of cookiesOf(req, name)) {
        if (token.length < 32 || token.length > 128) continue;
        // Looked up by the hash of what was sent: how long the lookup takes says nothing
        // about a token, and the file never holds one.
        const key = sha(token).toString('hex');
        const s = sessions.get(key);
        if (!s || s.via) continue;
        if (!alive(s) || !personOf(s)) { end(key); persist(true); continue; }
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

  // A new session: { key, session, token }. `person`: whose, when not the Owner's.
  function mint(person = null) {
    // The token is made here and nowhere else: nothing a browser sends is ever adopted as one.
    const token = crypto.randomBytes(32).toString('base64url');
    const key = sha(token).toString('hex');
    const own = [...sessions].filter(([, s]) => !s.via && (s.person || '') === (person ? person.id : ''));
    if (own.length >= (person ? MAX_PERSON_SESSIONS : MAX_SESSIONS)) end(own.sort((a, b) => a[1].seen - b[1].seen)[0][0]);
    const session = Object.assign({ created: now(), seen: now(), expires: now() + settings.sessionMs }, person ? { person: person.id, epoch: person.epoch } : {});
    sessions.set(key, session);
    persist(true);
    return { key, session, token };
  }
  function open(req, person) {
    const { key, session, token } = mint(person);
    return { key, session, cookie: cookieLine(req, token, settings.sessionMs) };
  }

  // ---- attempts ----
  const nameKey = (user) => String(user).slice(0, MAX_USER).toLowerCase();
  function waitFor(address, user = null) {
    globalFails = globalFails.filter((at) => at > now() - GLOBAL_WINDOW);
    const a = attempts.get(address);
    if (a && a.last + FORGET_AFTER <= now() && a.until <= now()) attempts.delete(address);
    const own = a && a.until > now() ? a.until - now() : 0;
    const all = globalFails.length >= GLOBAL_FAILURES ? globalFails[0] + GLOBAL_WINDOW - now() : 0;
    // The same whether the name exists or not.
    const u = user !== null && !knownFrom.has(`${nameKey(user)} ${address}`) ? userAttempts.get(nameKey(user)) : null;
    return Math.max(own, all, u && u.until > now() ? u.until - now() : 0);
  }

  function count(map, key, free, max) {
    if (!map.has(key) && map.size >= MAX_ADDRESSES) {
      for (const [k, a] of map) if (a.until <= now() && a.last + FORGET_AFTER <= now()) map.delete(k);
      // Still full of those that are waiting: the rest share one count.
      if (map.size >= MAX_ADDRESSES) key = 'overflow';
    }
    let a = map.get(key) || { fails: 0, until: 0, last: 0 };
    if (a.last && a.last + FORGET_AFTER <= now()) a = { fails: 0, until: 0, last: 0 };
    a.fails += 1;
    a.last = now();
    if (a.fails >= free) a.until = now() + Math.min(max, FIRST_WAIT * 2 ** Math.min(20, a.fails - free));
    map.set(key, a);
  }
  function failed(address, user = null) {
    globalFails.push(now());
    count(attempts, address, FREE_ATTEMPTS, MAX_WAIT);
    if (user !== null) count(userAttempts, nameKey(user), USER_FREE_ATTEMPTS, USER_MAX_WAIT);
  }
  function succeeded(address, user) {
    attempts.delete(address);
    userAttempts.delete(nameKey(user));
    if (knownFrom.size >= MAX_KNOWN) knownFrom.delete(knownFrom.values().next().value);
    knownFrom.add(`${nameKey(user)} ${address}`);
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
    const held = (ms) => { res.setHeader('Retry-After', String(Math.ceil(ms / 1000))); return throttled(ms); };
    wait = waitFor(address, user);
    if (wait > 0) throw held(wait);
    // Somebody else than the Owner; a name nobody has is checked against the Owner's hash, so that
    // it takes as long and fails the same way.
    const person = people.people.find((p) => same(p.user, user)) || null;
    const stored = (person && readHash(person.scrypt)) || known;
    const password = typeof body.password === 'string' && body.password.length <= MAX_PASSWORD ? body.password : '';
    hashing += 1;
    let hash;
    try { hash = await scryptHash(password, stored.salt, stored.params); } finally { hashing -= 1; }
    // Both are always compared, and the answer is the same whichever was wrong.
    const ownerOk = same(user, known.user);
    const userOk = ownerOk ? stored === known : !!person && stored !== known;
    const passwordOk = hash.length === stored.hash.length && crypto.timingSafeEqual(hash, stored.hash);
    // Others may have failed while this one was being hashed.
    wait = waitFor(address, user);
    if (wait > 0) throw held(wait);
    // What was checked may have been replaced meanwhile: a new password, a role, a removal.
    credsChecked = 0;
    const current = credentials();
    const still = person ? people.people.some((p) => p.id === person.id && p.epoch === person.epoch) : !!current && current.epoch === known.epoch;
    if (!(userOk && passwordOk && still) || !password) {
      failed(address, user);
      throw refuse(401, 'wrong user or password', 'auth.invalid');
    }
    succeeded(address, user);
    return enter(req, res, person);
  }

  function enter(req, res, person, action = 'POST /auth/login') {
    // Whatever session this browser came with is not carried over.
    const before = sessionKey(req);
    if (before) end(before);
    const opened = open(req, person);
    res.setHeader('Set-Cookie', opened.cookie);
    const who = personOf(opened.session);
    note(who, action, 200);
    return { ok: true, user: who.user, role: who.role, expires: opened.session.expires };
  }

  // ---- people: what the Owner does with them ----
  // The files are read again at once: what was changed here holds for the very next request.
  function changedPeople() { peopleStamp = '-'; readPeopleAgain(); }
  // `mode`: links are for passwords; a proxy's people are added by name.
  const manage = (fn, mode) => async (req) => {
    if (!enabled) throw refuse(409, 'people need a sign-in (GHOSTDEV_AUTH=password or proxy)', 'people.off');
    if (mode && mode !== settings.mode) throw refuse(409, passwords ? 'people get an invitation here' : 'the identity proxy signs people in: add them by name', 'people.otherWay');
    const body = await readJson(req);
    try { return fn(body); } catch (e) {
      if (e.status) throw refuse(e.status, e.message, e.code, { params: e.params });
      throw e;
    } finally { changedPeople(); }
  };
  function sharedProjects(ids) {
    const known = projectOf || (() => null);
    for (const id of Array.isArray(ids) ? ids : []) {
      const found = known(id);
      if (!found) throw People.sorry('no such project', 'project.notFound', 404);
      if (!found.shareable) throw People.sorry(`"${found.name}" holds the folder with ghostdev's own keys, so it cannot be shared`, 'people.notShareable', 409, { name: found.name });
    }
    return ids;
  }
  const personView = (p) => ({
    id: p.id, user: p.user, role: p.role, projects: p.projects, created: p.created || 0,
    hasPassword: !!p.scrypt,
    sessions: [...sessions.values()].filter((s) => s.person === p.id && alive(s)).length,
    seen: Math.max(0, ...[...sessions.values()].filter((s) => s.person === p.id).map((s) => s.seen))
  });
  const inviteView = (i) => ({ id: i.id, user: i.user, role: i.role, projects: i.projects, created: i.created || 0, expires: i.expires, reset: i.person !== undefined, person: i.person || null });

  // The invitation somebody opens. Failures count like wrong passwords.
  async function invited(req, res) {
    if (!passwords) throw refuse(404, 'there are no passwords here', 'auth.off');
    const address = clientAddress(req, settings.proxyHops);
    const wait = waitFor(address);
    if (wait > 0) { req.resume(); res.setHeader('Retry-After', String(Math.ceil(wait / 1000))); throw throttled(wait); }
    const body = await readJson(req);
    credentials();
    const found = People.findInvite(people, body.token, now());
    if (!creds || !found) {
      failed(address);
      throw refuse(410, 'this invitation was used, cancelled or is too old', 'people.badInvite');
    }
    return { body, found, address };
  }
  async function acceptInvite(req, res) {
    const { body, address } = await invited(req, res);
    try { checkPassword(body.password); } catch (e) { throw refuse(400, e.message, 'people.password', { params: { min: MIN_PASSWORD } }); }
    if (hashing >= MAX_HASHING) { res.setHeader('Retry-After', '2'); throw throttled(2000); }
    hashing += 1;
    let kept, person;
    try { kept = await hashPassword(body.password); } finally { hashing -= 1; }
    try { person = People.accept(stateDir, { token: body.token, scrypt: kept, owner: creds ? creds.user : '', now: now() }); } catch (e) {
      if (e.status) throw refuse(e.status, e.message, e.code, { params: e.params });
      throw e;
    } finally { changedPeople(); }
    succeeded(address, person.user);
    return enter(req, res, person, 'POST /auth/accept');
  }

  // ---- who did what ----
  function note(person, action, status, what = {}) {
    try { audit.append(stateDir, Object.assign({ at: now(), user: person.user, role: person.role, action, status }, what)); } catch (e) { log(`[auth] cannot write the list of actions: ${e.message}`); }
  }
  function noteWhenDone(req, res, path) {
    if (!res || req.method === 'GET' || req.method === 'HEAD' || audit.QUIET.has(path) || OPEN.has(path)) return;
    const { method } = req, person = req.person;
    const query = new URLSearchParams(String(req.url).split('?')[1] || '');
    res.once('close', () => note(person, `${method} ${path}`, res.statusCode, audit.about(req.jsonBody, query)));
  }

  // ---- the gate ----
  const OPEN = new Set(['/healthz', '/auth/status', '/auth/login', '/auth/logout', '/auth/check', '/auth/invite', '/auth/accept']);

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

  // What somebody without a session is told.
  function stranger(req) {
    if (!proxy) return refuse(401, 'sign in first', 'auth.required');
    const { problem, user } = proxied(req);
    if (problem === 'unknown') return refuse(403, `"${user}" has no access to this server: its owner has to add that name`, 'auth.notAdded', { params: { user } });
    if (problem === 'name') return refuse(403, 'the user name from the proxy cannot be used here: it takes letters, digits and . _ @ -', 'auth.proxyName');
    // Which of the conditions failed is for the log of the server, not for whoever asks.
    return refuse(401, 'open ghostdev at the address where you sign in', 'auth.proxyRequired');
  }

  // Throws 401 unless the request may go on. `match` is the route found, if any.
  function gate(req, res, path, match) {
    if (!enabled || OPEN.has(path)) return;
    // Routes that check a secret of their own: agents' session tokens, hook tokens, webhooks.
    if (match && (match.options.agent || match.options.hook)) return;
    if (localCaller(req)) {
      req.authLocal = true;
      req.person = { id: '', user: '(this machine)', role: 'owner', projects: [] };
      if (match) noteWhenDone(req, res, path);
      return;
    }
    const key = sessionKey(req);
    if (!key) throw stranger(req);
    const s = sessions.get(key);
    s.seen = now();
    persist(false);
    req.authSession = key;
    req.person = personOf(s);
    if (res) track(key, res);
    if (match) noteWhenDone(req, res, path);
  }

  // Whether this request may reach ttyd: the answer of GET /auth/check.
  function terminalStatus(req) {
    const key = enabled && sessionKey(req);
    return !enabled ? 204 : !key ? stranger(req).status : sessions.get(key).person ? 403 : 204;
  }
  // For what only the Owner opens and no route decides: ttyd behind nginx, the gateway's terminal.
  function ownerOnly(req) {
    if (enabled && !(req.person && req.person.role === 'owner')) throw refuse(403, 'only the owner opens this', 'auth.role', { params: { needs: 'owner' } });
  }

  // ---- routes ----
  function routes(route) {
    route('GET', '/auth/status', (req) => {
      if (!enabled) return { mode: 'off', authenticated: true };
      const known = credentials();
      const key = sessionKey(req);
      const s = key && sessions.get(key);
      const no = proxy && !s ? stranger(req).extra : null;
      // Behind nginx the terminal is nginx's to protect: the page checks that it does.
      return Object.assign({ mode: settings.mode, configured: !!known, authenticated: !!s, proxiedTerminal: !cfg.webRoot },
        proxy ? { signOutUrl: proxy.signOutUrl || null } : {}, no ? { problem: no.code, params: no.params } : {},
        s ? { user: personOf(s).user, role: personOf(s).role, routes: routesFor(personOf(s).role), expires: Math.min(s.expires, s.seen + (s.via ? PROXY_LAPSE_MS : settings.idleMs)) } : {});
    });
    route('POST', '/auth/login', async (req, res) => {
      if (!passwords) throw refuse(404, proxy ? 'the proxy in front signs people in' : 'sign-in is off', 'auth.off');
      return login(req, res);
    });
    route('POST', '/auth/logout', (req, res) => {
      req.resume();
      // Signing out of the proxy is done there: the next request would only sign in again.
      const key = tokenKey(req);
      if (key) { end(key); persist(true); }
      if (enabled) res.setHeader('Set-Cookie', clearCookies());
      return { ok: true };
    });
    // Gated like any other route: the Owner ends everybody's sessions, anybody else their own.
    route('POST', '/auth/logout-all', (req, res) => {
      req.resume();
      const person = req.person && req.person.role !== 'owner' ? req.person.id : null;
      if (person) {
        const mine = [...sessions].filter(([, s]) => s.person === person).map(([key]) => key);
        for (const key of mine) end(key, res);
        persist(true);
      }
      const ended = person ? 1 : endAll(res);
      if (enabled) res.setHeader('Set-Cookie', clearCookies());
      return { ok: true, ended };
    });
    // For nginx's auth_request in front of what this server does not serve (the terminal). ttyd
    // gives a shell to whoever reaches it, so that is the Owner alone: everybody else's
    // terminals go through this server, which decides what they may do there (shared-tty.js).
    route('GET', '/auth/check', (req, res) => {
      res.writeHead(terminalStatus(req), { 'Cache-Control': 'no-store', 'Content-Length': 0 });
      res.end();
    });
    // Who an invitation is for, and taking it: both need its token, which only the link has.
    route('POST', '/auth/invite', async (req, res) => {
      const { found } = await invited(req, res);
      return { user: found.user, role: found.role, reset: found.person !== undefined, expires: found.expires, minPassword: MIN_PASSWORD };
    });
    route('POST', '/auth/accept', acceptInvite);

    // The Owner's (access.js).
    route('GET', '/people', () => {
      credentials();
      return {
        enabled, mode: settings.mode, arrivals: proxy ? proxy.arrivals : null, owner: creds ? { user: creds.user } : null,
        people: enabled ? people.people.map(personView) : [], invites: enabled ? people.invites.filter((i) => i.expires > now()).map(inviteView) : []
      };
    });
    route('POST', '/people/invite', manage(({ user, role, projects, hours }) => {
      try { checkUser(user); } catch (e) { throw People.sorry(e.message, 'people.user'); }
      const { invite, token } = People.invite(stateDir, { user, role, projects: sharedProjects(projects), hours, owner: creds ? creds.user : '', now: now() });
      return { invite: inviteView(invite), token };
    }, 'password'));
    // Another password for somebody: the old one stops at once, and the link lets them choose.
    route('POST', '/people/reset', manage(({ id, hours }) => {
      const { invite, token } = People.reset(stateDir, id, { hours, now: now() });
      return { invite: inviteView(invite), token };
    }, 'password'));
    route('POST', '/people/add', manage(({ user, role, projects }) => {
      try { checkUser(user); } catch (e) { throw People.sorry(e.message, 'people.user'); }
      return personView(People.add(stateDir, { user, role, projects: sharedProjects(projects), owner: proxy.owner, now: now() }));
    }, 'proxy'));
    route('POST', '/people/update', manage(({ id, role, projects }) => personView(People.change(stateDir, id, { role, projects: projects === undefined ? undefined : sharedProjects(projects) }))));
    route('POST', '/people/signout', manage(({ id }) => { People.signOut(stateDir, id); return { ok: true }; }));
    route('POST', '/people/remove', manage(({ id }) => { People.remove(stateDir, id); return { ok: true }; }));
    route('GET', '/people/audit', (req, res, query) => (enabled ? audit.list(stateDir, query.get('limit')) : []));
  }

  function sweep() {
    credentials();
    let ended = false;
    for (const [key, s] of sessions) if (!alive(s)) ended = end(key) || ended;
    if (ended || dirty) persist(ended);
    for (const map of [attempts, userAttempts]) for (const [key, a] of map) if (a.until <= now() && a.last + FORGET_AFTER <= now()) map.delete(key);
  }

  function start() {
    if (!enabled) return;
    if (passwords) creds = readCredentials(stateDir);
    credentials();
    if (passwords) {
      load(SESSIONS_FILE, false);
      load(PEOPLE_SESSIONS_FILE, true);
    }
    // What the other way of signing in left is not good any more, also when it comes back.
    for (const name of passwords ? [PROXY_FILE] : [SESSIONS_FILE, PEOPLE_SESSIONS_FILE]) { try { fs.unlinkSync(P.join(stateDir, name)); } catch (e) { /* none */ } }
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
    ownerOnly,
    // The header that names people, which a previewed program must not see; '' without a proxy.
    identityHeader: proxy ? proxy.header : '',
    terminalStatus,
    routes,
    // Who a session belongs to now, or null: { id, user, role, projects }.
    personOf: (key) => (sessions.has(key) && alive(sessions.get(key)) ? personOf(sessions.get(key)) : null),
    // The session the cookies of a request carry (an upgrade request, which no gate has seen).
    sessionKey,
    // fn(id) -> { name, shareable } | null: the projects that can be shared (app.js).
    provideProjects: (fn) => { projectOf = fn; },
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
  // The file is there while the server runs with GHOSTDEV_AUTH=proxy, and gone with passwords.
  const proxied = readProxyOwner(stateDir);
  if (peopleCli.ACTIONS.includes(action)) return peopleCli.run({ words, flags, stateDir, owner: proxied || readCredentials(stateDir), proxied: !!proxied, checkUser });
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
    if (proxied) return 'what is open here is closed, and paired phones and machines are out. People are signed in at the proxy: end that there.\n';
    return 'every session is signed out.\n';
  }
  if (action === 'status') {
    if (proxied) return `a proxy signs people in (GHOSTDEV_AUTH=proxy); the owner is "${proxied.user}" (${P.join(stateDir, PROXY_FILE)})\n`;
    const current = readCredentials(stateDir);
    return current ? `user "${current.user}", password set ${new Date(current.changed).toISOString()} (${P.join(stateDir, FILE)})\n` : `no password is set in ${stateDir}\n`;
  }
  throw fail('usage: ghostdev auth set-password [--user NAME] [--file PATH] [--state-dir DIR] | logout-all | status | people | invite | add | role | reset | sign-out | revoke | audit');
}

function checkUserFor(fail, user) {
  try { return checkUser(String(user)); } catch (e) { throw fail(e.message); }
}
function parseModeSoft(value) {
  try { return parseMode(value); } catch (e) { return 'off'; }
}

module.exports = {
  createAuth, authConfig, parseMode, setPassword, revokeAll, readCredentials, clientAddress, addressKey, cli,
  COOKIE, SECURE_COOKIE, PROXY_FILE, PROXY_LAPSE_MS, LOCAL_FILE, LOCAL_HEADER, FILE, SESSIONS_FILE, SCRYPT
};
