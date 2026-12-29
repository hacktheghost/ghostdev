'use strict';
// Test support (no tests here): a real server over a throwaway files root, on a private tmux
// server with its own HOME and git configuration, with the fake agent enabled.
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { createServer } = require('../../index.js');
const { resolveTmuxSocket, tmuxSocketArgs } = require('../../lib/config');

const FAKE_AGENT = P.join(__dirname, '..', 'fake-agent.js');

async function waitFor(check, { timeout = 15000, interval = 50, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

function createHarness(prefix = 'gdws-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), prefix)));
  const dirs = {};
  for (const name of ['root', 'home', 't', 'fake', 'outside']) {
    dirs[name] = P.join(tmp, name);
    fs.mkdirSync(dirs[name]);
  }
  const gitconfig = P.join(dirs.home, 'gitconfig');
  fs.writeFileSync(gitconfig, '[user]\nname = Test User\nemail = test@example.com\n[init]\ndefaultBranch = main\n');

  const env = Object.assign({}, process.env, {
    HOME: dirs.home, SHELL: '/bin/sh', TMUX_TMPDIR: dirs.t, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1',
    GHOSTDEV_FILES_ROOT: dirs.root, GHOSTDEV_STATE_DIR: P.join(tmp, 'state'), GHOSTDEV_LOGIN_PATH: 'false',
    GHOSTDEV_SHOW_PUBLIC_IP: 'false', GHOSTDEV_FAKE_AGENT: '1', GHOSTDEV_FAKE_LOG_DIR: dirs.fake,
    GHOSTDEV_ANTIGRAVITY_USAGE: 'off',
    // Secrets that must never reach a session.
    GHOSTDEV_BASIC_AUTH: 'user:secret', TELEGRAM_BOT_TOKEN: '1:secret'
  });
  for (const name of Object.keys(env)) {
    if (/^(TMUX$|TMUX_PANE$|GIT_(DIR|WORK_TREE|INDEX_FILE)$|GHOSTDEV_(TMUX_SOCKET|TMUX_USER|HOST_STATS_MODULE|PROXMOX|WORKTREES_DIR|STATUSLINE))/.test(name)) delete env[name];
  }

  const servers = new Set();
  const baseSocket = resolveTmuxSocket(env, env.GHOSTDEV_STATE_DIR);
  const baseSocketArgs = tmuxSocketArgs(baseSocket);
  const sockets = new Set([baseSocket]);

  function request(port, method, path, { body, headers = {}, localAddress } = {}) {
    return new Promise((resolve, reject) => {
      const h = Object.assign(method === 'GET' ? {} : { 'X-Ghostdev': '1' }, headers);
      const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
      if (payload !== null) h['Content-Length'] = Buffer.byteLength(payload);
      const req = http.request({ host: '127.0.0.1', port, method, path, headers: h, agent: false, localAddress }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          let json = null;
          try { json = JSON.parse(text); } catch (e) { /* not json */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      req.end(payload === null ? undefined : payload);
    });
  }

  // Server-sent events of one client: `events` grows as they arrive.
  function subscribe(port, path = '/events') {
    const events = [];
    let raw = '';
    let response = null;
    let closed = false;
    let buffer = '';
    const req = http.request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      response = res;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const type = /^event: (.*)$/m.exec(block);
          const data = /^data: (.*)$/m.exec(block);
          if (type && data) events.push({ type: type[1], data: JSON.parse(data[1]) });
        }
      });
      res.on('close', () => { closed = true; });
    });
    req.on('error', () => { closed = true; });
    req.end();
    return {
      events,
      raw: () => raw,
      status: () => response && response.statusCode,
      headers: () => response && response.headers,
      closed: () => closed,
      pause: () => response && response.pause(),
      wait: (type, match = () => true, options) => waitFor(() => events.find((e) => e.type === type && match(e.data)), Object.assign({ what: `event ${type}` }, options)),
      close: () => req.destroy()
    };
  }

  async function boot(extraEnv = {}, options = {}) {
    const merged = Object.assign({}, env, extraEnv);
    const server = createServer(Object.assign({ env: merged }, options));
    servers.add(server);
    if (server.config && server.config.tmuxSocket) sockets.add(server.config.tmuxSocket);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const api = (method, path, opts) => request(port, method, path, opts);
    const self = {
      server, port, api,
      env: merged,
      get: async (path) => (await api('GET', path)).json,
      post: (path, body) => api('POST', path, { body }),
      subscribe: (path) => subscribe(port, path),
      workspace: async (id) => (await self.get('/workspaces')).find((w) => w.id === id),
      status: (id, status, options) => waitFor(async () => {
        const ws = await self.workspace(id);
        if (ws && ws.status === 'error' && status !== 'error') throw new Error(`workspace failed: ${ws.error}`);
        return ws && ws.status === status && ws;
      }, Object.assign({ what: `workspace ${status}` }, options)),
      session: (name, match, options) => waitFor(async () => (await self.get('/sessions')).find((s) => s.name === name && match(s)),
        Object.assign({ what: `session ${name}` }, options)),
      async close() {
        servers.delete(server);
        const closing = new Promise((r) => server.close(r));
        server.closeAllConnections();
        await closing;
        await server.app.stop();
      }
    };
    return self;
  }

  const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  // A repository below the files root with one commit holding `files`.
  function repo(name, files = { 'README.md': '# demo\n' }) {
    const dir = P.join(dirs.root, name);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    for (const [path, content] of Object.entries(files)) {
      fs.mkdirSync(P.dirname(P.join(dir, path)), { recursive: true });
      fs.writeFileSync(P.join(dir, path), content);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'initial');
    return dir;
  }

  const tmux = (...args) => execFileSync('tmux', [...baseSocketArgs, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  // What the fake agent saw when it started in `session`.
  const fakeReport = (session) => waitFor(() => {
    try { return JSON.parse(fs.readFileSync(P.join(dirs.fake, `${session}.json`), 'utf8')); } catch (e) { return null; }
  }, { what: `fake agent report ${session}` });

  async function cleanup() {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    servers.clear();
    for (const sock of sockets) {
      try { execFileSync('tmux', [...tmuxSocketArgs(sock), 'kill-server'], { env, stdio: 'ignore' }); } catch (e) { /* none */ }
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }

  return { tmp, env, root: dirs.root, outside: dirs.outside, home: dirs.home, fakeDir: dirs.fake, boot, repo, git, tmux, fakeReport, request, cleanup };
}

module.exports = { createHarness, waitFor, FAKE_AGENT };
