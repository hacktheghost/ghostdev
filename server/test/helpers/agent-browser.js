'use strict';
// Test support (no tests here): a website to drive the agent browser on, and the `ghostdev`
// command as an agent of a workspace would run it. The browser is the machine's own Chromium,
// Chrome or Edge; tests that need it are skipped where there is none.
const http = require('http');
const crypto = require('crypto');
const P = require('path');
const { spawn } = require('child_process');
const { findBrowser } = require('../../lib/cdp');
const { createHarness, waitFor } = require('./server-harness');

const CLI = P.join(__dirname, '..', '..', '..', 'bin', 'ghostdev');
const BROWSER = findBrowser({ given: process.env.GHOSTDEV_BROWSER_BIN || '' });
const needsBrowser = !BROWSER && 'no Chromium, Chrome or Edge on this machine (set GHOSTDEV_BROWSER_BIN)';

const html = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>${body}`;

/*
 * createSite(pages) -> { port, url, requests, close }: pages maps a path to HTML or to
 * (req, res) => void. Every request it gets is in `requests`.
 */
async function createSite(pages) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const answer = pages[path];
    if (typeof answer === 'function') return answer(req, res);
    res.writeHead(answer === undefined ? 404 : 200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(answer === undefined ? html('Not found', '<h1>Not found</h1>') : answer);
  });
  // An upgraded socket is no longer the server's to close.
  const sockets = new Set();
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket) => {
    requests.push({ method: 'UPGRADE', url: req.url, headers: req.headers });
    socket.on('error', () => {});
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(Buffer.concat([Buffer.from([0x81, 5]), Buffer.from('hello')]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port, requests, url: (path = '/') => `http://localhost:${port}${path}`,
    close: () => new Promise((resolve) => { server.close(resolve); for (const socket of sockets) socket.destroy(); })
  };
}

// `ghostdev ...args` with the environment of an agent session.
function cli(app, token, ws, args, { input = '' } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, GHOSTDEV_URL: `http://127.0.0.1:${app.port}`, GHOSTDEV_TOKEN: token, GHOSTDEV_WS: ws }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/*
 * A server with one workspace per name, each with a stand-in agent. allow: the allowlist;
 * a test site runs in this process, which is no process of a workspace, so its port is allowed
 * by name (localhost:PORT), as a container's published port would be.
 */
async function createBrowserStack({ names = ['one'], env = {} } = {}) {
  const box = createHarness('gdbrw-');
  const app = await box.boot(Object.assign({ GHOSTDEV_BROWSER_MIN_FREE_MB: '150' }, BROWSER ? { GHOSTDEV_BROWSER_BIN: BROWSER } : {}, env));
  const workspaces = {};
  for (const name of names) {
    box.repo(name);
    const made = await app.post('/workspaces/create', { kind: 'dir', path: name, name, agent: 'fake' });
    if (made.status !== 200) throw new Error(made.text);
    const ws = await app.status(made.json.id, 'ready');
    const token = app.server.app.parts.launches.get(ws.sessions[0]).agentToken;
    const run = (...args) => cli(app, token, ws.id, ['browser', ...args]);
    workspaces[name] = {
      id: ws.id, token, session: ws.sessions[0], dir: P.join(box.root, name), run,
      input: (input, ...args) => cli(app, token, ws.id, ['browser', ...args], { input }),
      ok: async (...args) => { const r = await run(...args); if (r.code !== 0) throw new Error(`browser ${args.join(' ')}: ${r.code} ${r.err}${r.out}`); return r.out; },
      json: async (...args) => { const r = await run(...args, '--json'); return Object.assign({ exit: r.code }, JSON.parse(r.out || r.err)); }
    };
  }
  const allow = (list, more = {}) => app.post('/browser/settings', Object.assign({ mode: 'allowlist', allow: list }, more)).then((r) => { if (r.status !== 200) throw new Error(r.text); return r.json; });
  return { box, app, workspaces, allow, async close() { await app.close(); await box.cleanup(); } };
}

// The reference of the first line of a snapshot that has `text`.
function refIn(snapshot, text) {
  const line = snapshot.split('\n').find((l) => l.includes(text) && /\[(?:[^\]]* )?ref=(e\d+)/.test(l));
  if (!line) throw new Error(`no reference on a line with ${text} in:\n${snapshot}`);
  return /ref=(e\d+)/.exec(line)[1];
}

module.exports = { BROWSER, needsBrowser, createSite, createBrowserStack, refIn, html, cli, waitFor };
