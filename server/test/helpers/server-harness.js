'use strict';
// Test support (no tests here): a real server over a throwaway files root, on a private tmux
// server with its own HOME and git configuration, with the fake agent enabled.
// Where there is no tmux (Windows), or with GHOSTDEV_TEST_TERMINAL=host, the servers run on the
// Rust session host instead: one ghostdev-host (GHOSTDEV_HOST_BIN) per state directory.
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { createServer } = require('../../index.js');
const { resolveTmuxSocket, tmuxSocketArgs } = require('../../lib/config');
const { createHostDriver } = require('../../lib/host-driver');

const { WIN, HOST_BACKEND, rmTree } = require('./platform');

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

  const env = Object.assign({}, process.env);
  // Run from inside a ghostdev session, the tests inherit what describes that server and its
  // session (its public address made a cookie test fail): none of it is theirs.
  for (const name of ['PUBLIC_ORIGIN', 'PREVIEW_ORIGIN', 'PREVIEW_PORT', 'STATS_BIND', 'STATS_PORT', 'NODE_LABEL', 'TOKEN', 'WS', 'WORKSPACE', 'SESSION', 'URL', 'API', 'CLI', 'SKILL', 'AGENT_HINT', 'AUTH', 'TRUSTED_PROXIES']) delete env[`GHOSTDEV_${name}`];
  // A copy of process.env tells `Path`, as Windows usually spells it, from the `PATH` tests use.
  if (WIN) {
    const path = process.env.PATH;
    for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
    env.PATH = path;
  }
  Object.assign(env, {
    HOME: dirs.home, USERPROFILE: dirs.home, SHELL: '/bin/sh', TMUX_TMPDIR: dirs.t, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1',
    GHOSTDEV_GUARD: 'off', // how busy this machine is must not decide a test (guard-app.test.js turns it on)
    GHOSTDEV_AGENT_MODELS: 'off', // a real CLI of this machine is never asked
    GHOSTDEV_FILES_ROOT: dirs.root, GHOSTDEV_STATE_DIR: P.join(tmp, 'state'), GHOSTDEV_LOGIN_PATH: 'false',
    GHOSTDEV_SHOW_PUBLIC_IP: 'false', GHOSTDEV_FAKE_AGENT: '1', GHOSTDEV_FAKE_LOG_DIR: dirs.fake,
    GHOSTDEV_ANTIGRAVITY_USAGE: 'off', GHOSTDEV_CODEX_USAGE: 'off', GHOSTDEV_QWEN_USAGE: 'log',
    // Windows: the shell of a terminal is Git Bash, which every machine with git has, so that the
    // tests that type into a shell can say the same thing on every system. PowerShell, the
    // default there, is covered by desktop/shell/supervisor/tests/stack.rs and the host's tests.
    ...(WIN ? { GHOSTDEV_DEFAULT_SHELL: 'gitbash' } : {}),
    // Secrets that must never reach a session.
    GHOSTDEV_BASIC_AUTH: 'user:secret', TELEGRAM_BOT_TOKEN: '1:secret'
  });
  for (const name of Object.keys(env)) {
    if (/^(TMUX$|TMUX_PANE$|GIT_(DIR|WORK_TREE|INDEX_FILE)$|GHOSTDEV_(TMUX_SOCKET|TMUX_USER|HOST_STATS_MODULE|PROXMOX|WORKTREES_DIR|EXTRA_ROOTS|STATUSLINE))/.test(name)) delete env[name];
  }

  const servers = new Set();
  const hosts = new Map(); // state directory -> ghostdev-host process

  // The session host of a state directory: started once, left running between servers as a
  // tmux server is, ended by cleanup(). Its sessions get its environment.
  async function hostFor(merged) {
    const stateDir = P.resolve(merged.GHOSTDEV_STATE_DIR);
    if (hosts.has(stateDir) && hosts.get(stateDir).exitCode === null) return;
    const bin = process.env.GHOSTDEV_HOST_BIN;
    if (!bin) throw new Error('the session host backend needs GHOSTDEV_HOST_BIN (the built ghostdev-host binary)');
    const hostEnv = Object.assign({}, merged);
    for (const name of ['GHOSTDEV_HOST_ENDPOINT', 'GHOSTDEV_HOST_TOKEN', 'GHOSTDEV_HOST_TOKEN_FILE']) delete hostEnv[name];
    const info = P.join(stateDir, 'host.json');
    fs.rmSync(info, { force: true }); // of a host that was killed
    const child = spawn(bin, ['--state-dir', stateDir, '--idle-exit', '0'], { env: hostEnv, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
    child.on('error', (e) => { stderr += String(e); });
    hosts.set(stateDir, child);
    await waitFor(() => {
      if (child.exitCode !== null) throw new Error(`ghostdev-host exited early (${child.exitCode}): ${stderr.trim()}`);
      try { return !!JSON.parse(fs.readFileSync(info, 'utf8')).endpoint; } catch (e) { return false; }
    }, { timeout: 20000, interval: 25, what: `host.json in ${stateDir} (${stderr.trim()})` });
  }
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
    if (HOST_BACKEND && !options.terminal && merged.GHOSTDEV_TERMINAL === undefined) {
      merged.GHOSTDEV_TERMINAL = 'host';
      await hostFor(merged);
    }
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
  // The terminal backend from outside the server: what a user does in tmux itself, a session
  // that ends, a reboot. All async, the same on tmux and on the session host.
  const viaHost = async (work) => {
    const driver = createHostDriver({ env, stateDir: env.GHOSTDEV_STATE_DIR });
    try { return await work(driver); } finally { driver.close(); }
  };
  const endHosts = () => Promise.all([...hosts.values()].map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGKILL');
    setTimeout(resolve, 5000).unref();
  }))).then(() => hosts.clear());
  // A driver of the session host the servers of this harness run on, started if need be. The
  // caller closes it.
  async function hostDriver() {
    await hostFor(env);
    return createHostDriver({ env, stateDir: env.GHOSTDEV_STATE_DIR });
  }
  const terminal = {
    has: async (name) => {
      if (HOST_BACKEND) return viaHost((driver) => driver.has(name));
      try { tmux('has-session', '-t', `=${name}`); return true; } catch (e) { return false; }
    },
    kill: async (name) => { if (HOST_BACKEND) await viaHost((driver) => driver.kill(name)); else tmux('kill-session', '-t', `=${name}`); },
    // One line and Enter, as typed by the user.
    type: async (name, text) => {
      if (HOST_BACKEND) await viaHost((driver) => driver.send({ s: name, text, enter: true }));
      else tmux('send-keys', '-t', `=${name}:`, text, 'Enter');
    },
    // A session no workspace knows, running a plain shell.
    start: async (name) => {
      if (HOST_BACKEND) await viaHost((driver) => driver.newSession(name, WIN ? [process.env.ComSpec || 'cmd.exe', '/d'] : ['sh', '-i'], { cwd: dirs.root }));
      else tmux('new-session', '-d', '-s', name, '-x', '80', '-y', '24', 'sh');
    },
    // The same with the shell new terminals get, which tells its folder where the backend
    // cannot see it (Windows).
    shell: async (name) => {
      if (HOST_BACKEND) await viaHost((driver) => driver.newShell(name, { cwd: dirs.root }));
      else await terminal.start(name);
    },
    // Every session dies with the backend, as in a reboot. The next boot() starts a new one.
    killAll: async () => {
      if (HOST_BACKEND) return endHosts();
      try { tmux('kill-server'); } catch (e) { /* no session left */ }
      return undefined;
    }
  };
  // What the fake agent saw when it started in `session`.
  const fakeReport = (session) => waitFor(() => {
    try { return JSON.parse(fs.readFileSync(P.join(dirs.fake, `${session}.json`), 'utf8')); } catch (e) { return null; }
  }, { what: `fake agent report ${session}` });

  async function cleanup() {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
      // Its last writes, before the folder they go to is removed.
      if (WIN && server.app) await server.app.stop().catch(() => {});
    }
    servers.clear();
    if (!WIN) {
      for (const sock of sockets) {
        try { execFileSync('tmux', [...tmuxSocketArgs(sock), 'kill-server'], { env, stdio: 'ignore' }); } catch (e) { /* none */ }
      }
    }
    // The host takes its sessions' processes with it, however it ends.
    await endHosts();
    await rmTree(tmp);
  }

  return { tmp, env, root: dirs.root, outside: dirs.outside, home: dirs.home, fakeDir: dirs.fake, boot, repo, git, tmux, terminal, hostDriver, fakeReport, request, cleanup };
}

module.exports = { createHarness, waitFor, FAKE_AGENT };
