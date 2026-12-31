'use strict';
// Websocket upgrades on this server's own port, for modules (app.server.onUpgrade). Nothing
// listens for them until a module asks: without a handler Node treats an upgrade request as a
// plain one, and the router answers it.
const { refuse } = require('../modules/relay/ws');

function createUpgrades() {
  const handlers = new Map(); // path, as the router names it -> fn(req, socket, head, query)
  let server = null, gateway = null, listening = false;

  function listener(req, socket, head) {
    socket.on('error', () => {});
    const q = req.url.indexOf('?');
    let path = q < 0 ? req.url : req.url.slice(0, q);
    // The gateway serves the API below /api and checks who asks; behind nginx the prefix is gone.
    if (gateway) {
      const foreign = gateway.foreign(req);
      if (foreign) { refuse(socket, foreign.status, foreign.message); return; }
      path = path.startsWith('/api/') ? path.slice(4) : '';
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') { refuse(socket, 403, 'cross-site request refused'); return; }
    const handler = handlers.get(path);
    if (!handler) { refuse(socket, 404, 'not found'); return; }
    Promise.resolve().then(() => handler(req, socket, head, new URLSearchParams(q < 0 ? '' : req.url.slice(q + 1))))
      .catch((e) => {
        if (!e.status) console.error(`[upgrade] ${path}: ${e.stack || e}`);
        refuse(socket, e.status || 500, e.status ? e.message : 'internal error');
      });
  }

  function sync() {
    const wanted = !!server && handlers.size > 0;
    if (wanted === listening) return;
    listening = wanted;
    if (wanted) server.on('upgrade', listener); else server.removeListener('upgrade', listener);
  }

  return {
    attach(httpServer, front) { server = httpServer; gateway = front; sync(); },
    // A handler takes the socket over (accept) or throws an HttpError. Returns what removes it.
    on(path, handler) {
      if (handlers.has(path)) throw new Error(`upgrade already registered: ${path}`);
      handlers.set(path, handler);
      sync();
      return () => { if (handlers.get(path) === handler) { handlers.delete(path); sync(); } };
    }
  };
}

module.exports = { createUpgrades };
