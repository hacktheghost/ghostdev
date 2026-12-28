'use strict';
// In-process publish/subscribe, fanned out to Server-Sent Events clients.
const { HttpError } = require('./http');
const { logLimited } = require('./util');

const TYPE_RE = /^[a-z][a-z0-9-]*$/;

function createEvents({ maxClients = 64, maxBuffer = 1 << 20, heartbeat = 20000 } = {}) {
  const listeners = new Map(); // type -> Set of functions
  const clients = new Set();
  let beat = null;

  function on(type, fn) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
    return () => listeners.get(type).delete(fn);
  }

  // A client that stops reading is dropped instead of buffering for it without limit.
  function send(res, frame) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > maxBuffer) return res.destroy();
    res.write(frame);
  }
  const frameOf = (type, payload) => `event: ${type}\ndata: ${JSON.stringify(payload === undefined ? null : payload)}\n\n`;

  function emit(type, payload) {
    if (!TYPE_RE.test(type)) throw new Error(`invalid event type ${type}`);
    const fail = (e) => logLimited(`listener:${type}`, e);
    for (const fn of listeners.get(type) || []) {
      try { Promise.resolve(fn(payload)).catch(fail); } catch (e) { fail(e); }
    }
    if (!clients.size) return;
    const frame = frameOf(type, payload);
    for (const res of clients) send(res, frame);
  }

  function release(res) {
    clients.delete(res);
    if (!clients.size) { clearInterval(beat); beat = null; }
  }

  // Turn a request into an event stream, starting with `initial` ([type, payload] pairs).
  function attach(req, res, initial = []) {
    if (res.destroyed) return; // gave up while the initial data was being gathered
    if (clients.size >= maxClients) throw new HttpError(503, 'too many event streams', { code: 'request.tooManyStreams', params: {} });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') return res.end();
    req.socket.setNoDelay(true);
    res.on('close', () => release(res));
    clients.add(res);
    if (!beat) beat = setInterval(() => { for (const c of clients) send(c, ': ping\n\n'); }, heartbeat).unref();
    send(res, 'retry: 3000\n\n');
    for (const [type, payload] of initial) send(res, frameOf(type, payload));
  }

  function close() {
    for (const res of clients) res.end();
    clients.clear();
    clearInterval(beat);
    beat = null;
  }

  return { emit, on, attach, close, clientCount: () => clients.size };
}

module.exports = { createEvents };
