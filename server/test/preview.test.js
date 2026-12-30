'use strict';
/*
 * The preview module over the real Module API, router and process inspector, with its own proxy
 * listener. Listening processes stand in for the panes of workspace sessions: read from /proc,
 * or, on the session host (always so on Windows), sessions of a real one.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createRouter, sendError } = require('../lib/http');
const { createStore } = require('../lib/store');
const { createEvents } = require('../lib/events');
const { moduleApi } = require('../lib/modules');
const preview = require('../modules/preview');
const { listPorts, parseAddress, loopbackFor } = require('../modules/preview/ports');
const { createInspector } = require('../lib/inspector');
const { heldPort } = require('./helpers/ports');
const { WIN, HOST_BACKEND, rmTree } = require('./helpers/platform');
const { createHarness, waitFor } = require('./helpers/server-harness');

const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdprev-'));
const running = [];
const servers = [];

// Every port here is one the kernel hands out. A fixed range shared with the other test files,
// which run at the same time, let one of them bind a port this file had just found free or
// closed, and "nothing listens there" then failed (docs/qa/flaky-tests.md).
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address().port); });
  });
}

// A dev server on a port of its own, answering with its name. The port goes to a file, which works
// in a terminal too. "nested" starts another one and waits for it.
const SCRIPT = P.join(tmp, 'dev-server.js');
fs.writeFileSync(SCRIPT, `
  const [file, host, name, port, nested] = process.argv.slice(2);
  if (nested) require('child_process').spawn(process.execPath, [__filename, file, host, name, port], { stdio: 'inherit' });
  else {
    const fs = require('fs');
    const server = require('http').createServer((q, r) => r.end(name + ' ' + q.url));
    server.on('listening', () => { fs.writeFileSync(file + '.new', String(server.address().port)); fs.renameSync(file + '.new', file); });
    server.listen(Number(port) || 0, host);
  }
`);

// On the session host every dev server is the command of a real session of it; else a process of
// its own, whose pid stands in for a pane.
const box = HOST_BACKEND ? createHarness('gdprevhost-') : null;
let driver = null;
let started = 0;

// Resolves { pid, port, session, stop() }. With `nested`, the server is a child of that pid; `from`
// asks for one port (the takeover test binds the same one again), else the kernel picks.
async function devServer(name, { host = '127.0.0.1', nested = false, from = 0 } = {}) {
  const id = `dev-${++started}`;
  const file = P.join(tmp, `${id}.port`);
  const args = [SCRIPT, file, host, name, String(from)].concat(nested ? ['nested'] : []);
  const dev = { session: null, dead: () => false };
  if (driver) {
    await driver.newSession(id, [process.execPath, ...args], { cwd: tmp });
    dev.session = id;
    dev.pid = (await driver.panePids()).get(id)[0];
    dev.stop = () => driver.kill(id).catch(() => {}); // answers once its processes are gone
  } else {
    // Its own process group, so that a grandchild can be stopped too.
    const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', 'ignore', 'inherit'] });
    const gone = new Promise((resolve) => { child.once('exit', resolve); child.once('error', resolve); });
    dev.pid = child.pid;
    dev.dead = () => child.exitCode !== null || child.signalCode !== null;
    dev.stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ } return gone; };
  }
  running.push(dev);
  dev.port = await waitFor(() => {
    if (dev.dead()) throw new Error(`${name} did not start`);
    try { return Number(fs.readFileSync(file, 'utf8')); } catch (e) { return 0; }
  }, { what: `${name} to listen` });
  return dev;
}

const panes = new Map(); // session name -> the dev server in it, or { pid } of another process
// What createInspector() gets from the terminal backend. The session host answers for its own
// sessions, under the names the workspaces here give them.
const terminal = () => (!driver ? null : {
  kind: 'pty',
  ports: async (name) => {
    const at = panes.get(name);
    if (at.session) return driver.ports(at.session);
    return servers.map((server) => ({ port: server.address().port, address: '127.0.0.1', pid: process.pid })); // of this very process
  },
  tree: async () => { const tree = await driver.tree(); return Object.fromEntries([...panes].map(([name, at]) => [name, tree[at.session] || []])); }
});
const workspaces = new Map();

// A port that is free at this moment.
async function freePort() {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  return port;
}

const modules = [];
const logged = [];

// env: the preview variables; by default the listener runs on a free port.
async function boot({ env, cfg = {}, state = 'state', options = {} } = {}) {
  for (let attempt = 0; ; attempt++) {
    const router = createRouter();
    const store = createStore(P.join(tmp, state));
    const events = createEvents();
    const previewPort = env ? Number(env.GHOSTDEV_PREVIEW_PORT) : await freePort();
    const origin = `http://127.0.0.1:${previewPort}`;
    const api = moduleApi('preview', {
      router, store, events, resolvePath: async () => '', projects: {}, sessions: {}, inspector: createInspector({ terminal: terminal() }),
      cfg: Object.assign({ env: env || { GHOSTDEV_PREVIEW_PORT: String(previewPort), GHOSTDEV_PREVIEW_ORIGIN: origin }, port: 9090, canLaunch: true }, cfg),
      workspaces: { get: (id) => workspaces.get(id) || null, list: () => [...workspaces.values()] }
    });
    api.terminal = {
      async panePids() {
        const pids = new Map();
        for (const [name, { pid }] of panes) pids.set(name, [pid]);
        return pids;
      }
    };
    const error = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    let module, ready;
    try {
      module = preview.register(api, Object.assign({ cacheMs: 200 }, options));
      ready = await module.ready;
    } finally { console.error = error; }
    if (!env && !ready && attempt < 5) continue; // somebody took the port meanwhile
    modules.push(module);

    const server = http.createServer((req, res) => router.dispatch(req, res).catch((e) => sendError(req, res, e)));
    const port = await listen(server);
    servers.push(server);

    const send = async (base, method, path, body, headers) => {
      const res = await fetch(`${base}${path}`, {
        method, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body),
        headers: Object.assign({ Connection: 'close' }, method === 'GET' ? {} : { 'X-Ghostdev': '1' }, headers)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) { /* not json */ }
      return { status: res.status, headers: res.headers, text, json };
    };
    const call = (method, path, body, headers) => send(`http://127.0.0.1:${port}`, method, path, body, headers);
    const browse = (path, cookie, method = 'GET') => send(origin, method, path, undefined, cookie ? { Cookie: cookie } : {});
    const ticket = (ws, devPort, headers, more) => call('POST', '/preview/ticket', Object.assign({ ws, port: devPort }, more), headers);
    const list = async (ws) => (await call('GET', `/preview/ports?ws=${ws}`)).json;
    // Open a preview as a browser does: ticket, redirect, cookie.
    const enter = async (ws, devPort) => {
      const issued = await ticket(ws, devPort);
      assert.strictEqual(issued.status, 200, issued.text);
      const reply = await browse(issued.json.url.slice(origin.length));
      assert.strictEqual(reply.status, 303);
      return reply.headers.get('set-cookie').split(';')[0];
    };
    return { call, browse, ticket, list, enter, port, previewPort, origin, module, store, events, api };
  }
}

let one, two, nested, six;
test.before(async () => {
  if (box) driver = await box.hostDriver();
  one = await devServer('one');
  two = await devServer('two');
  nested = await devServer('nested', { nested: true });
  // The kernel may give the IPv6 listener the number an IPv4 one already has (about once in
  // 4000 here): a workspace would then own "the port of another workspace". Ask again.
  const ipv6 = await new Promise((resolve) => {
    const probe = http.createServer().once('error', () => resolve(false)).listen(0, '::1', () => probe.close(() => resolve(true)));
  });
  for (;;) {
    six = ipv6 ? await devServer('six', { host: '::1' }) : null;
    if (!six || ![one, two, nested].some((other) => other.port === six.port)) break;
    await six.stop();
  }
  for (const id of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee']) workspaces.set(id, { id, status: 'ready' });
  workspaces.get('dddddddd').status = 'archived';
  panes.set('gw-aaaaaaaa-1', one);
  panes.set('gw-aaaaaaaa-2', nested);
  if (six) panes.set('gw-aaaaaaaa-3', six);
  panes.set('gw-bbbbbbbb-1', two);
  panes.set('gw-cccccccc-1', { pid: process.pid }); // the server itself
  panes.set('gw-dddddddd-1', one);
  panes.set('g-main', two); // the owner's own session belongs to no workspace
});

// Give the ports back after each test.
test.afterEach(async () => {
  for (const module of modules.splice(0)) module.close();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
});
test.after(async () => {
  await Promise.all(running.map((dev) => dev.stop()));
  if (driver) driver.close();
  if (box) await box.cleanup();
  await rmTree(tmp);
});

test('address parsing', () => {
  assert.strictEqual(parseAddress('0100007F'), '127.0.0.1');
  assert.strictEqual(parseAddress('00000000'), '0.0.0.0');
  assert.strictEqual(parseAddress('00000000000000000000000000000000'), '::');
  assert.strictEqual(parseAddress('00000000000000000000000001000000'), '::1');
  assert.strictEqual(parseAddress('0000000000000000FFFF00000100007F'), '::ffff:127.0.0.1');
  assert.deepStrictEqual(['0.0.0.0', '::', '::1', '127.0.0.53', '::ffff:127.0.0.1', '192.168.1.5', 'fe80:0:0:0:1:2:3:4'].map(loopbackFor),
    ['127.0.0.1', '::1', '::1', '127.0.0.53', '127.0.0.1', null, null]);
});

test('lists what the processes below the sessions of a workspace listen on', async () => {
  const app = await boot();
  const reply = await app.call('GET', '/preview/ports?ws=aaaaaaaa');
  assert.strictEqual(reply.status, 200);
  assert.deepStrictEqual(Object.keys(reply.json).sort(), ['ports', 'proxy', 'ws']);
  assert.deepStrictEqual([reply.json.ws, reply.json.proxy], ['aaaaaaaa', true]);
  const list = reply.json.ports;
  const expected = [one.port, nested.port].concat(six ? [six.port] : []).sort((a, b) => a - b);
  assert.deepStrictEqual(list.map((p) => p.port), expected);
  const first = list.find((p) => p.port === one.port);
  assert.deepStrictEqual(first, {
    port: one.port, pid: one.pid, command: first.command, address: '127.0.0.1',
    url: `${app.origin}/aaaaaaaa/${one.port}/`, keepPrefix: false
  });
  assert.match(first.command, WIN ? /^node\.exe$/i : /dev-server\.js/, 'the command line, or the program where that cannot be read');
  assert.ok(first.command.length <= 200);
  assert.notStrictEqual(list.find((p) => p.port === nested.port).pid, nested.pid, 'the grandchild owns it');
  assert.deepStrictEqual((await app.list('eeeeeeee')).ports, []);
});

test('never lists the server own ports, the preview one, low ports or an excluded one', async () => {
  const app = await boot();
  const seen = (await app.list('cccccccc')).ports.map((p) => p.port);
  assert.ok(!seen.includes(app.port) && !seen.includes(app.previewPort));
  if (!fs.existsSync('/proc/net/tcp')) return; // the rest is about the /proc functions
  const mine = await listPorts([process.pid], { ownPid: process.pid });
  assert.ok(!mine.some((p) => p.port === app.port || p.port === app.previewPort));
  // Seen as somebody else's process, the same listener would be listed.
  const theirs = await listPorts([process.pid], { ownPid: 0 });
  assert.ok(theirs.some((p) => p.port === app.port));
  assert.ok(!(await listPorts([one.pid], { exclude: [one.port] })).length);
  assert.ok(!(await listPorts([one.pid], { minPort: one.port + 1 })).length);
});

test('ports and ticket route errors', async () => {
  const app = await boot();
  assert.strictEqual((await app.call('GET', '/preview/ports')).status, 400);
  assert.strictEqual((await app.call('GET', '/preview/ports?ws=zzzzzzzz')).status, 404);
  assert.strictEqual((await app.call('GET', '/preview/ports?ws=../etc')).status, 404);
  for (const [body, status] of [
    [{ port: one.port }, 400], [{ ws: 'zzzzzzzz', port: one.port }, 404], [{ ws: 'aaaaaaaa' }, 400],
    [{ ws: 'aaaaaaaa', port: '3000' }, 400], [{ ws: 'aaaaaaaa', port: 80 }, 400], [{ ws: 'aaaaaaaa', port: 70000 }, 400]
  ]) assert.strictEqual((await app.call('POST', '/preview/ticket', body)).status, status, JSON.stringify(body));
  assert.strictEqual((await app.ticket('aaaaaaaa', one.port, { 'X-Ghostdev': '0' })).status, 403);
  assert.strictEqual((await app.ticket('aaaaaaaa', one.port, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  // The app itself served from the preview origin: refused.
  const same = await app.ticket('aaaaaaaa', one.port, { Origin: app.origin });
  assert.deepStrictEqual([same.status, same.json.proxy, same.json.sameOrigin, same.json.code], [409, false, true, 'preview.sameOrigin']);
  assert.deepStrictEqual((await app.call('GET', '/preview/ports')).json, { error: 'ws is required', code: 'preview.wsRequired', params: {} });
  assert.strictEqual((await app.call('GET', '/preview/ports?ws=zzzzzzzz')).json.code, 'preview.noWorkspace');
  assert.deepStrictEqual((await app.ticket('aaaaaaaa', 80)).json.params, { min: 1024, max: 65535 });
  assert.strictEqual((await app.ticket('dddddddd', one.port)).json.code, 'preview.archived');
  assert.strictEqual((await app.ticket('aaaaaaaa', 9090)).json.code, 'preview.portForbidden');
  assert.strictEqual((await app.call('POST', '/preview/options', { ws: 'aaaaaaaa', port: one.port })).json.code, 'preview.keepPrefix');
});

test('proxies an allowed port; no ticket for any other', async () => {
  const app = await boot();
  const issued = (await app.ticket('aaaaaaaa', one.port)).json.url;
  assert.match(issued, new RegExp(`^${app.origin}/aaaaaaaa/${one.port}/\\?gdp_ticket=\\d+\\.[\\w-]+\\.[\\w-]+$`));
  const cookie = await app.enter('aaaaaaaa', one.port);
  const ok = await app.browse(`/aaaaaaaa/${one.port}/x?y=1`, cookie);
  assert.deepStrictEqual([ok.status, ok.text], [200, 'one /x?y=1']);
  assert.strictEqual((await app.browse(`/aaaaaaaa/${one.port}/x`)).status, 401);
  assert.strictEqual((await app.browse(`/aaaaaaaa/${nested.port}/`, cookie)).status, 401, 'the cookie is for one port');
  assert.strictEqual((await app.browse(`/aaaaaaaa/${nested.port}/`, await app.enter('aaaaaaaa', nested.port))).text, 'nested /');
  if (six) assert.strictEqual((await app.browse(`/aaaaaaaa/${six.port}/`, await app.enter('aaaaaaaa', six.port))).text, 'six /');

  const refused = async (ws, devPort, what) => {
    assert.strictEqual((await app.ticket(ws, devPort)).status, 403, what);
    assert.strictEqual((await app.browse(`/${ws}/${devPort}/`, cookie)).status, 401, what);
  };
  await refused('aaaaaaaa', two.port, 'a port of another workspace');
  await refused('bbbbbbbb', one.port, 'and the other way round');
  await refused('aaaaaaaa', app.port, 'the API server');
  await refused('cccccccc', app.port, 'the API server, even from a pane of it');
  await refused('cccccccc', app.previewPort, 'the preview listener itself');
  await refused('aaaaaaaa', 19399, 'a port nothing listens on');
  await refused('aaaaaaaa', 9090, 'the configured port');
  await refused('dddddddd', one.port, 'an archived workspace');
  const unlisted = (await app.ticket('aaaaaaaa', two.port)).json;
  assert.deepStrictEqual([unlisted.notListening, unlisted.code, unlisted.params], [true, 'preview.notListening', { port: two.port }]);
});

test('a port that opens is usable at once, one that closes is refused despite the cookie', async () => {
  const app = await boot();
  assert.strictEqual((await app.ticket('eeeeeeee', 19389)).status, 403);
  const late = await devServer('late');
  panes.set('gw-eeeeeeee-1', late);
  await new Promise((r) => setTimeout(r, 600));
  const cookie = await app.enter('eeeeeeee', late.port);
  assert.strictEqual((await app.browse(`/eeeeeeee/${late.port}/`, cookie)).status, 200);
  panes.delete('gw-eeeeeeee-1'); // its session is gone, the process still listens
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual((await app.browse(`/eeeeeeee/${late.port}/`, cookie)).status, 403);
  await late.stop();
});

// SEC-12: a scan is reused for cacheMs, but it approves a listener, not a port number.
test('a port taken over by a process outside the workspace is refused within the cache window', async () => {
  const app = await boot({ options: { cacheMs: 60000 } });
  // Its own port, from the kernel: one probed as free beforehand may be gone when it is bound.
  const mine = await devServer('mine');
  const port = mine.port;
  panes.set('gw-eeeeeeee-2', mine);
  const cookie = await app.enter('eeeeeeee', port);
  assert.strictEqual((await app.browse(`/eeeeeeee/${port}/`, cookie)).text, 'mine /');

  await mine.stop();
  const intruder = await devServer('intruder', { from: port }); // in no session of the workspace
  assert.strictEqual(intruder.port, port, 'the port was free again');
  const reply = await app.browse(`/eeeeeeee/${port}/`, cookie);
  assert.deepStrictEqual([reply.status, reply.text.includes('intruder')], [403, false]);
  await intruder.stop();

  // The workspace's own program restarted on its port is another listener: found by the next
  // scan, which a port that was missing gets after half a second.
  const again = await devServer('again', { from: port });
  assert.strictEqual(again.port, port);
  panes.set('gw-eeeeeeee-2', again);
  await new Promise((r) => setTimeout(r, 600));
  assert.strictEqual((await app.browse(`/eeeeeeee/${port}/`, cookie)).text, 'again /');
  panes.delete('gw-eeeeeeee-2');
  await again.stop();
});

test('options: keepPrefix is validated, persisted and dropped with the workspace', async () => {
  const app = await boot({ state: 'options' });
  const set = (body, headers) => app.call('POST', '/preview/options', body, headers);
  assert.deepStrictEqual((await set({ ws: 'aaaaaaaa', port: one.port, keepPrefix: true })).json, { ws: 'aaaaaaaa', port: one.port, keepPrefix: true });
  const cookie = await app.enter('aaaaaaaa', one.port);
  assert.strictEqual((await app.browse(`/aaaaaaaa/${one.port}/p`, cookie)).text, `one /aaaaaaaa/${one.port}/p`);
  assert.strictEqual((await app.list('aaaaaaaa')).ports.find((p) => p.port === one.port).keepPrefix, true);

  for (const [body, status] of [
    [{ port: one.port, keepPrefix: true }, 400], [{ ws: 'zzzzzzzz', port: one.port, keepPrefix: true }, 404],
    [{ ws: 'aaaaaaaa', port: 80, keepPrefix: true }, 400], [{ ws: 'aaaaaaaa', port: '3000', keepPrefix: true }, 400],
    [{ ws: 'aaaaaaaa', port: 70000, keepPrefix: true }, 400], [{ ws: 'aaaaaaaa', port: one.port }, 400]
  ]) assert.strictEqual((await set(body)).status, status, JSON.stringify(body));
  assert.strictEqual((await set({ ws: 'aaaaaaaa', port: one.port, keepPrefix: true }, { 'X-Ghostdev': '0' })).status, 403);

  await set({ ws: 'aaaaaaaa', port: one.port, keepPrefix: false });
  assert.deepStrictEqual(app.api.store.get('keepPrefix'), {});
  await set({ ws: 'aaaaaaaa', port: one.port, keepPrefix: true });
  app.events.emit('workspace-removed', { id: 'aaaaaaaa' });
  assert.deepStrictEqual(app.api.store.get('keepPrefix'), {});
});

test('the listener closes on shutdown', async () => {
  const app = await boot();
  assert.strictEqual((await app.browse('/aaaaaaaa/19389/')).status, 401);
  app.events.emit('shutdown', {});
  assert.strictEqual(app.module.serving(), false);
  await assert.rejects(app.browse('/aaaaaaaa/19389/'));
  assert.strictEqual((await app.list('bbbbbbbb')).proxy, false);
});

test('without a port the proxy is simply off', async () => {
  logged.length = 0;
  const app = await boot({ env: { GHOSTDEV_PREVIEW_ORIGIN: 'http://127.0.0.1:19349' } });
  assert.deepStrictEqual(logged, []);
  const list = await app.list('bbbbbbbb');
  assert.deepStrictEqual([list.proxy, list.ports[0].port, list.ports[0].url], [false, two.port, null]);
  const ticket = await app.ticket('bbbbbbbb', two.port);
  assert.deepStrictEqual([ticket.status, ticket.json.proxy, ticket.json.code], [409, false, 'preview.off']);
});

test('refuses to start, and says why, when the origin is not a separate one', async (t) => {
  // Held while the refusals are checked: no other process can be the one that answers there.
  const held = await heldPort();
  t.after(held.release);
  const port = held.port;
  const base = { GHOSTDEV_PREVIEW_PORT: String(port) };
  const cases = [
    [base, {}, /ORIGIN is not set/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'preview.example.com' }, {}, /must be an origin/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'ftp://preview.example.com' }, {}, /must be an origin/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'https://dev.example.com/preview' }, {}, /must be an origin/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'http://host:9090' }, {}, /port of the API server/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'https://Dev.Example.com:443', GHOSTDEV_PUBLIC_ORIGIN: 'https://dev.example.com' }, {}, /origin of the app itself/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'http://host:7680' }, { publicOrigin: 'http://other:1 http://host:7680' }, /origin of the app itself/],
    // SEC-15: an app origin written with a path or a user is still the app's origin, and one that cannot be read is not "different".
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'https://dev.example.com', GHOSTDEV_PUBLIC_ORIGIN: 'https://dev.example.com/ghost/' }, {}, /origin of the app itself/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'https://dev.example.com', GHOSTDEV_PUBLIC_ORIGIN: 'https://me@dev.example.com' }, {}, /origin of the app itself/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'https://dev.example.com', GHOSTDEV_PUBLIC_ORIGIN: 'dev.example.com' }, {}, /GHOSTDEV_PUBLIC_ORIGIN has "dev.example.com", which is not an origin/],
    [{ ...base, GHOSTDEV_PREVIEW_ORIGIN: 'https://dev.example.com', GHOSTDEV_PUBLIC_ORIGIN: 'https://other.example.com, //dev.example.com' }, {}, /which is not an origin/],
    [{ GHOSTDEV_PREVIEW_PORT: '9090', GHOSTDEV_PREVIEW_ORIGIN: 'http://host:7690' }, {}, /port of the API server/],
    [{ GHOSTDEV_PREVIEW_PORT: 'x', GHOSTDEV_PREVIEW_ORIGIN: 'http://host:7690' }, {}, /is not a port/]
  ];
  for (const [env, cfg, why] of cases) {
    logged.length = 0;
    const app = await boot({ env, cfg });
    assert.strictEqual(app.module.serving(), false, JSON.stringify(env));
    assert.match(logged.join('\n'), why);
    assert.match(logged.join('\n'), /\[preview\] proxy off/);
    assert.strictEqual((await app.list('bbbbbbbb')).ports[0].url, null);
    assert.strictEqual((await app.ticket('bbbbbbbb', two.port)).status, 409);
  }
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`), 'nothing listens');
  await held.release();

  // A different port on the same host, or another name, is a different origin. On another port
  // than the held one, which connections of other processes may still leave from.
  let free, fine;
  for (let attempt = 0; attempt < 5 && !(fine && fine.module.serving()); attempt++) { // somebody may take the port meanwhile
    free = { GHOSTDEV_PREVIEW_PORT: String(await freePort()) };
    fine = await boot({ env: { ...free, GHOSTDEV_PREVIEW_ORIGIN: 'https://preview.example.com/', GHOSTDEV_PUBLIC_ORIGIN: 'https://dev.example.com' } });
  }
  assert.strictEqual(fine.module.serving(), true);
  assert.strictEqual((await fine.list('bbbbbbbb')).ports[0].url, `https://preview.example.com/bbbbbbbb/${two.port}/`);
  logged.length = 0;
  const taken = await boot({ env: { ...free, GHOSTDEV_PREVIEW_ORIGIN: 'http://host:7690' } });
  assert.strictEqual(taken.module.serving(), false);
  assert.match(logged.join('\n'), /cannot listen/);
  fine.module.close();
});

test('nothing is detected when tmux belongs to another user', async () => {
  const app = await boot({ cfg: { canLaunch: false } });
  assert.deepStrictEqual((await app.list('aaaaaaaa')).ports, []);
});

test('a ticket with pick: for the embedded panel only, from an address of the app, with the nonce of the picker', async () => {
  const app = await boot();
  const ws = 'aaaaaaaa';
  const from = { Origin: 'http://192.0.2.7:7680' };
  assert.strictEqual((await app.ticket(ws, one.port, from, { embed: true, pick: 'yes' })).json.code, 'preview.pick');
  assert.strictEqual((await app.ticket(ws, one.port, from, { pick: true })).json.code, 'preview.pickEmbed');
  assert.strictEqual((await app.ticket(ws, one.port, from, { embed: false, pick: true })).json.code, 'preview.pickEmbed');
  // The picker is told one address to report to: a request that names none gets no picker.
  assert.strictEqual((await app.ticket(ws, one.port, {}, { embed: true, pick: true })).json.code, 'preview.pickOrigin');
  assert.strictEqual((await app.ticket(ws, one.port, { Origin: 'null' }, { embed: true, pick: true })).json.code, 'preview.pickOrigin');
  assert.strictEqual((await app.ticket(ws, two.port, from, { embed: true, pick: true })).status, 403, 'a port of another workspace');
  // Without pick the answer is as before.
  assert.deepStrictEqual(Object.keys((await app.ticket(ws, one.port, from, { embed: true })).json), ['url']);
  assert.deepStrictEqual(Object.keys((await app.ticket(ws, one.port, from, { embed: true, pick: false })).json), ['url']);

  const issued = await app.ticket(ws, one.port, from, { embed: true, pick: true });
  assert.strictEqual(issued.status, 200, issued.text);
  assert.match(issued.json.pick, /^[\w-]{24}$/);
  assert.notStrictEqual((await app.ticket(ws, one.port, from, { embed: true, pick: true })).json.pick, issued.json.pick, 'one nonce per pick');
  assert.ok(!issued.json.url.includes(issued.json.pick), 'the nonce is not in the address the frame loads');
  // This program answers with no content type, so there is nothing to add the picker to: the
  // answer is its own, byte for byte (pages that do get it: preview-pick.test.js).
  const entry = await app.browse(issued.json.url.slice(app.origin.length));
  assert.strictEqual(entry.status, 303);
  const landed = await fetch(`${app.origin}${entry.headers.get('location')}`, {
    headers: { Cookie: entry.headers.get('set-cookie').split(';')[0], 'Sec-Fetch-Dest': 'iframe', Accept: 'text/html', Connection: 'close' }
  });
  assert.strictEqual(await landed.text(), 'one /');
});

test('a ticket for the embedded panel: where it lands, and who may then frame the preview', async () => {
  const app = await boot({ env: undefined, cfg: { publicOrigin: 'https://dev.example.com' } });
  const ws = 'aaaaaaaa';
  const cookie = await app.enter(ws, one.port);
  const framers = async () => (await app.browse(`/${ws}/${one.port}/`, cookie)).headers.get('content-security-policy');
  assert.strictEqual(await framers(), "frame-ancestors 'self' https://dev.example.com", 'the configured address of the app');

  // A tab ticket teaches nothing; a panel ticket adds the address the app was asked from.
  await app.ticket(ws, one.port, { Origin: 'http://192.0.2.7:7680' });
  assert.strictEqual(await framers(), "frame-ancestors 'self' https://dev.example.com");
  const issued = await app.ticket(ws, one.port, { Origin: 'http://192.0.2.7:7680' }, { embed: true, path: '/docs/a%20b?x=1&y' });
  assert.match(issued.json.url, new RegExp(`^${app.origin}/${ws}/${one.port}/docs/a%20b\\?x=1&y&gdp_ticket=\\d+\\.[\\w-]+\\.[\\w-]+\\.f$`));
  assert.strictEqual(await framers(), "frame-ancestors 'self' https://dev.example.com http://192.0.2.7:7680");
  const entry = await app.browse(issued.json.url.slice(app.origin.length));
  assert.deepStrictEqual([entry.status, entry.headers.get('location')], [303, `/${ws}/${one.port}/docs/a%20b?x=1&y`]);
  const landed = await app.browse(entry.headers.get('location'), entry.headers.get('set-cookie').split(';')[0]);
  assert.deepStrictEqual([landed.status, landed.text], [200, 'one /docs/a%20b?x=1&y']);
  assert.match((await app.ticket(ws, one.port, {}, { path: '/?' })).json.url, new RegExp(`/${one.port}/\\?gdp_ticket=`));

  // Never the preview origin itself, nothing that is not an origin, and no request the API refuses.
  assert.strictEqual((await app.ticket(ws, one.port, { Origin: app.origin }, { embed: true })).status, 409);
  for (const origin of ['null', 'https://evil.example/path', 'javascript:alert(1)', 'https://a.example https://b.example']) {
    assert.strictEqual((await app.ticket(ws, one.port, { Origin: origin }, { embed: true })).status, 200, origin);
  }
  assert.strictEqual((await app.ticket(ws, one.port, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, { embed: true })).status, 403);
  assert.strictEqual((await app.ticket(ws, one.port, { Origin: 'https://evil.example', 'X-Ghostdev': '0' }, { embed: true })).status, 403);
  assert.strictEqual((await app.ticket(ws, two.port, { Origin: 'https://evil.example' }, { embed: true })).status, 403, 'a port of another workspace');
  assert.strictEqual(await framers(), "frame-ancestors 'self' https://dev.example.com http://192.0.2.7:7680");

  // The list of learnt addresses is bounded; the configured one stays.
  for (let i = 0; i < 12; i++) await app.ticket(ws, one.port, { Origin: `https://app${i}.example` }, { embed: true });
  const kept = (await framers()).split(' ');
  assert.strictEqual(kept.length, 2 + 1 + 8);
  assert.ok(kept.includes('https://dev.example.com') && kept.includes('https://app11.example') && !kept.includes('http://192.0.2.7:7680'));

  // The path cannot leave the workspace and port, nor carry a fragment or another address.
  for (const path of ['', 'x', 'http://evil.example/', '/a b', '/a#b', '/a\\b', '/a?b#c', '/../../zzzzzzzz/1/', '/a/./b', '/a/%2E%2e/b', '/..', 5, null, '/' + 'a'.repeat(2048)]) {
    const refused = await app.ticket(ws, one.port, {}, { path });
    assert.deepStrictEqual([refused.status, refused.json.code], [400, 'preview.path'], String(path).slice(0, 20));
  }
  assert.strictEqual((await app.ticket(ws, one.port, {}, { path: '/..a/.b/c..' })).status, 200);
  assert.strictEqual((await app.ticket(ws, one.port, {}, { embed: 'yes' })).json.code, 'preview.embed');
});

test('the preview address itself tells a person there is no page; a program gets the plain 404', async () => {
  const app = await boot();
  const asBrowser = await fetch(`${app.origin}/`, { headers: { Accept: 'text/html,application/xhtml+xml', Connection: 'close' } });
  const page = await asBrowser.text();
  assert.strictEqual(asBrowser.status, 404);
  assert.match(asBrowser.headers.get('content-type'), /^text\/html/);
  assert.match(page, /only serves the previews of ghostdev workspaces/);
  assert.match(asBrowser.headers.get('content-security-policy'), /default-src 'none'/);
  const asProgram = await app.browse('/');
  assert.deepStrictEqual([asProgram.status, asProgram.json], [404, { error: 'not found' }]);
  // Nothing is learnt about a workspace or a port this way.
  assert.strictEqual((await fetch(`${app.origin}/aaaaaaaa/1/`, { headers: { Accept: 'text/html', Connection: 'close' } })).status, 401);
});
