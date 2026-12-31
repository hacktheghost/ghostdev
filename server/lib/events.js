'use strict';
// In-process publish/subscribe, fanned out to Server-Sent Events clients.
const { HttpError } = require('./http');
const { logLimited } = require('./util');

const TYPE_RE = /^[a-z][a-z0-9-]*$/;

function createEvents({ maxClients = 64, maxBuffer = 1 << 20, heartbeat = 20000 } = {}) {
  const listeners = new Map(); // type -> Set of functions
  const clients = new Map(); // response -> { view, held }, see attach()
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
    let frame = null;
    for (const [res, { view, held }] of clients) {
      if (held) held.push([type, payload]);
      else if (view) sendSeen(res, view, type, payload);
      else send(res, frame || (frame = frameOf(type, payload)));
    }
  }

  // What a view leaves out (undefined), or fails on, is not sent.
  function sendSeen(res, view, type, payload) {
    let seen;
    try { seen = view(type, payload); } catch (e) { logLimited(`view:${type}`, e); }
    if (seen !== undefined) send(res, frameOf(type, seen));
  }

  function release(res) {
    clients.delete(res);
    if (!clients.size) { clearInterval(beat); beat = null; }
  }

  // Turn a request into an event stream, starting with what `gather` answers: [type, payload]
  // pairs. The client counts from the start, and what is emitted while its first data is being
  // gathered follows that data: nothing falls between the two. A payload given as a function
  // is read when it is sent, so what was held of its type is older, and left out.
  // `view`: what of each event this reader gets (lib/access.js), or null for all.
  async function attach(req, res, gather = () => [], view = null) {
    if (res.destroyed) return;
    if (clients.size >= maxClients) throw new HttpError(503, 'too many event streams', { code: 'request.tooManyStreams', params: {} });
    const client = { view, held: [] };
    clients.set(res, client);
    res.on('close', () => release(res));
    let first, later;
    try {
      const initial = await gather();
      if (!clients.has(res)) return; // gave up meanwhile, or the server is closing
      const read = new Set(initial.filter(([, payload]) => typeof payload === 'function').map(([type]) => type));
      first = initial.map(([type, payload]) => [type, read.has(type) ? payload() : payload]);
      later = client.held.filter(([type]) => !read.has(type));
    } catch (e) { release(res); throw e; }
    client.held = null;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') { release(res); return res.end(); }
    req.socket.setNoDelay(true);
    if (!beat) beat = setInterval(() => { for (const [c, { held }] of clients) if (!held) send(c, ': ping\n\n'); }, heartbeat).unref();
    send(res, 'retry: 3000\n\n');
    for (const [type, payload] of [...first, ...later]) { if (view) sendSeen(res, view, type, payload); else send(res, frameOf(type, payload)); }
  }

  function close() {
    for (const res of clients.keys()) res.end();
    clients.clear();
    clearInterval(beat);
    beat = null;
  }

  return { emit, on, attach, close, clientCount: () => clients.size };
}

module.exports = { createEvents };
