'use strict';
/*
 * What both ends of a pair of machines agree on (docs/adr/0003-machines.md). "Home" is the
 * ghostdev the user has open; a "machine" is another one that let it in.
 */
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');

// Raised when an old end could misread a new one. Each end says the oldest it still speaks.
const PROTOCOL = 1, OLDEST = 1;
const TOKEN_HEADER = 'x-ghostdev-machine';
const MARK = 'x-ghostdev-peer'; // on every answer of a machine: tells it from a login page

// The only parts of the API another machine reaches, by first segment. A list of what is let
// through, so a module added later is out until somebody decides otherwise. Above all not here:
// /machines and /peer (a machine must not lead to a third one), /auth, /relay and /accounts.
const SHARED = new Set(['sessions', 'workspaces', 'projects', 'notices', 'events', 'stats', 'shells', 'git', 'chat', 'checks', 'checkpoints', 'timeline', 'harness', 'pastes', 'drops', 'agents']);
const AGENTS = new Set(['/agents', '/agents/models']); // which there are; not what they run
const EVENTS = new Set(['sessions', 'workspace', 'workspace-removed', 'project', 'project-removed', 'notice', 'git', 'chat', 'check-run', 'checks', 'checkpoint', 'timeline', 'harness', 'drops']);

// No route has anything but these characters, so nothing is decoded and nothing can be spelled
// in a way that two servers read differently.
function sharedPath(path) {
  if (typeof path !== 'string' || path.length > 200 || !/^(\/[a-z0-9][a-z0-9-]*)+$/.test(path)) return false;
  const first = path.split('/')[1];
  return SHARED.has(first) && (first !== 'agents' || AGENTS.has(path));
}

// What a request takes along, and what comes back. The rest stays: cookies, identities,
// forwarding headers one way; cookies, policies and redirects the other.
const REQUEST_HEADERS = ['accept', 'accept-language', 'content-type', 'content-length', 'range', 'if-range', 'if-none-match', 'if-modified-since'];
const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'etag', 'last-modified', 'cache-control', 'retry-after'];
const pick = (headers, names) => Object.fromEntries(names.filter((n) => headers[n] !== undefined).map((n) => [n, headers[n]]));

// Server-sent events out of a stream of bytes: feed(chunk) calls onEvent(type, text of data).
// Throws when one event is larger than `max`.
function eventReader(onEvent, max = 8 * 1024 * 1024) {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  return (chunk) => {
    rest += decoder.write(chunk);
    for (let end; (end = rest.indexOf('\n\n')) >= 0;) {
      const block = rest.slice(0, end);
      rest = rest.slice(end + 2);
      let type = '', data = null;
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) type = line.slice(7);
        else if (line.startsWith('data: ')) data = data === null ? line.slice(6) : `${data}\n${line.slice(6)}`;
      }
      if (type && data !== null) onEvent(type, data);
    }
    if (rest.length > max) throw new Error('event too large');
  };
}

// Two websockets as one: messages both ways, waiting for the slower end, and one close.
const HIGH = 1024 * 1024;
const PING_MS = 25 * 1000, SILENT_MS = 70 * 1000;
// The page (web/term/term.js) asks whether its connection still carries anything, which no
// websocket ping tells it: this byte alone, sent back from here. No message for a terminal is
// like it: those begin with their type, "0" to "2", or are the JSON of the size.
const isEcho = (data) => data.length === 1 && (typeof data === 'string' ? data : String.fromCharCode(data[0])) === '?';
// `a` is the end nearer to the page.
function join(a, b, { first = null } = {}) {
  const forward = (from, to, change) => from.on('message', (data) => {
    if (from === a && isEcho(data)) { a.send(data); return; }
    if (change) { data = change(data); change = null; }
    to.send(data);
    if (to.buffered <= HIGH) return;
    from.pause();
    to.socket.once('drain', () => from.resume());
  });
  forward(a, b, first);
  forward(b, a);
  // Codes that only say "it was cut" cannot be sent on; the page reconnects after any of them.
  const passOn = (to) => (code, reason) => to.close(code === 1000 || (code >= 3000 && code < 5000) ? code : 1001, reason);
  a.on('close', passOn(b));
  b.on('close', passOn(a));
  for (const conn of [a, b]) keepAlive(conn);
}
// Proxies drop a quiet connection, and a machine that lost its power never says goodbye.
function keepAlive(conn) {
  let heard = Date.now();
  const alive = () => { heard = Date.now(); };
  conn.on('pong', alive);
  conn.on('message', alive);
  const timer = setInterval(() => { if (Date.now() - heard > SILENT_MS) conn.destroy(); else conn.ping(); }, PING_MS);
  timer.unref();
  conn.on('close', () => clearInterval(timer));
}

const sha = (text) => crypto.createHash('sha256').update(String(text)).digest();
const sameText = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const cleanName = (name, fallback) => (typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim() : '').slice(0, 40).trim() || fallback;

module.exports = { PROTOCOL, OLDEST, TOKEN_HEADER, MARK, EVENTS, sharedPath, REQUEST_HEADERS, RESPONSE_HEADERS, pick, eventReader, join, isEcho, sha, sameText, cleanName };
