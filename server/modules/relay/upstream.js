'use strict';
/*
 * What a paired phone can reach: the interface, its API and its terminals, on the address of
 * this machine that serves them (nginx or the gateway). Requests are made here, one per stream,
 * with this server's own credentials; none of them is ever sent to the phone.
 */
const http = require('http');
const { connect } = require('./ws');

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH']);
// Everything else a phone sends is dropped: no cookies, no identity, no forwarding headers.
const REQUEST_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'content-length', 'range', 'if-range', 'if-none-match', 'if-modified-since', 'cache-control', 'last-event-id', 'x-ghostdev']);
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'www-authenticate', 'set-cookie', 'strict-transport-security',
  'alt-svc', 'clear-site-data', 'service-worker-allowed', 'server', 'date']);
const MARK = 'x-ghostdev-relay'; // says to our own routes that a phone is asking (relay.js)
const MAX_PATH = 8192, MAX_WS_MESSAGE = 4 * 1024 * 1024;

// The path as every server behind would understand it; null when it cannot be told.
function normalPath(pathname) {
  let text;
  try { text = decodeURIComponent(pathname); } catch (e) { return null; }
  if (/[\\\0]/.test(text)) return null;
  const parts = text.split('/').filter((p) => p && p !== '.');
  return parts.includes('..') ? null : '/' + parts.join('/');
}
// Routes for agents, hooks and the window of the desktop app: with secrets of their own, and
// no business of a phone.
function allowedPath(pathname) {
  const path = normalPath(pathname);
  return path !== null && !/^\/(api\/)?(agent|hooks)(\/|$)/i.test(path) && !/^\/api\/local(\/|$)/i.test(path);
}

/**
 * createUpstream({ mux, target, credentials, logout }) -> onStream(stream, head, session).
 * target() -> { origin, wsPort } or null while the server is starting. credentials(session) ->
 * headers that let the request in. logout(session): the phone signed out.
 */
function createUpstream({ mux, target, credentials, logout }) {
  const { MESSAGE_END, TEXT } = mux;

  function headersFor(session, given) {
    const headers = {};
    for (const pair of Array.isArray(given) ? given.slice(0, 64) : []) {
      if (!Array.isArray(pair)) continue;
      const name = String(pair[0]).toLowerCase(), value = String(pair[1]);
      if (REQUEST_HEADERS.has(name) && value.length <= 4096 && !/[^\t\x20-\x7e\x80-\xff]/.test(value)) headers[name] = value;
    }
    return Object.assign(headers, credentials(session), { [MARK]: session.device.id });
  }

  function resolve(path) {
    const to = target();
    if (!to || typeof path !== 'string' || path.length > MAX_PATH || path[0] !== '/' || path[1] === '/' || path[1] === '\\') return null;
    let url;
    try { url = new URL(path, to.origin); } catch (e) { return null; }
    return url.origin === to.origin && allowedPath(url.pathname) ? url : null;
  }

  function answer(stream, status, body) {
    const bytes = Buffer.from(JSON.stringify(body));
    stream.head({ s: status, h: [['content-type', 'application/json'], ['cache-control', 'no-store'], ['content-length', String(bytes.length)]] });
    stream.write(bytes);
    stream.end();
  }

  function request(stream, head, session) {
    const url = resolve(head.p);
    stream.ondata = (bytes) => stream.consumed(bytes.length); // until there is somebody to take it
    if (!url || !METHODS.has(head.m)) { answer(stream, 404, { error: 'not found', code: 'request.notFound', params: {} }); return; }
    if (head.m === 'POST' && normalPath(url.pathname) === '/api/auth/logout') {
      // Signing out on a phone gives up what lets it in: the pairing.
      answer(stream, 200, { ok: true });
      setTimeout(() => logout(session), 250).unref();
      return;
    }
    let req;
    try {
      req = http.request({ host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || 80, method: head.m, path: url.pathname + url.search, agent: false,
        headers: Object.assign(headersFor(session, head.h), { host: url.host, 'accept-encoding': 'identity' }) });
    } catch (e) { answer(stream, 400, { error: 'invalid request', code: 'request.invalid', params: {} }); return; }
    let answered = false;
    req.on('error', () => {
      if (answered) stream.reset('upstream');
      else { answered = true; answer(stream, 502, { error: 'the server is not answering', code: 'relay.upstream', params: {} }); }
    });
    req.on('response', (res) => {
      if (answered) { res.destroy(); return; }
      answered = true;
      const headers = [];
      for (const [name, value] of Object.entries(res.headers)) if (!DROP_RESPONSE.has(name)) headers.push([name, String(value)]);
      stream.head({ s: res.statusCode, h: headers });
      stream.ondrain = () => res.resume();
      res.on('data', (chunk) => { if (!stream.write(chunk)) res.pause(); });
      res.on('end', () => stream.end());
      res.on('error', () => stream.reset('upstream'));
      res.on('close', () => { if (!res.complete) stream.reset('upstream'); });
    });
    const waiting = []; // sizes of what the socket has not taken yet
    req.on('drain', () => { for (const n of waiting.splice(0)) stream.consumed(n); });
    stream.ondata = (bytes) => {
      if (req.destroyed || req.writableEnded) { stream.consumed(bytes.length); return; }
      if (req.write(bytes)) stream.consumed(bytes.length); else waiting.push(bytes.length);
    };
    stream.onend = () => req.end();
    stream.onreset = () => req.destroy();
  }

  // Terminals: ttyd's websocket below /tty, or the one of the session host, which listens on a
  // loopback port of its own and takes a ticket.
  function socketUrl(text) {
    const to = target();
    if (!to || typeof text !== 'string' || text.length > MAX_PATH) return null;
    if (text[0] === '/') {
      const url = resolve(text);
      return url && normalPath(url.pathname).startsWith('/tty/') ? url.href.replace(/^http/, 'ws') : null;
    }
    let url;
    try { url = new URL(text); } catch (e) { return null; }
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
    return url.protocol === 'ws:' && loopback && to.wsPort && Number(url.port) === to.wsPort && !url.username ? url.href : null;
  }

  function socket(stream, head, session) {
    const url = socketUrl(head.u);
    if (!url) { stream.reset('refused'); return; }
    const protocols = (Array.isArray(head.pr) ? head.pr : []).map(String).filter((p) => /^[\w.-]{1,64}$/.test(p)).slice(0, 4);
    const early = [];
    let conn = null, gone = false, parts = [], size = 0;
    const deliver = (bytes, flags) => {
      parts.push(Buffer.from(bytes));
      size += bytes.length;
      stream.consumed(bytes.length);
      if (size > MAX_WS_MESSAGE) { stream.reset('too-big'); conn.destroy(); return; }
      if (!(flags & MESSAGE_END)) return;
      const whole = Buffer.concat(parts);
      parts = [];
      size = 0;
      conn.send(flags & TEXT ? whole.toString('utf8') : whole);
    };
    stream.ondata = (bytes, flags) => { if (conn) deliver(bytes, flags); else early.push([Buffer.from(bytes), flags]); };
    const hang = (code, reason) => { gone = true; if (conn) conn.close(code, reason); };
    stream.onend = (info) => { const code = Number(info.code); hang(code === 1000 || (code >= 3000 && code < 5000) ? code : 1000, String(info.reason || '')); stream.end({ code: 1000 }); };
    stream.onreset = () => hang(1001, '');
    connect(url, { protocols, maxMessage: MAX_WS_MESSAGE, headers: Object.assign(headersFor(session, []), { origin: target().origin }) }).then((opened) => {
      if (gone) { opened.close(1000); return; }
      conn = opened;
      stream.head({ ok: true, pr: opened.protocol });
      stream.ondrain = () => opened.resume();
      opened.on('message', (data) => {
        const text = typeof data === 'string';
        if (!stream.write(text ? Buffer.from(data) : data, MESSAGE_END | (text ? TEXT : 0))) opened.pause();
      });
      opened.on('close', (code, reason) => stream.end({ code, reason }));
      for (const [bytes, flags] of early.splice(0)) deliver(bytes, flags);
    }, () => stream.reset('refused'));
  }

  return (stream, head, session) => {
    if (head.k === 'http') request(stream, head, session);
    else if (head.k === 'ws') socket(stream, head, session);
    else stream.reset('unknown');
  };
}

module.exports = { createUpstream, allowedPath, normalPath, MARK };
