'use strict';
// TerminalBackend over the Rust session host (desktop/host/README.md, docs/desktop-plan.md T3.6).
// Connects to the host's control socket (or Windows named pipe), speaks the 4-byte length-prefixed
// JSON protocol, reconnects with backoff, caches list() for 1 s and invalidates on host events.
const fs = require('fs');
const net = require('net');
const os = require('os');
const P = require('path');
const { HttpError } = require('./http');
const { cached, logLimited } = require('./util');
const { SEND_KEYS, checkName } = require('./terminal');
const { createShellRegistry, interactiveArgv, shellEnv, initEnabled } = require('./shells');

const PROTOCOL = 1;
const MAX_FRAME = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_RECONNECT_BASE_MS = 200;
const DEFAULT_RECONNECT_MAX_MS = 5000;

function unavailable(message = 'terminal host unavailable') {
  return new HttpError(500, message, { code: 'session.backendUnavailable', params: {} });
}

function mapError(err) {
  const code = err && err.code;
  const message = (err && err.message) || 'host error';
  switch (code) {
    case 'not_found':
      return new HttpError(404, 'no such session', { code: 'session.notFound', params: {} });
    case 'exists':
      return new HttpError(409, 'session already exists', { code: 'session.exists', params: {} });
    case 'bad_name':
      return new HttpError(400, 'invalid session name', { code: 'session.badName', params: {} });
    case 'bad_request':
      return new HttpError(400, message);
    case 'unauthorized':
    case 'incompatible':
      return unavailable(message);
    case 'spawn_failed':
      return new HttpError(500, `could not start the session: ${message}`, { code: 'session.startFailed', params: { detail: message } });
    case 'internal':
    default:
      return new HttpError(500, message);
  }
}

function checkText(text) {
  if (typeof text !== 'string' || text.length > 4096 || text.includes('\0')) {
    throw new HttpError(400, 'invalid text', { code: 'session.badText', params: {} });
  }
}

function checkKeys(keys) {
  if (!Array.isArray(keys) || keys.length > 64 || !keys.every((k) => SEND_KEYS.has(k))) {
    throw new HttpError(400, 'key not allowed', { code: 'session.badKey', params: {} });
  }
}

function createHostDriver(cfg = {}, options = {}) {
  const env = (cfg && cfg.env) || {};
  const configuredEndpoint = options.endpoint !== undefined ? options.endpoint : env.GHOSTDEV_HOST_ENDPOINT;
  const configuredToken = options.token !== undefined ? options.token : env.GHOSTDEV_HOST_TOKEN;
  const tokenFile = options.tokenFile !== undefined
    ? options.tokenFile
    : (env.GHOSTDEV_HOST_TOKEN_FILE || (cfg && cfg.stateDir ? P.join(cfg.stateDir, 'host.json') : ''));
  const timeoutMs = options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const reconnectBaseMs = options.reconnectBaseMs > 0 ? options.reconnectBaseMs : DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnectMaxMs > 0 ? options.reconnectMaxMs : DEFAULT_RECONNECT_MAX_MS;
  const protocol = options.protocol !== undefined ? options.protocol : PROTOCOL;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
  const defaultsOption = options.defaults;
  const shellRegistry = createShellRegistry({ env, stateDir: cfg && cfg.stateDir });

  let state = 'disconnected'; // 'connecting' | 'ready' | 'disconnected' | 'closed'
  let socket = null;
  let connecting = null;
  let reconnectTimer = null;
  let backoff = reconnectBaseMs;
  let nextId = 1;
  let wsPort = 0;
  const pending = new Map(); // id -> { resolve, reject, timer }

  function readTarget() {
    let endpoint = configuredEndpoint || '';
    let token = configuredToken || '';
    if ((!endpoint || !token) && tokenFile) {
      let raw;
      try { raw = fs.readFileSync(tokenFile, 'utf8').trim(); }
      catch (e) { return null; }
      if (!raw) return null;
      try {
        const info = JSON.parse(raw);
        if (info && typeof info === 'object') {
          if (!endpoint && typeof info.endpoint === 'string') endpoint = info.endpoint;
          if (!token && typeof info.token === 'string') token = info.token;
        } else if (!token) {
          token = raw;
        }
      } catch (e) {
        if (!token) token = raw;
      }
    }
    if (!endpoint || !token) return null;
    return { endpoint, token };
  }

  async function buildDefaults() {
    if (typeof defaultsOption === 'function') return defaultsOption();
    if (defaultsOption && typeof defaultsOption === 'object') return defaultsOption;
    const { shells, default: chosen } = await shellRegistry();
    const init = initEnabled(env);
    // Which ghostdev this is, for the command typed there (start-here.js).
    const ownEnv = (sh) => Object.assign(shellEnv(sh), cfg && cfg.stateDir ? { GHOSTDEV_STATE_DIR: cfg.stateDir } : {});
    const shellMap = {};
    for (const sh of shells) {
      shellMap[sh.id] = { argv: interactiveArgv(sh, { init }), env: ownEnv(sh) };
    }
    const payload = {
      shellArgv: interactiveArgv(chosen, { init }),
      shellEnv: ownEnv(chosen),
      preferences: {},
      shells: shellMap
    };
    if (cfg && cfg.filesRoot) payload.cwd = cfg.filesRoot;
    return payload;
  }

  function failPending(err) {
    for (const waiting of pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(err);
    }
    pending.clear();
  }

  function clearReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (state === 'closed' || reconnectTimer) return;
    const delay = backoff;
    backoff = Math.min(reconnectMaxMs, backoff * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      startConnect();
    }, delay);
    if (reconnectTimer.unref) reconnectTimer.unref();
  }

  function rawCall(sock, m, p = {}, ms = timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!sock || sock.destroyed) return reject(unavailable());
      const id = nextId++;
      const body = Buffer.from(JSON.stringify({ id, m, p }), 'utf8');
      if (body.length > MAX_FRAME) return reject(new HttpError(400, 'request too large'));
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length, 0);
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        reject(unavailable('host request timed out'));
      }, ms);
      pending.set(id, { resolve, reject, timer });
      try {
        sock.write(Buffer.concat([head, body]));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(unavailable());
      }
    });
  }

  function attachSocket(sock) {
    let buffer = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      if (socket !== sock) return;
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (length > MAX_FRAME) {
          sock.destroy(new Error('frame too long'));
          return;
        }
        if (buffer.length < 4 + length) return;
        const end = 4 + length;
        let message;
        try {
          message = JSON.parse(buffer.subarray(4, end).toString('utf8'));
          if (!message || typeof message !== 'object') throw new Error('invalid frame');
        } catch (e) {
          sock.destroy(e);
          return;
        }
        buffer = buffer.length === end ? Buffer.alloc(0) : buffer.subarray(end);
        if (typeof message.ev === 'string') {
          if (message.ev === 'changed' || message.ev === 'exit') list.invalidate();
          if (onEvent) onEvent(message.ev, message.p);
          continue;
        }
        const waiting = pending.get(message.id);
        if (!waiting) continue;
        clearTimeout(waiting.timer);
        pending.delete(message.id);
        if (message.ok) {
          waiting.resolve(message.r);
        } else {
          const code = message.e && message.e.code;
          if (code === 'unauthorized' || code === 'incompatible') {
            logLimited('host', new Error(`${code}: ${(message.e && message.e.message) || ''}`));
            if (!sock.destroyed) sock.destroy();
          }
          waiting.reject(mapError(message.e));
        }
      }
    });
    sock.on('error', (err) => logLimited('host', err));
    sock.on('close', () => {
      if (socket !== sock) return;
      socket = null;
      failPending(unavailable('terminal host disconnected'));
      if (state === 'ready') {
        state = 'disconnected';
        list.invalidate();
        scheduleReconnect();
      }
    });
  }

  async function doConnect() {
    let sock = null;
    try {
      const target = readTarget();
      if (!target) throw new Error('host endpoint or token not available');
      sock = net.connect(target.endpoint);
      socket = sock;
      attachSocket(sock);

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error('host connect timed out')); }, timeoutMs);
        const onConnect = () => { cleanup(); resolve(); };
        const onError = (err) => { cleanup(); reject(err); };
        const onClose = () => { cleanup(); reject(new Error('host connection closed')); };
        function cleanup() {
          clearTimeout(timer);
          sock.off('connect', onConnect);
          sock.off('error', onError);
          sock.off('close', onClose);
        }
        sock.on('connect', onConnect);
        sock.on('error', onError);
        sock.on('close', onClose);
      });

      if (state === 'closed' || socket !== sock) throw new Error('host connection closed');
      const helloRes = await rawCall(sock, 'hello', { token: target.token, protocol }, Math.min(timeoutMs, 5000));
      wsPort = helloRes && typeof helloRes.wsPort === 'number' ? helloRes.wsPort : 0;

      const defaults = await buildDefaults();
      if (state === 'closed' || socket !== sock) throw new Error('host connection closed');
      await rawCall(sock, 'setDefaults', defaults, timeoutMs);
      if (state === 'closed' || socket !== sock) throw new Error('host connection closed');

      state = 'ready';
      backoff = reconnectBaseMs;
    } catch (err) {
      if (sock && !sock.destroyed) sock.destroy();
      if (socket === sock) {
        socket = null;
        failPending(unavailable());
      }
      if (state !== 'closed') {
        logLimited('host', err);
        state = 'disconnected';
        scheduleReconnect();
      }
    }
  }

  function startConnect() {
    if (state === 'closed' || connecting) return;
    clearReconnect();
    state = 'connecting';
    connecting = doConnect().finally(() => { connecting = null; });
  }

  async function ensureReady() {
    if (state === 'ready') return;
    if (state === 'connecting' && connecting) await connecting;
    if (state !== 'ready') throw unavailable();
  }

  async function call(m, p = {}) {
    await ensureReady();
    if (state !== 'ready' || !socket || socket.destroyed) throw unavailable();
    return rawCall(socket, m, p, timeoutMs);
  }

  const list = cached(1000, async () => {
    const res = await call('list');
    return (res && res.sessions) || [];
  });

  async function has(name) {
    checkName(name);
    return Boolean((await call('has', { name })).exists);
  }

  async function newSession(name, argv, { cwd, env: extraEnv = {} } = {}) {
    checkName(name);
    if (!Array.isArray(argv) || argv.length < 2) throw new Error('a command needs at least two arguments to skip the shell');
    const res = await call('create', { name, argv, cwd: cwd || os.homedir(), env: extraEnv });
    list.invalidate();
    return res.pane;
  }

  // The default shell, as attaching to a new name starts it, in the folder `cwd`.
  async function newShell(name, { cwd }) {
    checkName(name);
    const { shellArgv, shellEnv: own } = await buildDefaults();
    await call('create', { name, argv: shellArgv, cwd: cwd || os.homedir(), env: own || {} });
    list.invalidate();
  }

  // When the host started (epoch seconds, with fractions): it writes its token file once, then.
  async function serverStarted() {
    if (!tokenFile) return null;
    try { return (await fs.promises.stat(tokenFile)).mtimeMs / 1000; } catch (e) { return null; }
  }

  async function launch(name, { dir, cwd, env: extraEnv = {} }) {
    checkName(name);
    const res = await call('launch', { name, dir, cwd: cwd || os.homedir(), env: extraEnv });
    list.invalidate();
    return res.pane;
  }

  async function captureOne(paneId, styled) {
    const res = await call('capture', { panes: [paneId], styled });
    const screens = res && res.screens;
    if (!screens || !Object.prototype.hasOwnProperty.call(screens, paneId)) {
      throw new HttpError(404, 'no such session', { code: 'session.notFound', params: {} });
    }
    return screens[paneId];
  }

  const capture = (paneId) => captureOne(paneId, false);
  const captureStyled = (paneId) => captureOne(paneId, true);

  async function captureMany(paneIds) {
    const result = new Map();
    if (!paneIds.length) return result;
    const res = await call('capture', { panes: paneIds, styled: false });
    const screens = res && res.screens;
    if (screens) {
      for (const id of paneIds) {
        if (Object.prototype.hasOwnProperty.call(screens, id)) result.set(id, screens[id]);
      }
    }
    return result;
  }

  async function typeInto(paneId, text) {
    checkText(text);
    try {
      const res = await call('type', { pane: paneId, text });
      list.invalidate();
      return Boolean(res && res.typed);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404 && e.extra && e.extra.code === 'session.notFound') return false;
      throw e;
    }
  }

  async function peek(name, lines) {
    checkName(name);
    const n = Math.max(1, Math.min(200, parseInt(lines, 10) || 40));
    const res = await call('peek', { name, lines: n });
    return { name, text: res.text };
  }

  async function kill(name) {
    checkName(name);
    await call('kill', { name });
    list.invalidate();
    return { ok: true };
  }

  async function rename(name, to) {
    checkName(name);
    checkName(to);
    const res = await call('rename', { name, to });
    list.invalidate();
    return { ok: true, name: res.name };
  }

  async function send({ s, text, keys, enter, paste }) {
    checkName(s);
    if (text != null) checkText(text);
    if (keys != null) checkKeys(keys);
    const p = { name: s };
    if (text != null) p.text = text;
    if (keys != null) p.keys = keys;
    if (enter === true) p.enter = true;
    if (paste === true) p.paste = true;
    await call('send', p);
    list.invalidate();
    return { ok: true };
  }

  async function tree() {
    return (await call('tree')) || {};
  }

  async function panePids() {
    const procs = await tree();
    const pids = new Map();
    for (const [name, listOfProcs] of Object.entries(procs)) {
      pids.set(name, listOfProcs.map((p) => Number(p.pid)));
    }
    return pids;
  }

  async function ports(name) {
    checkName(name);
    return (await call('ports', { name })) || [];
  }

  async function ticket(origins) {
    const listOrigins = Array.isArray(origins) ? origins : [origins];
    return call('ticket', { origins: listOrigins });
  }

  async function shutdown(force = false) {
    return call('shutdown', { force: Boolean(force) });
  }

  function close() {
    state = 'closed';
    clearReconnect();
    const sock = socket;
    socket = null;
    failPending(unavailable('terminal host closed'));
    if (sock && !sock.destroyed) sock.destroy();
  }

  // Start connecting right away so the driver is ready when the first request arrives.
  startConnect();

  return {
    kind: 'pty',
    list,
    panePids,
    capture,
    captureStyled,
    typeInto,
    captureMany,
    has,
    newSession,
    newShell,
    serverStarted,
    launch,
    peek,
    kill,
    rename,
    send,
    tree,
    ports,
    ticket,
    shutdown,
    wsPort: () => wsPort,
    close
  };
}

module.exports = { createHostDriver, PROTOCOL, MAX_FRAME };
