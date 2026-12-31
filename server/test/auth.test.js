'use strict';
// The built-in sign-in (lib/auth.js): off by default and then invisible; with
// GHOSTDEV_AUTH=password nothing but the documented exceptions answers without a session.
const test = require('node:test');
const assert = require('node:assert');
const { assertMode } = require('./helpers/platform');
const fs = require('fs');
const net = require('net');
const P = require('path');
const { execFile } = require('child_process');
const auth = require('../lib/auth');
const { createAccess } = require('../modules/preview/access');
const { createHarness, waitFor } = require('./helpers/server-harness');

const h = createHarness('gdauth-');
const STATE = h.env.GHOSTDEV_STATE_DIR;
const USER = 'nora', PASSWORD = 'correct horse battery staple';
const FAST = { N: 1 << 14 }; // real scrypt, cheaper than the default so the suite stays quick
const WEB = P.join(__dirname, '..', '..', 'web');
const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');

// A clock the tests move: sessions expire and waits pass without sleeping.
let offset = 0;
const now = () => Date.now() + offset;
const advance = (ms) => { offset += ms; };
const HOUR = 3600 * 1000;

const setPassword = (password = PASSWORD, user = USER) => auth.setPassword(STATE, { user, password, scrypt: FAST });
const boot = (env = {}, options = {}) => h.boot(Object.assign({ GHOSTDEV_AUTH: 'password' }, env), Object.assign({ authNow: now }, options));
const cookieOf = (res) => String((res.headers['set-cookie'] || [])[0] || '').split(';')[0];
const login = (app, { user = USER, password = PASSWORD, headers = {} } = {}) => app.api('POST', '/auth/login', { body: { user, password }, headers });
async function signIn(app, options) {
  const res = await login(app, options);
  assert.strictEqual(res.status, 200, res.text);
  return cookieOf(res);
}
const refused = (res, what) => {
  assert.strictEqual(res.status, 401, `${what}: ${res.status} ${res.text}`);
  assert.strictEqual(res.json && res.json.code, 'auth.required', `${what}: ${res.text}`);
};

test.before(() => setPassword());
test.after(() => h.cleanup());

test('off, the default: no route asks for anything and nothing is written', async () => {
  const app = await h.boot();
  try {
    assert.strictEqual(app.server.config.auth.mode, 'off');
    assert.deepStrictEqual((await app.api('GET', '/auth/status')).json, { mode: 'off', authenticated: true });
    assert.strictEqual((await app.api('GET', '/sessions')).status, 200);
    assert.strictEqual((await app.api('GET', '/workspaces')).status, 200);
    assert.strictEqual((await app.post('/sessions/watching', { client: 'c1', sessions: [] })).status, 200);
    assert.strictEqual((await app.api('GET', '/auth/check')).status, 204);
    const off = await login(app);
    assert.deepStrictEqual([off.status, off.json.code, off.headers['set-cookie']], [404, 'auth.off', undefined]);
    assert.strictEqual((await app.post('/auth/logout')).headers['set-cookie'], undefined);
    const stream = app.subscribe();
    await stream.wait('sessions');
    stream.close();
    // A cookie of an earlier life means nothing, and no file of the sign-in appears.
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: 'gd_session=whatever' } })).status, 200);
    assert.strictEqual(fs.existsSync(P.join(STATE, auth.LOCAL_FILE)), false);
    assert.strictEqual(fs.existsSync(P.join(STATE, auth.SESSIONS_FILE)), false);
  } finally { await app.close(); }
});

test('an unknown way of signing in stops the server instead of leaving it open', () => {
  assert.throws(() => auth.authConfig({ GHOSTDEV_AUTH: 'passwrod' }), /GHOSTDEV_AUTH must be off, password or proxy/);
  assert.strictEqual(auth.authConfig({}).mode, 'off');
  assert.strictEqual(auth.authConfig({ GHOSTDEV_AUTH: ' Password ' }).mode, 'password');
});

test('without a session every browser route is refused, whatever it is', async () => {
  const app = await boot();
  try {
    const open = new Set(['/healthz', '/auth/status', '/auth/login', '/auth/logout', '/auth/check', '/auth/invite', '/auth/accept']);
    const routes = app.server.app.routes();
    const browser = routes.filter((r) => r.kind === 'browser' && !open.has(r.path));
    assert.ok(browser.length > 100, `only ${browser.length} routes found`);
    for (const { method, path } of browser) refused(await app.api(method, path, method === 'GET' ? {} : { body: {} }), `${method} ${path}`);
    // What does not exist is not told apart from what does, and a wrong method neither.
    refused(await app.api('GET', '/nowhere'), 'unknown path');
    refused(await app.api('POST', '/sessions', { body: {} }), 'wrong method');
    refused(await app.api('GET', '/agent/nowhere'), 'unknown path under /agent/');
    // Without the CSRF header the answer is still "sign in", not a hint about the header.
    refused(await app.api('POST', '/sessions/kill', { body: { s: 'x' }, headers: { 'X-Ghostdev': '0' } }), 'no header');
    // A cookie that was never issued, in either name.
    const fake = 'A'.repeat(43);
    refused(await app.api('GET', '/sessions', { headers: { Cookie: `gd_session=${fake}; __Host-gd_session=${fake}` } }), 'made-up cookie');

    // The event stream is not opened.
    const stream = app.subscribe();
    await waitFor(() => stream.status() || stream.closed(), { what: 'the stream to be answered' });
    assert.strictEqual(stream.status(), 401);
    assert.doesNotMatch(stream.raw(), /event:/);
    stream.close();

    // The terminal. Behind nginx every request under /tty, the websocket handshake included,
    // first asks /auth/check; this server itself upgrades nothing.
    const check = await app.api('GET', '/auth/check', { headers: { Upgrade: 'websocket', Connection: 'Upgrade', 'X-Original-URI': '/tty/ws' } });
    assert.deepStrictEqual([check.status, check.text], [401, '']);
    const answer = await new Promise((resolve) => {
      const socket = net.connect(app.port, '127.0.0.1', () => socket.write('GET /tty/ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
      let text = '';
      socket.on('data', (chunk) => { text += chunk; });
      socket.on('close', () => resolve(text));
      socket.on('error', () => resolve(text));
      setTimeout(() => socket.destroy(), 2000).unref();
    });
    assert.doesNotMatch(answer, /^HTTP\/1\.1 101/);

    // What stays open says nothing about the machine beyond what it said before.
    assert.strictEqual((await app.api('GET', '/healthz')).status, 200);
    assert.deepStrictEqual((await app.api('GET', '/auth/status')).json, { mode: 'password', configured: true, authenticated: false, proxiedTerminal: true });
  } finally { await app.close(); }
});

test('the only routes let through are the ones that check a secret of their own, and they still do', async () => {
  const app = await boot();
  try {
    const routes = app.server.app.routes();
    // docs/SECURITY.md lists these. A new one must be added there and here.
    assert.deepStrictEqual(routes.filter((r) => r.kind === 'hook').map((r) => `${r.method} ${r.path}`).sort(),
      ['DELETE /peer/call', 'GET /peer/call', 'GET /peer/hello', 'PATCH /peer/call', 'POST /agent/start-here', 'POST /automations/webhook', 'POST /hooks/claude', 'POST /hooks/statusline',
        'POST /peer/call', 'POST /peer/leave', 'POST /peer/pair', 'PUT /peer/call']);
    // Pages of agents: only for whoever has the secret in the address, and only to read
    // (artifacts.test.js has the rest).
    assert.deepStrictEqual(routes.filter((r) => r.kind === 'public').map((r) => `${r.method} ${r.path}`), ['GET /artifacts/page/*']);
    for (const path of ['/artifacts/page/', '/artifacts/page/nope/', `/artifacts/page/${'A'.repeat(43)}/`]) assert.strictEqual((await app.api('GET', path)).status, 404, path);
    refused(await app.api('POST', '/artifacts/page/nope/', { body: {} }), 'writing below the open prefix');
    for (const path of ['/artifacts/page', '/artifacts/pages/x', '/artifacts/page/../../sessions/../artifacts', '//artifacts/page/x', '/Artifacts/page/x']) if (!path.startsWith('/artifacts/page/')) refused(await app.api('GET', path), path);
    // Other machines: as if they did not exist until one is let in (machines.test.js has the rest).
    for (const { method, path } of routes.filter((r) => r.path.startsWith('/peer/'))) {
      const res = await app.api(method, `${path}?call=/sessions`, { body: method === 'GET' ? undefined : {}, headers: { 'X-Ghostdev-Machine': 'nope' } });
      assert.strictEqual(res.status, 404, `${method} ${path}: ${res.status} ${res.text}`);
    }
    const agents = routes.filter((r) => r.kind === 'agent');
    assert.ok(agents.length > 10 && agents.every((r) => r.path.startsWith('/agent/')), 'agent routes live under /agent/');
    for (const { method, path } of agents) {
      const res = await app.api(method, path, { body: method === 'GET' ? undefined : {}, headers: { 'X-Ghostdev-Agent': 'nope' } });
      assert.ok([401, 403].includes(res.status) && res.json.code !== 'auth.required', `${method} ${path}: ${res.status} ${res.text}`);
    }
    const here = await app.api('POST', '/agent/start-here', { body: { agent: 'claude', cwd: '/', pids: [2] }, headers: { 'X-Ghostdev-Here': 'nope' } });
    assert.deepStrictEqual([here.status, here.json.code], [403, 'here.refused']);
    for (const path of ['/hooks/claude?s=x', '/hooks/statusline?s=x', '/automations/webhook?id=nope']) {
      const res = await app.api('POST', path, { body: {}, headers: { 'X-Ghostdev': '0', 'X-Ghostdev-Hook': 'nope' } });
      assert.ok([401, 403, 404].includes(res.status) && (!res.json || res.json.code !== 'auth.required'), `${path}: ${res.status} ${res.text}`);
    }
  } finally { await app.close(); }
});

test('signing in: one answer for every wrong combination, and a cookie scripts cannot read', async () => {
  const app = await boot();
  try {
    const wrongPassword = await login(app, { password: 'not the password' });
    const wrongUser = await login(app, { user: 'someone', headers: { 'X-Forwarded-For': '198.51.100.1' } });
    const both = await login(app, { user: '', password: '', headers: { 'X-Forwarded-For': '198.51.100.2' } });
    for (const res of [wrongPassword, wrongUser, both]) {
      assert.deepStrictEqual([res.status, res.json, res.headers['set-cookie']], [401, { error: 'wrong user or password', code: 'auth.invalid', params: {} }, undefined]);
    }
    // Neither a missing header nor a body that is not JSON gets as far as the password.
    assert.strictEqual((await app.api('POST', '/auth/login', { body: { user: USER, password: PASSWORD }, headers: { 'X-Ghostdev': '0' } })).status, 403);
    assert.strictEqual((await app.api('POST', '/auth/login', { body: { user: USER, password: PASSWORD }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);

    const ok = await login(app);
    assert.strictEqual(ok.status, 200, ok.text);
    assert.deepStrictEqual([ok.json.ok, ok.json.user], [true, USER]);
    const line = ok.headers['set-cookie'][0];
    assert.match(line, /^gd_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
    assert.doesNotMatch(ok.text, new RegExp(cookieOf(ok).split('=')[1]));
    const cookie = cookieOf(ok);
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: cookie } })).status, 200);
    assert.strictEqual((await app.api('GET', '/auth/check', { headers: { Cookie: cookie } })).status, 204);
    const status = (await app.api('GET', '/auth/status', { headers: { Cookie: cookie } })).json;
    assert.deepStrictEqual([status.authenticated, status.user, status.expires > now()], [true, USER, true]);
    // State-changing requests still need the CSRF header.
    assert.strictEqual((await app.api('POST', '/sessions/watching', { body: { client: 'c1', sessions: [] }, headers: { Cookie: cookie, 'X-Ghostdev': '0' } })).status, 403);
    const stream = h.request(app.port, 'GET', '/events', { headers: { Cookie: cookie } }).catch(() => null);
    stream.catch(() => {});

    // Behind a proxy that says the browser spoke https, the cookie is for https only.
    const secure = await login(app, { headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '198.51.100.3' } });
    assert.match(secure.headers['set-cookie'][0], /^__Host-gd_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/);
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: cookieOf(secure) } })).status, 200);
  } finally { await app.close(); }
});

test('GHOSTDEV_PUBLIC_ORIGIN over https makes the cookie Secure whatever the proxy says', async () => {
  const app = await boot({ GHOSTDEV_PUBLIC_ORIGIN: 'https://dev.example' });
  try {
    assert.match((await login(app)).headers['set-cookie'][0], /^__Host-gd_session=.*; Secure$/);
  } finally { await app.close(); }
});

test('session fixation: a cookie brought to the sign-in is never the session', async () => {
  const app = await boot();
  try {
    const planted = 'B'.repeat(43);
    const res = await login(app, { headers: { Cookie: `gd_session=${planted}` } });
    assert.strictEqual(res.status, 200);
    const issued = cookieOf(res);
    assert.notStrictEqual(issued, `gd_session=${planted}`);
    refused(await app.api('GET', '/sessions', { headers: { Cookie: `gd_session=${planted}` } }), 'the planted value');
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: issued } })).status, 200);
    // A failed sign-in sets nothing, so a planted cookie cannot become one that way either.
    const failed = await login(app, { password: 'wrong wrong wrong', headers: { Cookie: `gd_session=${planted}` } });
    assert.deepStrictEqual([failed.status, failed.headers['set-cookie']], [401, undefined]);
    // Signing in again replaces the session: the earlier token stops working.
    const again = cookieOf(await login(app, { headers: { Cookie: issued } }));
    assert.notStrictEqual(again, issued);
    refused(await app.api('GET', '/sessions', { headers: { Cookie: issued } }), 'the replaced session');
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: again } })).status, 200);
  } finally { await app.close(); }
});

test('signing out ends that session and its open streams; "everywhere" ends them all', async () => {
  const app = await boot();
  try {
    const one = await signIn(app), two = await signIn(app), three = await signIn(app);
    const open = (cookie) => {
      const state = { closed: false, status: 0 };
      const req = require('http').request({ host: '127.0.0.1', port: app.port, path: '/events', headers: { Cookie: cookie }, agent: false }, (res) => {
        state.status = res.statusCode;
        res.resume();
        res.on('close', () => { state.closed = true; });
      });
      req.on('error', () => { state.closed = true; });
      req.end();
      return state;
    };
    const streamOne = open(one), streamTwo = open(two);
    await waitFor(() => streamOne.status === 200 && streamTwo.status === 200, { what: 'both streams' });

    const out = await app.api('POST', '/auth/logout', { headers: { Cookie: one } });
    assert.strictEqual(out.status, 200);
    assert.ok(out.headers['set-cookie'].every((line) => /Max-Age=0/.test(line)) && out.headers['set-cookie'].length === 2);
    refused(await app.api('GET', '/sessions', { headers: { Cookie: one } }), 'after signing out');
    await waitFor(() => streamOne.closed, { what: 'the stream of the session that signed out' });
    assert.strictEqual(streamTwo.closed, false);
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: two } })).status, 200);

    refused(await app.api('POST', '/auth/logout-all', {}), 'signing everyone out without a session');
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: three } })).status, 200);
    const all = await app.api('POST', '/auth/logout-all', { headers: { Cookie: two } });
    // Sessions of the tests above were read back from the state directory: they end as well.
    assert.deepStrictEqual([all.status, all.json.ok, all.json.ended >= 2], [200, true, true]);
    for (const cookie of [two, three]) refused(await app.api('GET', '/sessions', { headers: { Cookie: cookie } }), 'after signing out everywhere');
    await waitFor(() => streamTwo.closed, { what: 'the remaining stream' });
    // Signing out twice, or with nothing, is not an error.
    assert.strictEqual((await app.api('POST', '/auth/logout', { headers: { Cookie: one } })).status, 200);
  } finally { await app.close(); }
});

test('attempts are limited per address, with a wait that grows', async () => {
  const app = await boot();
  const from = (address) => ({ 'X-Forwarded-For': address });
  const attempt = (address, password = 'guess guess guess') => login(app, { password, headers: from(address) });
  try {
    for (let i = 0; i < 5; i++) assert.strictEqual((await attempt('203.0.113.5')).status, 401, `failure ${i + 1}`);
    // The sixth is not even looked at: the right password waits too.
    const locked = await attempt('203.0.113.5', PASSWORD);
    assert.deepStrictEqual([locked.status, locked.json.code, locked.headers['retry-after'], locked.headers['set-cookie']], [429, 'auth.throttled', '5', undefined]);
    assert.strictEqual(locked.json.retryAfter, 5);
    // What the client claims further left in X-Forwarded-For does not move it to another count.
    assert.strictEqual((await login(app, { headers: from('10.9.9.9, 203.0.113.5') })).status, 429);
    // Another address is not held up.
    assert.strictEqual((await attempt('203.0.113.6', PASSWORD)).status, 200);

    const waits = [];
    for (let i = 0; i < 4; i++) {
      advance(Number((await attempt('203.0.113.5')).headers['retry-after']) * 1000 + 100);
      assert.strictEqual((await attempt('203.0.113.5')).status, 401, 'after the wait one more try is taken');
      waits.push(Number((await attempt('203.0.113.5')).headers['retry-after']));
    }
    assert.deepStrictEqual(waits, [10, 20, 40, 80]);
    for (let i = 0; i < 12; i++) {
      advance(16 * 60 * 1000);
      await attempt('203.0.113.5');
    }
    assert.strictEqual((await attempt('203.0.113.5')).headers['retry-after'], '900', 'the wait stops growing at 15 minutes');
    // After the wait the right password works, and the count starts again.
    advance(16 * 60 * 1000);
    assert.strictEqual((await attempt('203.0.113.5', PASSWORD)).status, 200);
    assert.strictEqual((await attempt('203.0.113.5')).status, 401);
    assert.strictEqual((await attempt('203.0.113.5', PASSWORD)).status, 200);

    // IPv6: the whole /64 is one caller.
    for (let i = 0; i < 5; i++) assert.strictEqual((await attempt(`2001:db8:1:2::${i + 1}`)).status, 401);
    assert.strictEqual((await attempt('2001:db8:1:2:ffff::9', PASSWORD)).status, 429);
    assert.strictEqual((await attempt('2001:db8:1:3::1', PASSWORD)).status, 200);
  } finally { await app.close(); }
});

test('many addresses failing together are slowed down as one', async () => {
  const app = await boot();
  try {
    advance(2 * HOUR); // away from the failures of the tests above
    for (let i = 0; i < 60; i++) assert.strictEqual((await login(app, { user: `nobody${i}`, password: 'guess guess guess', headers: { 'X-Forwarded-For': `192.0.2.${i + 1}` } })).status, 401);
    const res = await login(app, { headers: { 'X-Forwarded-For': '192.0.2.200' } });
    assert.deepStrictEqual([res.status, res.json.code], [429, 'auth.throttled']);
    advance(61 * 1000);
    assert.strictEqual((await login(app, { headers: { 'X-Forwarded-For': '192.0.2.200' } })).status, 200);
  } finally { await app.close(); }
});

test('which address counts: only what our own proxies wrote', () => {
  const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} });
  assert.strictEqual(auth.clientAddress(req('127.0.0.1', '1.1.1.1, 203.0.113.7'), 1), '203.0.113.7');
  assert.strictEqual(auth.clientAddress(req('127.0.0.1', '1.1.1.1, 203.0.113.7, 10.0.0.2'), 2), '203.0.113.7');
  assert.strictEqual(auth.clientAddress(req('127.0.0.1', '203.0.113.7'), 3), '203.0.113.7');
  assert.strictEqual(auth.clientAddress(req('127.0.0.1'), 1), '127.0.0.1');
  // Not from this machine: the header is the caller's own word and is ignored.
  assert.strictEqual(auth.clientAddress(req('198.51.100.9', '1.1.1.1'), 1), '198.51.100.9');
  assert.strictEqual(auth.clientAddress(req('127.0.0.1', '1.1.1.1'), 0), '127.0.0.1');
  assert.strictEqual(auth.clientAddress(req('::ffff:198.51.100.9'), 1), '198.51.100.9');
  assert.strictEqual(auth.clientAddress(req('127.0.0.1', 'not an address'), 1), 'unknown');
});

test('sessions expire: unused for too long, or too old', async () => {
  const app = await boot({ GHOSTDEV_AUTH_SESSION_HOURS: '48', GHOSTDEV_AUTH_IDLE_HOURS: '10' });
  try {
    const idle = await signIn(app);
    advance(9 * HOUR);
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: idle } })).status, 200, 'used within the limit');
    advance(9 * HOUR);
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: idle } })).status, 200, 'each use counts again');
    advance(10 * HOUR + 1000);
    refused(await app.api('GET', '/sessions', { headers: { Cookie: idle } }), 'unused for longer than the limit');
    assert.strictEqual((await app.api('GET', '/auth/check', { headers: { Cookie: idle } })).status, 401);
    assert.strictEqual((await app.api('GET', '/auth/status', { headers: { Cookie: idle } })).json.authenticated, false);

    // Used every few hours, it still ends 48 hours after signing in.
    const old = await signIn(app);
    for (let i = 0; i < 9; i++) {
      advance(5 * HOUR);
      assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: old } })).status, 200, `hour ${5 * (i + 1)}`);
    }
    advance(5 * HOUR);
    refused(await app.api('GET', '/sessions', { headers: { Cookie: old } }), 'older than the limit');

    // An open stream of a session that expires is closed by the sweep, without a request.
    const live = await signIn(app);
    const state = { closed: false, status: 0 };
    const req = require('http').request({ host: '127.0.0.1', port: app.port, path: '/events', headers: { Cookie: live }, agent: false }, (res) => {
      state.status = res.statusCode;
      res.resume();
      res.on('close', () => { state.closed = true; });
    });
    req.on('error', () => { state.closed = true; });
    req.end();
    await waitFor(() => state.status === 200, { what: 'the stream' });
    advance(11 * HOUR);
    app.server.app.auth.sweep();
    await waitFor(() => state.closed, { what: 'the stream of the expired session to close' });
  } finally { await app.close(); }
});

test('sessions survive a restart as hashes; a new password or "logout-all" from the CLI ends them', async () => {
  let app = await boot();
  const cookie = await signIn(app);
  const token = cookie.split('=')[1];
  await app.close();
  const stored = fs.readFileSync(P.join(STATE, auth.SESSIONS_FILE), 'utf8');
  assert.ok(!stored.includes(token), 'the token itself is never written');
  for (const name of [auth.FILE, auth.SESSIONS_FILE]) assertMode(P.join(STATE, name), 0o600, name);
  const saved = fs.readFileSync(P.join(STATE, auth.FILE), 'utf8');
  assert.ok(!saved.includes(PASSWORD) && JSON.parse(saved).scrypt.hash.length > 40, 'only a scrypt hash is kept');

  app = await boot();
  try {
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { Cookie: cookie } })).status, 200, 'still signed in after a restart');
    assert.strictEqual(auth.revokeAll(STATE), true);
    advance(2000); // the file is looked at once a second at most
    refused(await app.api('GET', '/sessions', { headers: { Cookie: cookie } }), 'after logout-all from the command line');
    const next = await signIn(app);
    await setPassword('a different password');
    advance(2000);
    refused(await app.api('GET', '/sessions', { headers: { Cookie: next } }), 'after the password changed');
    assert.strictEqual((await login(app, { headers: { 'X-Forwarded-For': '203.0.113.50' } })).status, 401, 'the old password');
    assert.strictEqual((await login(app, { password: 'a different password', headers: { 'X-Forwarded-For': '203.0.113.50' } })).status, 200);
  } finally {
    await app.close();
    await setPassword();
  }
});

test('no password yet: nobody gets in, and the answer says what to do', async () => {
  fs.renameSync(P.join(STATE, auth.FILE), P.join(STATE, 'auth.json.aside'));
  const app = await boot();
  try {
    refused(await app.api('GET', '/sessions'), 'with no password set');
    assert.strictEqual((await app.api('GET', '/auth/status')).json.configured, false);
    const res = await login(app);
    assert.deepStrictEqual([res.status, res.json.code, res.headers['set-cookie']], [503, 'auth.notConfigured', undefined]);
    // A file that is not what the CLI writes counts as none.
    fs.writeFileSync(P.join(STATE, auth.FILE), JSON.stringify({ user: USER, epoch: 'x', scrypt: { N: 2, r: 8, p: 1, salt: '', hash: '' } }));
    advance(2000);
    assert.strictEqual((await login(app)).status, 503);
  } finally {
    await app.close();
    fs.renameSync(P.join(STATE, 'auth.json.aside'), P.join(STATE, auth.FILE));
  }
});

test('programs of this machine and user show the local token instead of a session', async () => {
  const app = await boot();
  try {
    const file = P.join(STATE, auth.LOCAL_FILE);
    assertMode(file, 0o600);
    const token = fs.readFileSync(file, 'utf8').trim();
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { 'X-Ghostdev-Local': token } })).status, 200);
    assert.strictEqual((await app.api('POST', '/sessions/watching', { body: { client: 'c1', sessions: [] }, headers: { 'X-Ghostdev-Local': token } })).status, 200);
    refused(await app.api('GET', '/sessions', { headers: { 'X-Ghostdev-Local': token + 'x' } }), 'a wrong token');
    // Through the proxy (it always adds this header) the token is worth nothing.
    refused(await app.api('GET', '/sessions', { headers: { 'X-Ghostdev-Local': token, 'X-Forwarded-For': '203.0.113.9' } }), 'the token from outside');
    // It is not a browser session: nginx's question about the terminal is still "no".
    assert.strictEqual((await app.api('GET', '/auth/check', { headers: { 'X-Ghostdev-Local': token } })).status, 401);
  } finally { await app.close(); }
  assert.strictEqual(fs.existsSync(P.join(STATE, auth.LOCAL_FILE)), false, 'removed when the server stops');
});

test('with the gateway: the interface loads, the API and the terminal ticket wait for the sign-in', async () => {
  const app = await boot({}, { webRoot: WEB });
  const at = (path, opts = {}) => app.api(opts.method || 'GET', path, Object.assign({}, opts, { headers: Object.assign({ Host: `127.0.0.1:${app.port}` }, opts.headers) }));
  try {
    // The page that shows the sign-in is public code; nothing of the machine is in it.
    assert.strictEqual((await at('/')).status, 200);
    assert.strictEqual((await at('/js/main.js')).status, 200);
    assert.strictEqual((await at('/api/healthz')).status, 200);
    refused(await at('/api/sessions'), 'the API through the gateway');
    refused(await at('/api/tty/ticket', { method: 'POST' }), 'the terminal ticket');
    refused(await at('/api/events'), 'the event stream through the gateway');
    assert.strictEqual((await at('/api/auth/status')).json.proxiedTerminal, false);
    const res = await at('/api/auth/login', { method: 'POST', body: { user: USER, password: PASSWORD } });
    assert.strictEqual(res.status, 200, res.text);
    const cookie = cookieOf(res);
    assert.strictEqual((await at('/api/sessions', { headers: { Cookie: cookie } })).status, 200);
    const ticket = await at('/api/tty/ticket', { method: 'POST', headers: { Cookie: cookie } });
    assert.notStrictEqual(ticket.status, 401, ticket.text); // tmux has no websocket of its own: 501, but past the gate
  } finally { await app.close(); }
});

test('a preview lasts as long as the session that opened it', () => {
  const live = new Set(['a'.repeat(64)]);
  const access = createAccess({ bound: true, isAlive: (s) => live.has(s) });
  const session = 'a'.repeat(64);
  assert.throws(() => access.ticket('abcd1234', 3000), /needs the session/);
  const ticket = access.ticket('abcd1234', 3000, { session });
  assert.strictEqual(access.sessionOf(ticket), session);
  assert.strictEqual(access.redeem('abcd1234', 3000, ticket), true);
  const cookie = access.cookie('abcd1234', 3000, { session }).split(';')[0];
  assert.strictEqual(access.allows(cookie, 'abcd1234', 3000), true);
  // Another session's name on the same cookie does not verify.
  assert.strictEqual(access.allows(cookie.replace(/a{64}$/, 'b'.repeat(64)), 'abcd1234', 3000), false);
  const pending = access.ticket('abcd1234', 3000, { session });
  live.clear();
  assert.strictEqual(access.allows(cookie, 'abcd1234', 3000), false, 'the cookie ends with the session');
  assert.strictEqual(access.redeem('abcd1234', 3000, pending), false, 'and so does a ticket not yet used');
  // Without the sign-in nothing changes: the formats of before.
  const plain = createAccess();
  const old = plain.ticket('abcd1234', 3000);
  assert.strictEqual(old.split('.').length, 3);
  assert.strictEqual(plain.redeem('abcd1234', 3000, old), true);
  const oldCookie = plain.cookie('abcd1234', 3000).split(';')[0];
  assert.strictEqual(oldCookie.split('=')[1].split('.').length, 2);
  assert.strictEqual(plain.allows(oldCookie, 'abcd1234', 3000), true);
  assert.strictEqual(access.allows(oldCookie, 'abcd1234', 3000), false, 'an unbound cookie is refused once sign-in is on');
});

test('the CLI takes the password from standard input or a file, never from an argument', async () => {
  const dir = P.join(h.tmp, 'cli-state');
  const run = (args, input) => new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, 'auth', ...args], { env: Object.assign({}, h.env, { GHOSTDEV_STATE_DIR: dir }) },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin.end(input || '');
  });
  assert.match((await run(['status'])).stdout, /no password is set/);
  const refusedArg = await run(['set-password', 'in-the-arguments']);
  assert.deepStrictEqual([refusedArg.code, fs.existsSync(P.join(dir, auth.FILE))], [2, false]);
  assert.match(refusedArg.stderr, /never given as an argument/);
  assert.strictEqual((await run(['set-password'], 'short\n')).code, 2);
  assert.strictEqual((await run(['set-password', '--user', 'bad name'], 'long enough password\n')).code, 2);
  assert.strictEqual((await run(['logout-all'])).code, 2);

  const piped = await run(['set-password', '--user', 'ada'], 'from standard input\nignored second line\n');
  assert.strictEqual(piped.code, 0, piped.stderr);
  assert.doesNotMatch(piped.stdout + piped.stderr, /from standard input/);
  assertMode(P.join(dir, auth.FILE), 0o600);
  assertMode(dir, 0o700);
  const first = auth.readCredentials(dir);
  assert.deepStrictEqual([first.user, first.params.N], ['ada', auth.SCRYPT.N]);

  const secret = P.join(h.tmp, 'secret.txt');
  fs.writeFileSync(secret, 'from a file, first line\nnot this\n', { mode: 0o600 });
  assert.strictEqual((await run(['set-password', '--file', secret])).code, 0);
  const second = auth.readCredentials(dir);
  assert.deepStrictEqual([second.user, second.epoch !== first.epoch, second.salt.equals(first.salt)], ['ada', true, false]);
  assert.match((await run(['status'])).stdout, /user "ada"/);
  assert.strictEqual((await run(['logout-all'])).code, 0);
  assert.notStrictEqual(auth.readCredentials(dir).epoch, second.epoch);

  // And the server accepts exactly that password.
  const app = await h.boot({ GHOSTDEV_AUTH: 'password', GHOSTDEV_STATE_DIR: dir }, { authNow: now });
  try {
    assert.strictEqual((await login(app, { user: 'ada', password: 'from a file, first line' })).status, 200);
    assert.strictEqual((await login(app, { user: 'ada', password: 'from standard input' })).status, 401);
  } finally { await app.close(); }
});
