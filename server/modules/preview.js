'use strict';
/*
 * Preview: open a dev server that was started inside a workspace.
 * GET /preview/ports?ws= lists its ports. With GHOSTDEV_PREVIEW_PORT and GHOSTDEV_PREVIEW_ORIGIN
 * set, a second server proxies /<ws>/<port>/... to them on an origin of its own, and
 * POST /preview/ticket gives the address that lets a browser in, in a tab or (`embed`) in the
 * frame of the app's preview panel. With `pick` that frame's next page gets the element picker
 * (preview/pick.js).
 */
const { createProxy } = require('./preview/proxy');
const { createAccess } = require('./preview/access');
const { readConfig, listen } = require('./preview/listener');
const { createPicks } = require('./preview/pick');

const CACHE_MS = 3000;       // how long a scan is reused; each use checks the listener is the same
const FRESH_MS = 500;        // a port that is not in the list is looked for again after this
const LIST_MS = 1000;
const MAX_OPTIONS = 500;
const MAX_FRAMERS = 8;       // app origins learnt from the panel, besides GHOSTDEV_PUBLIC_ORIGIN
const MAX_PATH = 2048;
const PATH = /^(\/[^?#\s\\]*)(\?[^#\s]*)?$/;
const DOTS = /^(\.|%2e){1,2}$/i;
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

  // The workspace's sessions, each with the pids of its panes.
  async function sessionsOf(id) {
    if (!app.cfg.canLaunch) return new Map();
    const own = new RegExp(`^gw-${id}-[0-9]+$`);
    const sessions = await app.terminal.panePids().catch(() => new Map()); // no answer: nothing runs
    return new Map([...sessions].filter(([name]) => own.test(name)));
  }

  function detect(id, maxAge) {
    const hit = cache.get(id);
    if (hit && Date.now() - hit.at < maxAge) return hit.ports;
    for (const [key, entry] of cache) if (Date.now() - entry.at > cacheMs) cache.delete(key);
    const entry = { at: Date.now(), ports: sessionsOf(id).then((sessions) => app.inspector.listeningPorts(sessions, { exclude: reserved })) };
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
    // A scan approves a listener, not a port number: an older scan counts only while the process
    // it saw still holds the socket it saw. Anything else on that port is looked at afresh.
    const scanned = cache.get(id);
    let found = (await detect(id, cacheMs)).find((p) => p.port === port);
    if (found && scanned === cache.get(id) && !(await app.inspector.sameListener(found).catch(() => false))) {
      found = (await detect(id, 0)).find((p) => p.port === port);
    } else if (!found) {
      found = (await detect(id, FRESH_MS)).find((p) => p.port === port);
    }
    if (!found) {
      throw error(403, 'no process of this workspace is listening on that port', 'preview.notListening', { port }, { notListening: true });
    }
    return { host: found.host, keepPrefix: !!prefixed()[`${id}:${port}`] };
  }

  // Who may show a preview in a frame: the app, at the addresses the configuration names and at
  // those its own panel asked from. Such a request carries X-Ghostdev, which a page of another
  // origin cannot send, so its Origin is an address of the app.
  const framers = new Set();
  for (const text of String(app.cfg.publicOrigin || app.cfg.env.GHOSTDEV_PUBLIC_ORIGIN || '').split(/[\s,]+/).filter(Boolean)) {
    try { framers.add(new URL(text).origin); } catch (e) { /* readConfig has refused it */ }
  }
  const learnt = [];
  function allowFramer(sent) {
    let url = null;
    try { url = new URL(sent); } catch (e) { return; }
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== sent || framers.has(sent) || sent === origin) return;
    framers.add(sent);
    learnt.push(sent);
    if (learnt.length > MAX_FRAMERS) framers.delete(learnt.shift());
  }

  let access = null, listener = null;
  const picks = createPicks({ now: options.now });
  if (serve) {
    access = createAccess({
      secure: serve.origin.protocol === 'https:', now: options.now, ticketMs: options.ticketMs, sessionMs: options.sessionMs,
      // With the built-in sign-in, a preview lasts as long as the session that opened it.
      bound: !!(app.auth && app.auth.enabled), isAlive: (session) => app.auth.isAlive(session)
    });
    const proxy = createProxy({
      resolve, access, origin, frameAncestors: () => [...framers], picks, identityHeader: (app.auth && app.auth.identityHeader) || '',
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
    const { embed, pick, path = '/' } = body;
    if (embed !== undefined && typeof embed !== 'boolean') throw error(400, 'embed must be true or false', 'preview.embed');
    if (pick !== undefined && typeof pick !== 'boolean') throw error(400, 'pick must be true or false', 'preview.pick');
    // The picker talks to the page that frames the preview, so there must be one.
    if (pick && !embed) throw error(400, 'pick is for the embedded preview: send embed too', 'preview.pickEmbed');
    // Where in the previewed program to land; the proxy takes the ticket out again.
    const at = typeof path === 'string' && path.length <= MAX_PATH ? PATH.exec(path) : null;
    // A browser would resolve dot segments, out of the workspace and port the ticket is for.
    if (!at || at[1].split('/').some((part) => DOTS.test(part))) throw error(400, 'path must start with / and have no spaces, dot segments or fragment', 'preview.path');
    await resolve(id, port);
    app.machine.require({ kind: 'preview' }); // lib/guard
    if (embed && req.headers.origin) allowFramer(req.headers.origin);
    // The picker reports to one address only: the app's, as this very request names it.
    const appOrigin = pick && framers.has(req.headers.origin) ? req.headers.origin : null;
    if (pick && !appOrigin) throw error(400, 'the element picker needs the Origin header of the app', 'preview.pickOrigin');
    const session = app.auth ? app.auth.sessionOf(req) : '';
    // A program of this machine with the local token has no session a preview could hang on.
    if (app.auth && app.auth.enabled && !session) throw error(403, 'a preview needs a signed-in browser', 'preview.needsSession');
    const ticket = access.ticket(id, port, { frame: !!embed, session });
    const answer = { url: `${origin}/${id}/${port}${at[1]}${at[2] && at[2].length > 1 ? at[2] + '&' : '?'}gdp_ticket=${ticket}` };
    // `pick` in the answer is what the picker will put in its messages, for the app to compare.
    if (pick) answer.pick = picks.issue(ticket, id, port, appOrigin, Number(ticket.split('.')[0]));
    return answer;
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
