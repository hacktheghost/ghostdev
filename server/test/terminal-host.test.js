'use strict';
// The terminal contract against the real ghostdev-host Rust binary.
// Runs when GHOSTDEV_HOST_BIN points at the built binary; skipped otherwise.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { spawn } = require('child_process');
const { createHostDriver } = require('../lib/host-driver');
const { runContract } = require('./terminal-contract');

const BIN = process.env.GHOSTDEV_HOST_BIN;
const SHELL = ['bash', '--norc', '-i'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHostInfo(infoPath, child, getStderr, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`ghostdev-host exited early (${child.exitCode}): ${getStderr()}`);
    }
    try {
      const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
      if (info && info.endpoint && info.token) return info;
    } catch (e) { /* not written yet */ }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${infoPath}: ${getStderr()}`);
    }
    await sleep(25);
  }
}

function waitExit(child, timeout = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
      resolve();
    }, timeout);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function make() {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdhost-')));
  const env = Object.assign({}, process.env, { HOME: tmp, PS1: '$ ', HISTFILE: '/dev/null' });
  for (const name of ['TMUX', 'TMUX_PANE', 'ENV', 'BASH_ENV', 'PROMPT_COMMAND', 'GHOSTDEV_HOST_ENDPOINT', 'GHOSTDEV_HOST_TOKEN', 'GHOSTDEV_HOST_TOKEN_FILE']) {
    delete env[name];
  }
  const child = spawn(BIN, ['--state-dir', tmp, '--idle-exit', '0'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

  try {
    await waitForHostInfo(P.join(tmp, 'host.json'), child, () => stderr.trim());
  } catch (e) {
    try { child.kill('SIGKILL'); } catch (err) { /* gone */ }
    await waitExit(child, 1000);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    throw e;
  }

  const backend = createHostDriver({ env, stateDir: tmp });
  return {
    backend,
    async cleanup() {
      try { await backend.shutdown(true); } catch (e) { /* already stopped */ }
      backend.close();
      await waitExit(child, 5000);
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}

if (!BIN) {
  test('host: skipped (set GHOSTDEV_HOST_BIN to run against ghostdev-host)', { skip: true }, () => {});
} else {
  runContract('host', { make, shellArgv: SHELL });

  test('host: a dot in a new name becomes an underscore', async (t) => {
    const { backend, cleanup } = await make();
    t.after(cleanup);
    await backend.newSession('one', SHELL, { cwd: os.tmpdir() });
    assert.deepStrictEqual(await backend.rename('one', 'a.b'), { ok: true, name: 'a_b' });
    assert.strictEqual(await backend.has('a_b'), true);
  });

  test('host: ticket returns a websocket URL and single-use token', async (t) => {
    const { backend, cleanup } = await make();
    t.after(cleanup);
    const res = await backend.ticket('http://127.0.0.1:9090');
    assert.match(res.url, /^ws:\/\/127\.0\.0\.1:\d+\/attach$/);
    assert.ok(typeof res.ticket === 'string' && res.ticket.length > 0);
    assert.ok(backend.wsPort() > 0);
  });

  test('host: server gateway serves /api/sessions, /api/tty/ticket and /tty/ end-to-end', async (t) => {
    const { createServer } = require('../index');
    const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdhost-e2e-')));
    const env = Object.assign({}, process.env, {
      HOME: tmp, PS1: '$ ', HISTFILE: '/dev/null',
      GHOSTDEV_STATE_DIR: tmp, GHOSTDEV_TERMINAL: 'host', GHOSTDEV_WEB_ROOT: P.resolve(__dirname, '../../web'),
      GHOSTDEV_STATS_BIND: '127.0.0.1', GHOSTDEV_STATS_PORT: '0'
    });
    for (const name of ['TMUX', 'TMUX_PANE', 'ENV', 'BASH_ENV', 'PROMPT_COMMAND', 'GHOSTDEV_HOST_ENDPOINT', 'GHOSTDEV_HOST_TOKEN', 'GHOSTDEV_HOST_TOKEN_FILE', 'GHOSTDEV_ENTER_KEY']) {
      delete env[name];
    }
    const child = spawn(BIN, ['--state-dir', tmp, '--idle-exit', '0'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    await waitForHostInfo(P.join(tmp, 'host.json'), child, () => stderr.trim());

    const server = createServer({ env });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    t.after(async () => {
      try { await server.app.terminal.shutdown(true); } catch (e) { /* gone */ }
      await new Promise((resolve) => server.close(() => resolve()));
      await server.app.stop();
      await waitExit(child, 5000);
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    });

    const base = `http://127.0.0.1:${port}`;
    const health = await fetch(`${base}/api/healthz`);
    assert.strictEqual(health.status, 200);

    const sessions = await fetch(`${base}/api/sessions`);
    assert.strictEqual(sessions.status, 200);
    assert.deepStrictEqual(await sessions.json(), []);

    const ticketRes = await fetch(`${base}/api/tty/ticket`, { method: 'POST', headers: { 'X-Ghostdev': '1' } });
    assert.strictEqual(ticketRes.status, 200);
    const ticket = await ticketRes.json();
    assert.match(ticket.url, /^ws:\/\/127\.0\.0\.1:\d+\/attach$/);
    assert.ok(ticket.ticket);

    const ttyPage = await fetch(`${base}/tty/`);
    assert.strictEqual(ttyPage.status, 200);
    const csp = ttyPage.headers.get('content-security-policy');
    assert.ok(csp.includes(`ws://127.0.0.1:${server.app.terminal.wsPort()}`), `unexpected CSP: ${csp}`);
  });
}
