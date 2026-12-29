'use strict';
/*
 * The preview proxy's own HTTP server. A previewed program runs whatever scripts it likes, so it
 * must never share an origin with ghostdev, whose API types into terminals.
 */
const http = require('http');

const MAX_CONNECTIONS = 1024;

// The origin of an http(s) URL with nothing after the host, or null.
function originOf(text) {
  let url;
  try { url = new URL(String(text).trim()); } catch (e) { return null; }
  const bare = ['http:', 'https:'].includes(url.protocol) && url.pathname === '/' && !url.search && !url.hash &&
    !url.username && !url.password;
  return bare ? url : null;
}

/*
 * -> null                      not asked for (no GHOSTDEV_PREVIEW_PORT)
 *    { error }                 asked for, and refused
 *    { port, bind, origin }    origin is the URL object browsers will use
 */
function readConfig(cfg) {
  const env = cfg.env;
  const raw = env.GHOSTDEV_PREVIEW_PORT;
  if (raw === undefined || raw === '') return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: `GHOSTDEV_PREVIEW_PORT "${raw}" is not a port` };
  if (port === cfg.port) return { error: 'GHOSTDEV_PREVIEW_PORT is the port of the API server' };
  if (!env.GHOSTDEV_PREVIEW_ORIGIN) {
    return { error: 'GHOSTDEV_PREVIEW_ORIGIN is not set (the address browsers use to reach the preview port)' };
  }
  const origin = originOf(env.GHOSTDEV_PREVIEW_ORIGIN);
  if (!origin) return { error: 'GHOSTDEV_PREVIEW_ORIGIN must be an origin such as https://preview.example.com or http://host:7690' };
  if (Number(origin.port || (origin.protocol === 'https:' ? 443 : 80)) === cfg.port) {
    return { error: 'GHOSTDEV_PREVIEW_ORIGIN uses the port of the API server' };
  }
  const app = String(cfg.publicOrigin || env.GHOSTDEV_PUBLIC_ORIGIN || '').split(/[\s,]+/).filter(Boolean);
  // An entry that cannot be compared must not pass for "a different origin".
  for (const text of app) {
    let url = null;
    try { url = new URL(text); } catch (e) { /* not a URL */ }
    if (!url || !['http:', 'https:'].includes(url.protocol)) {
      return { error: `GHOSTDEV_PUBLIC_ORIGIN has "${text}", which is not an origin such as https://dev.example.com` };
    }
    if (url.origin === origin.origin) {
      return { error: 'GHOSTDEV_PREVIEW_ORIGIN is the origin of the app itself; previews need a different one' };
    }
  }
  return { port, bind: env.GHOSTDEV_PREVIEW_BIND || '127.0.0.1', origin };
}

// `ready` resolves true once listening, false if the address cannot be used.
function listen(proxy, { port, bind }) {
  const server = http.createServer((req, res) => {
    proxy.request(req, res).catch((e) => { console.error(`[preview] ${e.message}`); res.destroy(); });
  });
  server.on('upgrade', (req, socket, head) => {
    proxy.upgrade(req, socket, head).catch((e) => { console.error(`[preview] ${e.message}`); socket.destroy(); });
  });
  server.headersTimeout = 30 * 1000;
  server.requestTimeout = 60 * 60 * 1000;
  server.maxConnections = MAX_CONNECTIONS;
  let listening = false;
  const ready = new Promise((resolve) => {
    server.on('error', (e) => {
      console.error(`[preview] proxy off: cannot listen on ${bind}:${port}: ${e.message}`);
      resolve(false);
    });
    server.listen(port, bind, () => { listening = true; resolve(true); });
  });
  return {
    ready,
    listening: () => listening,
    close() {
      listening = false;
      server.close();
      if (server.closeAllConnections) server.closeAllConnections();
      proxy.close();
    }
  };
}

module.exports = { readConfig, listen };
