'use strict';
// Unit tests for server/lib/host-driver.js against an in-process fake host over a Unix socket
// (a named pipe on Windows).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const P = require('path');
const { createHostDriver, MAX_FRAME } = require('../lib/host-driver');
const { rmTree } = require('./helpers/platform');
const { SECRET_ENV, cleanEnv } = require('../lib/exec');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

async function waitFor(check, what, timeout = 2000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

const fails = (promise, status, code) => assert.rejects(promise, (e) => {
  assert.strictEqual(e.status, status, String(e.stack || e));
  if (code !== undefined) assert.strictEqual(e.extra && e.extra.code, code, String(e.stack || e));
  return true;
});

// Minimal fake host speaking the 4-byte LE length-prefixed JSON protocol.
function createFakeHost(endpoint, { token = 'tok-1', wsPort = 43210, handler } = {}) {
  const clients = new Set();
  const seen = [];
  let server = null;

  function listen() {
    return new Promise((resolve, reject) => {
      try { fs.unlinkSync(endpoint); } catch (e) { /* none */ }
      server = net.createServer((sock) => {
        clients.add(sock);
        let buf = Buffer.alloc(0);
        let authed = false;
        sock.on('close', () => clients.delete(sock));
        sock.on('error', () => {});
        sock.on('data', (chunk) => {
          buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
          while (buf.length >= 4) {
            const len = buf.readUInt32LE(0);
            if (buf.length < 4 + len) return;
            const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
            buf = buf.subarray(4 + len);
            seen.push(req);
            handle(sock, req);
          }
        });
        async function handle(s, req) {
          if (req.m === 'hello') {
            if (req.p.protocol !== 1) {
              s.write(frame({ id: req.id, ok: false, e: { code: 'incompatible', message: 'bad protocol' } }));
              s.end();
              return;
            }
            if (req.p.token !== token) {
              s.write(frame({ id: req.id, ok: false, e: { code: 'unauthorized', message: 'bad token' } }));
              s.end();
              return;
            }
            authed = true;
            s.write(frame({ id: req.id, ok: true, r: { protocol: 1, version: '0.1.0', wsPort, platform: 'linux' } }));
            return;
          }
          if (!authed) {
            s.write(frame({ id: req.id, ok: false, e: { code: 'unauthorized', message: 'say hello first' } }));
            s.end();
            return;
          }
          if (req.m === 'setDefaults') {
            s.write(frame({ id: req.id, ok: true, r: {} }));
            return;
          }
          if (handler) {
            const out = await handler(req, s, frame);
            if (out === undefined) return; // handler wrote directly or intentionally dropped
            if (out && out.error) s.write(frame({ id: req.id, ok: false, e: out.error }));
            else s.write(frame({ id: req.id, ok: true, r: out }));
          } else {
            s.write(frame({ id: req.id, ok: false, e: { code: 'bad_request', message: `unknown ${req.m}` } }));
          }
        }
      });
      server.on('error', reject);
      server.listen(endpoint, resolve);
    });
  }

  function close() {
    for (const s of clients) s.destroy();
    clients.clear();
    return new Promise((resolve) => {
      if (!server) return resolve();
      const s = server;
      server = null;
      s.close(() => resolve());
    });
  }

  function emit(ev, p = {}) {
    const data = frame({ ev, p });
    for (const s of clients) s.write(data);
  }

  return {
    listen,
    close,
    emit,
    seen,
    setToken(next) { token = next; },
    clientCount: () => clients.size
  };
}

// Where the fake host listens: a socket in the folder, and on Windows a pipe named after it.
const endpointIn = (dir) => (process.platform === 'win32' ? `\\\\.\\pipe\\${P.basename(dir)}` : P.join(dir, 'host.sock'));

function makeTempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdhostdrv-')));
  t.after(() => rmTree(dir));
  return dir;
}

test('framing: split chunks, coalesced frames, out-of-order replies, and setDefaults after hello', async (t) => {
  const dir = makeTempDir(t);
  const endpoint = endpointIn(dir);
  let firstReq = null;

  const host = createFakeHost(endpoint, {
    wsPort: 45678,
    handler(req, sock, encode) {
      if (req.m === 'has' && req.p.name === 'slow') {
        firstReq = { id: req.id, sock };
        return undefined;
      }
      if (req.m === 'has' && req.p.name === 'fast') {
        // Send reply for second request first, then first request, coalesced AND split across chunks.
        const combined = Buffer.concat([
          encode({ id: req.id, ok: true, r: { exists: false } }),
          encode({ id: firstReq.id, ok: true, r: { exists: true } })
        ]);
        // Split right inside the 4-byte length header of the first frame and inside the JSON of the second.
        sock.write(combined.subarray(0, 2));
        setTimeout(() => sock.write(combined.subarray(2, 18)), 10);
        setTimeout(() => sock.write(combined.subarray(18)), 20);
        return undefined;
      }
      return {};
    }
  });
  await host.listen();
  t.after(() => host.close());

  const defaults = { shellArgv: ['/bin/bash', '-l'], shellEnv: { A: '1' }, preferences: { fontSize: 13 } };
  const driver = createHostDriver({}, { endpoint, token: 'tok-1', defaults });
  t.after(() => driver.close());

  const [slow, fast] = await Promise.all([driver.has('slow'), driver.has('fast')]);
  assert.strictEqual(slow, true);
  assert.strictEqual(fast, false);
  assert.strictEqual(driver.wsPort(), 45678);

  assert.strictEqual(host.seen[0].m, 'hello');
  assert.strictEqual(host.seen[1].m, 'setDefaults');
  assert.deepStrictEqual(host.seen[1].p, defaults);
});

test('framing: an over-long frame closes the socket and rejects pending calls', async (t) => {
  const dir = makeTempDir(t);
  const endpoint = endpointIn(dir);
  const host = createFakeHost(endpoint, {
    handler(req, sock) {
      if (req.m === 'list') {
        const bad = Buffer.alloc(4);
        bad.writeUInt32LE(MAX_FRAME + 1, 0);
        sock.write(bad);
        return undefined;
      }
      return {};
    }
  });
  await host.listen();
  t.after(() => host.close());

  const driver = createHostDriver({}, { endpoint, token: 'tok-1', reconnectBaseMs: 500 });
  t.after(() => driver.close());

  await fails(driver.list(), 500, 'session.backendUnavailable');
});

test('error mapping covers every host error code and local validation rejects before sending', async (t) => {
  const dir = makeTempDir(t);
  const endpoint = endpointIn(dir);
  const errorMap = {
    'e-notfound': { code: 'not_found', message: 'missing' },
    'e-exists': { code: 'exists', message: 'duplicate' },
    'e-badname': { code: 'bad_name', message: 'bad name' },
    'e-badreq': { code: 'bad_request', message: 'bad params' },
    'e-spawn': { code: 'spawn_failed', message: 'exec enoent' },
    'e-internal': { code: 'internal', message: 'boom' }
  };
  const host = createFakeHost(endpoint, {
    handler(req) {
      if (req.m === 'kill' && errorMap[req.p.name]) return { error: errorMap[req.p.name] };
      if (req.m === 'type') return { error: { code: 'not_found', message: 'gone' } };
      if (req.m === 'capture') return { screens: { '%1': 'screen-1' } };
      if (req.m === 'peek') return { text: 'last line' };
      if (req.m === 'tree') return { one: [{ pid: 101, ppid: 1, image: 'bash' }] };
      if (req.m === 'ticket') return { ticket: 't-1', url: 'ws://127.0.0.1:43210/attach', ttl: 60 };
      if (req.m === 'ports') return [{ port: 3000, address: '127.0.0.1', pid: 101 }];
      if (req.m === 'launch') return { pane: '%9' };
      return {};
    }
  });
  await host.listen();
  t.after(() => host.close());

  const driver = createHostDriver({}, { endpoint, token: 'tok-1' });
  t.after(() => driver.close());

  await fails(driver.kill('e-notfound'), 404, 'session.notFound');
  await fails(driver.kill('e-exists'), 409, 'session.exists');
  await fails(driver.kill('e-badname'), 400, 'session.badName');
  await fails(driver.kill('e-badreq'), 400);
  await assert.rejects(driver.kill('e-spawn'), (e) => {
    assert.strictEqual(e.status, 500);
    assert.strictEqual(e.extra.code, 'session.startFailed');
    assert.strictEqual(e.extra.params.detail, 'exec enoent');
    return true;
  });
  await fails(driver.kill('e-internal'), 500);

  // Local validation rejects without hitting the socket.
  const sentBefore = host.seen.length;
  await fails(driver.send({ s: '../bad', text: 'x' }), 400, 'session.badName');
  await fails(driver.send({ s: 'ok', text: 'x'.repeat(4097) }), 400, 'session.badText');
  await fails(driver.send({ s: 'ok', text: 'a\0b' }), 400, 'session.badText');
  await fails(driver.send({ s: 'ok', keys: ['F13'] }), 400, 'session.badKey');
  await fails(driver.send({ s: 'ok', keys: 'Enter' }), 400, 'session.badKey');
  await fails(driver.send({ s: 'ok', keys: Array(65).fill('Enter') }), 400, 'session.badKey');
  await fails(driver.typeInto('%1', 'a\0b'), 400, 'session.badText');
  await assert.rejects(driver.newSession('ok', ['bash'], { cwd: '/tmp' }), /at least two arguments/);
  assert.strictEqual(host.seen.length, sentBefore, 'invalid requests were not sent');

  // Helper method shapes.
  assert.strictEqual(await driver.typeInto('%missing', 'hi'), false);
  assert.deepStrictEqual(await driver.peek('one', 10), { name: 'one', text: 'last line' });
  assert.strictEqual(await driver.capture('%1'), 'screen-1');
  await fails(driver.capture('%missing'), 404, 'session.notFound');
  const many = await driver.captureMany(['%1', '%missing']);
  assert.deepStrictEqual([...many.entries()], [['%1', 'screen-1']]);
  assert.deepStrictEqual([...(await driver.panePids()).entries()], [['one', [101]]]);
  assert.deepStrictEqual(await driver.ports('one'), [{ port: 3000, address: '127.0.0.1', pid: 101 }]);
  assert.strictEqual(await driver.launch('one', { dir: '/tmp/launch', cwd: '/tmp', env: { A: '1' } }), '%9');
  assert.strictEqual((await driver.ticket('http://127.0.0.1:9090')).ticket, 't-1');
  assert.deepStrictEqual(host.seen[host.seen.length - 1].p, { origins: ['http://127.0.0.1:9090'] });
});

test('unauthorized and incompatible handshakes reject with 500 session.backendUnavailable', async (t) => {
  const dir = makeTempDir(t);
  const endpoint = endpointIn(dir);
  const host = createFakeHost(endpoint, { token: 'right-token' });
  await host.listen();
  t.after(() => host.close());

  const wrongTok = createHostDriver({}, { endpoint, token: 'wrong-token', reconnectBaseMs: 500 });
  t.after(() => wrongTok.close());
  await fails(wrongTok.list(), 500, 'session.backendUnavailable');

  const wrongProto = createHostDriver({}, { endpoint, token: 'right-token', protocol: 99, reconnectBaseMs: 500 });
  t.after(() => wrongProto.close());
  await fails(wrongProto.list(), 500, 'session.backendUnavailable');
});

test('request timeout rejects with 500 session.backendUnavailable while other requests keep working', async (t) => {
  const dir = makeTempDir(t);
  const endpoint = endpointIn(dir);
  const host = createFakeHost(endpoint, {
    handler(req) {
      if (req.m === 'has' && req.p.name === 'hang') return undefined; // never replies
      if (req.m === 'has') return { exists: true };
      return {};
    }
  });
  await host.listen();
  t.after(() => host.close());

  const driver = createHostDriver({}, { endpoint, token: 'tok-1', timeoutMs: 120 });
  t.after(() => driver.close());

  await fails(driver.has('hang'), 500, 'session.backendUnavailable');
  assert.strictEqual(await driver.has('alive'), true);
});

test('disconnect rejects in-flight and new calls; reconnects with backoff, re-reads host.json and resends setDefaults', async (t) => {
  const dir = makeTempDir(t);
  const endpoint = endpointIn(dir);
  const infoPath = P.join(dir, 'host.json');
  fs.writeFileSync(infoPath, JSON.stringify({ endpoint, token: 'tok-1', protocol: 1 }));

  let holdList = null;
  const host = createFakeHost(endpoint, {
    token: 'tok-1',
    handler(req) {
      if (req.m === 'list' && holdList) return undefined;
      if (req.m === 'list') return { sessions: [] };
      return {};
    }
  });
  await host.listen();
  t.after(() => host.close());

  const driver = createHostDriver({ stateDir: dir }, { reconnectBaseMs: 40, reconnectMaxMs: 120 });
  t.after(() => driver.close());

  assert.deepStrictEqual(await driver.list(), []);
  assert.strictEqual(host.seen.filter((r) => r.m === 'setDefaults').length, 1);

  // Hold a request in flight, then drop the host.
  holdList = true;
  driver.list.invalidate();
  const inFlight = driver.list();
  await waitFor(() => host.seen.filter((r) => r.m === 'list').length === 2, 'second list request');
  await host.close();
  await fails(inFlight, 500, 'session.backendUnavailable');

  // While disconnected, calls reject immediately with 500 session.backendUnavailable.
  await fails(driver.list(), 500, 'session.backendUnavailable');

  // Restart host with a new token in host.json; driver reconnects and re-sends setDefaults.
  holdList = false;
  host.setToken('tok-2');
  fs.writeFileSync(infoPath, JSON.stringify({ endpoint, token: 'tok-2', protocol: 1 }));
  await host.listen();

  await waitFor(async () => {
    try { await driver.list(); return true; } catch (e) { return false; }
  }, 'driver to reconnect');
  assert.strictEqual(host.seen.filter((r) => r.m === 'setDefaults').length, 2);
});

test('list is cached for 1 s and invalidated by changed and exit events', async (t) => {
  const dir = makeTempDir(t);
  const endpoint = endpointIn(dir);
  let listCalls = 0;
  let sessions = [{ name: 'a', windows: 1, attached: false, created: 1, activity: 1, cwd: '/tmp', cmd: 'bash', panes: [] }];

  const host = createFakeHost(endpoint, {
    handler(req) {
      if (req.m === 'list') {
        listCalls++;
        return { sessions };
      }
      return {};
    }
  });
  await host.listen();
  t.after(() => host.close());

  const events = [];
  const driver = createHostDriver({}, { endpoint, token: 'tok-1', onEvent: (ev, p) => events.push({ ev, p }) });
  t.after(() => driver.close());

  assert.strictEqual((await driver.list()).length, 1);
  assert.strictEqual((await driver.list()).length, 1);
  assert.strictEqual(listCalls, 1, 'second call served from 1 s cache');

  sessions = sessions.concat({ name: 'b', windows: 1, attached: false, created: 2, activity: 2, cwd: '/tmp', cmd: 'bash', panes: [] });
  host.emit('changed', {});
  await waitFor(() => events.length === 1, 'changed event');
  assert.strictEqual((await driver.list()).length, 2);
  assert.strictEqual(listCalls, 2, 'changed event invalidated cache');

  sessions = [];
  host.emit('exit', { name: 'a', pane: '%1', code: 0 });
  await waitFor(() => events.length === 2, 'exit event');
  assert.strictEqual((await driver.list()).length, 0);
  assert.strictEqual(listCalls, 3, 'exit event invalidated cache');
});

test('GHOSTDEV_HOST_TOKEN is stripped by cleanEnv via SECRET_ENV', () => {
  assert.ok(SECRET_ENV.includes('GHOSTDEV_HOST_TOKEN'));
  const cleaned = cleanEnv({ PATH: '/usr/bin', GHOSTDEV_HOST_TOKEN: 'secret-token' });
  assert.strictEqual(cleaned.GHOSTDEV_HOST_TOKEN, undefined);
  assert.strictEqual(cleaned.PATH, '/usr/bin');
});

test('app selects host driver when GHOSTDEV_TERMINAL=host and keeps tmux as default', async (t) => {
  const { createApp } = require('../lib/app');
  const { loadConfig } = require('../lib/config');
  const dir = makeTempDir(t);
  const endpoint = endpointIn(dir);
  const host = createFakeHost(endpoint, { token: 'tok-app', handler: (req) => (req.m === 'list' ? { sessions: [] } : {}) });
  await host.listen();
  t.after(() => host.close());

  const hostCfg = loadConfig({ GHOSTDEV_STATE_DIR: dir, GHOSTDEV_TERMINAL: 'host', GHOSTDEV_HOST_ENDPOINT: endpoint, GHOSTDEV_HOST_TOKEN: 'tok-app' });
  const hostApp = createApp(hostCfg, '0.0.0');
  t.after(() => hostApp.stop());
  assert.strictEqual(hostApp.terminal.kind, 'pty');
  assert.deepStrictEqual(await hostApp.terminal.list(), []);

  const tmuxCfg = loadConfig({ GHOSTDEV_STATE_DIR: dir });
  const tmuxApp = createApp(tmuxCfg, '0.0.0');
  t.after(() => tmuxApp.stop());
  assert.strictEqual(tmuxApp.terminal.kind, 'tmux');
});
