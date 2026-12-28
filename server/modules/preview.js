'use strict';
/*
 * Preview: open a dev server that was started inside a workspace.
 * GET /preview/ports?ws= lists its ports. With GHOSTDEV_PREVIEW_PORT and GHOSTDEV_PREVIEW_ORIGIN
 * set, a second server proxies /<ws>/<port>/... to them on an origin of its own, and
 * POST /preview/ticket gives the address that lets a browser in.
 */
const { listPorts } = require('./preview/ports');
const { createProxy } = require('./preview/proxy');
const { createAccess } = require('./preview/access');
const { readConfig, listen } = require('./preview/listener');

const CACHE_MS = 3000;       // how long a detected port stays allowed without looking again
const FRESH_MS = 500;        // a port that is not in the list is looked for again after this
const LIST_MS = 1000;
const MAX_OPTIONS = 500;
const WS_ID = /^[a-z0-9]{8}$/;

// options (tests): headerTimeout, idleTimeout, cacheMs, maxSockets, now, ticketMs, sessionMs.
exports.register = (app, options = {}) => {
  const config = readConfig(app.cfg);
  if (config && config.error) console.error(`[preview] proxy off: ${config.error}`);
  const serve = config && !config.error ? config : null;
  const origin = serve && serve.origin.origin;
  const cacheMs = options.cacheMs === undefined ? CACHE_MS : options.cacheMs;
  const cache = new Map(); // workspace id -> { at, ports: Promise }
  const reserved = [app.cfg.port, serve && serve.port].filter(Boolean); // never previewed

  // The pids of the panes of the workspace's sessions.
  async function panePids(id) {
    if (!app.cfg.canLaunch) return [];
    const { stdout, code } = await app.exec('tmux', ['-u', 'list-panes', '-a', '-F', '#{session_name}|#{pane_pid}'], { timeout: 5000 });
    if (code !== 0) return []; // no tmux server: nothing runs
    const own = new RegExp(`^gw-${id}-[0-9]+$`);
    return stdout.split('\n').map((line) => line.split('|')).filter(([name]) => own.test(name)).map(([, pid]) => Number(pid));
  }

  function detect(id, maxAge) {
    const hit = cache.get(id);
    if (hit && Date.now() - hit.at < maxAge) return hit.ports;
    for (const [key, entry] of cache) if (Date.now() - entry.at > cacheMs) cache.delete(key);
    const entry = { at: Date.now(), ports: panePids(id).then((pids) => listPorts(pids, { exclude: reserved })) };
    cache.set(id, entry);
    entry.ports.catch(() => { if (cache.get(id) === entry) cache.delete(id); });
    return entry.ports;
  }

  const prefixed = () => app.store.get('keepPrefix') || {};
  // `code` and `params` are for translation; the message is the English fallback.
  const error = (status, message, code, params = {}, flags = {}) => new app.HttpError(status, message, Object.assign({ code, params }, flags));

  function workspace(id) {
    if (typeof id !== 'string' || !id) throw error(400, 'ws is required', 'preview.wsRequired');
    const ws = WS_ID.test(id) ? app.workspaces.get(id) : null;
    if (!ws) throw error(404, 'no such workspace', 'preview.noWorkspace');
    return ws;
  }

  function portNumber(port) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw error(400, 'port must be a number from 1024 to 65535', 'preview.port', { min: 1024, max: 65535 });
    }
    return port;
  }

  // The single gate of the proxy: only a port this workspace is listening on right now.
  async function resolve(id, port) {
    const ws = workspace(id);
    if (ws.status === 'archived') throw error(403, 'the workspace is archived', 'preview.archived');
    if (port < 1024 || reserved.includes(port)) throw error(403, 'this port cannot be previewed', 'preview.portForbidden', { port });
    let found = (await detect(id, cacheMs)).find((p) => p.port === port);
    if (!found) found = (await detect(id, FRESH_MS)).find((p) => p.port === port);
    if (!found) {
      throw error(403, 'no process of this workspace is listening on that port', 'preview.notListening', { port }, { notListening: true });
    }
    return { host: found.host, keepPrefix: !!prefixed()[`${id}:${port}`] };
  }

  let access = null, listener = null;
  if (serve) {
    access = createAccess({
      secure: serve.origin.protocol === 'https:', now: options.now, ticketMs: options.ticketMs, sessionMs: options.sessionMs
    });
    const proxy = createProxy({
      resolve, access, origin,
      headerTimeout: Number(app.cfg.env.GHOSTDEV_PREVIEW_TIMEOUT_MS) || options.headerTimeout,
      idleTimeout: options.idleTimeout, maxSockets: options.maxSockets
    });
    listener = listen(proxy, serve);
    app.events.on('shutdown', () => listener.close());
  }
  const serving = () => !!listener && listener.listening();

  app.route('GET', '/preview/ports', async (req, res, query) => {
    const { id } = workspace(query.get('ws'));
    const keep = prefixed();
    const ports = await detect(id, LIST_MS);
    const proxy = serving();
    return {
      ws: id,
      proxy,
      ports: ports.map(({ port, pid, command, address }) => ({
        port, pid, command, address,
        url: proxy ? `${origin}/${id}/${port}/` : null,
        keepPrefix: !!keep[`${id}:${port}`]
      }))
    };
  });

  // An address that works once, for a minute, and leaves the browser allowed in.
  app.route('POST', '/preview/ticket', async (req) => {
    const body = await app.readJson(req);
    const { id } = workspace(body.ws);
    const port = portNumber(body.port);
    if (!serving()) throw error(409, 'the preview proxy is off', 'preview.off', {}, { proxy: false });
    // The app asking from the preview origin would mean the two are one and the same.
    if (req.headers.origin === origin) {
      throw error(409, 'GHOSTDEV_PREVIEW_ORIGIN is the origin of the app itself; previews need a different one',
        'preview.sameOrigin', {}, { proxy: false, sameOrigin: true });
    }
    await resolve(id, port);
    return { url: `${origin}/${id}/${port}/?gdp_ticket=${access.ticket(id, port)}` };
  });

  // keepPrefix: forward the whole path, for apps started with /<ws>/<port>/ as their base path.
  app.route('POST', '/preview/options', async (req) => {
    const body = await app.readJson(req);
    const { id } = workspace(body.ws);
    const port = portNumber(body.port);
    const { keepPrefix } = body;
    if (typeof keepPrefix !== 'boolean') throw error(400, 'keepPrefix must be true or false', 'preview.keepPrefix');
    app.store.update('keepPrefix', (all = {}) => {
      delete all[`${id}:${port}`];
      if (keepPrefix) all[`${id}:${port}`] = true;
      for (const key of Object.keys(all).slice(0, -MAX_OPTIONS)) delete all[key];
      return all;
    });
    return { ws: id, port, keepPrefix };
  });

  app.events.on('workspace-removed', ({ id } = {}) => {
    cache.delete(id);
    const all = prefixed();
    const stale = Object.keys(all).filter((key) => key.startsWith(`${id}:`));
    if (!stale.length) return;
    for (const key of stale) delete all[key];
    app.store.set('keepPrefix', all);
  });

  return {
    ready: listener ? listener.ready : Promise.resolve(false),
    serving,
    resolve,
    close: () => { if (listener) listener.close(); }
  };
};
