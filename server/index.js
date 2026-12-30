'use strict';
/*
 * ghostdev-server: the backend of the GHOST.dev web terminal and agent workspaces.
 *
 * Serves on 127.0.0.1:<port> (default 9090), proxied under /api/ by nginx. By default it has no
 * authentication of its own: the proxy does that. GHOSTDEV_AUTH=password turns on its own
 * sign-in (lib/auth.js). State-changing requests are POST/PUT and must carry `X-Ghostdev: 1`
 * (CSRF guard). See docs/api.md.
 *
 * Node >= 20, no dependencies. Configured through environment variables (.env.example).
 */
const http = require('http');
const { loadConfig } = require('./lib/config');
const { sendError } = require('./lib/http');
const { createApp } = require('./lib/app');
const { classifyPane } = require('./lib/detect');
const { isClaudeArgv } = require('./lib/procs');
const { isBlockedAddress } = require('./lib/fetchurl');
const { createGateway, isLoopback } = require('./lib/gateway');

let VERSION = '3.0.0'; // fallback when installed without package.json next to this file
try { VERSION = require('./package.json').version || VERSION; } catch (e) { /* keep fallback */ }

// options.env: environment to configure from; options.webRoot turns the gateway on as
// GHOSTDEV_WEB_ROOT does; the rest is passed to createApp (tests).
function createServer(options = {}) {
  const env = options.env || process.env;
  const cfg = loadConfig(options.webRoot ? Object.assign({}, env, { GHOSTDEV_WEB_ROOT: options.webRoot }) : env);
  // The key is for the window that starts the server, not for the agents started later.
  if (cfg.enterKey) { delete env.GHOSTDEV_ENTER_KEY; delete cfg.env.GHOSTDEV_ENTER_KEY; }
  // The gateway replaces the proxy, and with it the login: it never listens beyond this machine.
  if (cfg.webRoot && !isLoopback(cfg.bind)) throw new Error(`with GHOSTDEV_WEB_ROOT the server listens on loopback only, not on ${cfg.bind}`);
  const app = createApp(cfg, VERSION, options);
  let gateway = null;
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    if (gateway) gateway.handle(req, res);
    else app.dispatch(req, res).catch((e) => sendError(req, res, e));
  });
  if (cfg.webRoot) {
    gateway = createGateway({ cfg, dispatch: app.dispatch, terminal: app.terminal, webRoot: cfg.webRoot, enterKey: cfg.enterKey, port: () => server.address().port, auth: app.auth, reveal: app.reveal });
    server.gateway = gateway;
  }
  app.upgrades.attach(server, gateway);
  server.headersTimeout = 30 * 1000;
  server.requestTimeout = 60 * 60 * 1000; // big uploads over slow links
  server.keepAliveTimeout = 65 * 1000;
  server.config = cfg;
  server.app = app;
  server.on('listening', () => app.start(server.address().port, gateway));
  // Closing ends the event streams and stops the background work too.
  const close = server.close.bind(server);
  server.close = (callback) => {
    app.stop();
    return close(callback);
  };
  return server;
}

function main() {
  process.on('uncaughtException', (e) => console.error('[uncaughtException]', e.stack || e));
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', (e && e.stack) || e));
  const server = createServer();
  const cfg = server.config;
  server.on('error', (e) => { console.error(`[listen] ${e.message}`); process.exit(1); });
  server.listen(cfg.port, cfg.bind, () => console.log(`ghostdev-server ${VERSION} on ${cfg.bind}:${cfg.port} ` +
    `(label=${cfg.label}, host=${cfg.hostModule ? 'module' : cfg.pve.enabled ? 'proxmox' : 'off'}, ` +
    `files=${cfg.filesEnabled ? (cfg.filesRw ? 'rw' : 'ro') + '@' + cfg.filesRoot : 'off'}, state=${cfg.stateDir}` +
    `${cfg.auth.mode !== 'off' ? `, auth=${cfg.auth.mode}` : ''}${cfg.tmuxSocketName ? `, tmux=${cfg.tmuxSocketName}` : ''}${cfg.webRoot ? `, gateway=${cfg.webRoot}` : ''})`));
  process.on('exit', () => server.app.flushSync());
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), 5000).unref();
    server.close(async () => { await server.app.stop(); process.exit(0); });
    if (server.closeIdleConnections) server.closeIdleConnections();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // Windows delivers no signal to a child: the desktop app stops this server by closing its stdin.
  if (process.env.GHOSTDEV_STOP_ON_STDIN === '1') process.stdin.on('end', stop).on('close', stop).resume();
}

module.exports = { createServer, classifyPane, isClaudeArgv, isBlockedAddress, VERSION };
if (require.main === module) main();
