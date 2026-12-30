'use strict';
// People signed in by a reverse proxy (GHOSTDEV_AUTH=proxy): lib/proxy-identity.js says who is
// asking, lib/auth.js what that is worth, and the rendered nginx site keeps everybody else from
// saying it. docs/reverse-proxy.md has the threat model these tests follow.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const http = require('http');
const P = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const auth = require('../lib/auth');
const { createProxyIdentity, proxyConfig, trustedList } = require('../lib/proxy-identity');
const { SECRET_ENV, whichSync } = require('../lib/exec');
const { WIN, HOST_BACKEND, assertMode } = require('./helpers/platform');
const { createHarness, waitFor } = require('./helpers/server-harness');

const h = createHarness('gdproxy-');
const STATE = h.env.GHOSTDEV_STATE_DIR;
const REPO = P.join(__dirname, '..', '..');
const CLI = P.join(REPO, 'bin', 'ghostdev');
const SECRET = 'a-secret-of-the-tests-0123456789-abcdef';
const NAME = 'X-authentik-username', PROOF = 'X-Ghostdev-Proxy-Secret';
const ENV = { GHOSTDEV_AUTH: 'proxy', GHOSTDEV_AUTH_PROXY_OWNER: 'dani', GHOSTDEV_AUTH_PROXY_SECRET: SECRET, GHOSTDEV_AUTH_PROXY_LOGOUT_URL: 'https://id.example/out' };
const nginx = !WIN && (whichSync('nginx', process.env.PATH) || (fs.existsSync('/usr/sbin/nginx') && '/usr/sbin/nginx'));

let offset = 0;
const now = () => Date.now() + offset;
const boot = (env = {}, options = {}) => h.boot(Object.assign({}, ENV, env), Object.assign({ authNow: now }, options));
const proven = (user, more) => Object.assign({ [NAME]: user, [PROOF]: SECRET }, more);
// As somebody: { get, post, api }
function as(app, user, more) {
  const api = (method, path, body) => app.api(method, path, { body, headers: proven(user, more) });
  return { api, get: (path) => api('GET', path), post: (path, body = {}) => api('POST', path, body) };
}
const is = (res, status, code, what) => assert.deepStrictEqual([res.status, res.json && res.json.code], [status, code], `${what}: ${res.status} ${res.text.slice(0, 200)}`);
const wipe = () => { for (const name of [auth.PROXY_FILE, 'auth-people.json', 'auth-sessions.json']) fs.rmSync(P.join(STATE, name), { force: true }); };
const ghostdev = (...args) => new Promise((resolve) => execFile(process.execPath, [CLI, 'auth', ...args], { env: Object.assign({}, h.env, { GHOSTDEV_STATE_DIR: STATE }) }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));

test.afterEach(wipe);
test.after(() => h.cleanup());

test('half a configuration stops the server', () => {
  const config = (more) => auth.authConfig(Object.assign({}, ENV, more));
  const { proxy } = config();
  assert.deepStrictEqual([proxy.header, proxy.owner, proxy.arrivals, proxy.signOutUrl], ['x-authentik-username', 'dani', 'refuse', 'https://id.example/out']);
  for (const [more, says] of [
    [{ GHOSTDEV_AUTH_PROXY_OWNER: '' }, /needs GHOSTDEV_AUTH_PROXY_OWNER/],
    [{ GHOSTDEV_AUTH_PROXY_OWNER: 'da ni' }, /GHOSTDEV_AUTH_PROXY_OWNER/],
    [{ GHOSTDEV_AUTH_PROXY_SECRET: '' }, /needs GHOSTDEV_AUTH_PROXY_SECRET/],
    [{ GHOSTDEV_AUTH_PROXY_SECRET: 'short' }, /32 or more/],
    [{ GHOSTDEV_AUTH_PROXY_HEADER: 'X-Forwarded-For' }, /cannot be/],
    [{ GHOSTDEV_AUTH_PROXY_HEADER: PROOF }, /cannot be/],
    [{ GHOSTDEV_AUTH_PROXY_HEADER: 'Cookie' }, /cannot be/],
    [{ GHOSTDEV_AUTH_PROXY_HEADER: 'a b' }, /cannot be/],
    [{ GHOSTDEV_AUTH_PROXY_NEW_USERS: 'editor' }, /refuse or viewer/],
    [{ GHOSTDEV_AUTH_PROXY_LOGOUT_URL: 'javascript:alert(1)' }, /LOGOUT_URL/],
    [{ GHOSTDEV_AUTH_PROXY_LOGOUT_URL: '//evil.example' }, /LOGOUT_URL/],
    [{ GHOSTDEV_TRUSTED_PROXIES: '0.0.0.0/0' }, /nearly everybody/],
    [{ GHOSTDEV_TRUSTED_PROXIES: '::/0' }, /nearly everybody/],
    [{ GHOSTDEV_TRUSTED_PROXIES: 'proxy.example' }, /not an address/]
  ]) assert.throws(() => config(more), says, JSON.stringify(more));
  // Another mode does not look at any of it.
  assert.strictEqual(auth.authConfig({ GHOSTDEV_AUTH: 'off', GHOSTDEV_AUTH_PROXY_SECRET: 'x' }).proxy, null);
  assert.ok(SECRET_ENV.includes('GHOSTDEV_AUTH_PROXY_SECRET'), 'no session gets the secret');
});

test('a name counts from the proxy, with the secret, once', () => {
  const settings = proxyConfig(Object.assign({ GHOSTDEV_TRUSTED_PROXIES: '10.0.0.5, 10.1.0.0/24, fd00::5' }, ENV), (u) => u);
  const who = createProxyIdentity(settings, { isUser: (u) => /^[a-z]+$/.test(u), log() {} });
  const ask = (address, raw) => {
    const headers = {};
    for (const [k, v] of raw) { const name = k.toLowerCase(); headers[name] = headers[name] === undefined ? v : `${headers[name]}, ${v}`; }
    return who({ socket: { remoteAddress: address }, headers, rawHeaders: raw.flat() });
  };
  const good = [[NAME, 'dani'], [PROOF, SECRET]];
  assert.deepStrictEqual(ask('10.0.0.5', good), { user: 'dani' });
  assert.deepStrictEqual(ask('::ffff:10.1.0.77', good), { user: 'dani' });
  assert.deepStrictEqual(ask('fd00::5', good), { user: 'dani' });
  // nginx on this machine: what it appended says who connected to it, and only that.
  assert.deepStrictEqual(ask('127.0.0.1', [...good, ['X-Forwarded-For', '203.0.113.9, 10.0.0.5']]), { user: 'dani' });
  assert.deepStrictEqual(ask('127.0.0.1', [...good, ['X-Forwarded-For', '10.0.0.5, 203.0.113.9']]), { problem: 'untrusted' });
  assert.deepStrictEqual(ask('127.0.0.1', good), { problem: 'untrusted' }, 'loopback is in the list only when it says so');
  assert.deepStrictEqual(ask('203.0.113.9', [...good, ['X-Forwarded-For', '10.0.0.5']]), { problem: 'untrusted' }, 'a client that says it came through the proxy');
  for (const [raw, problem] of [
    [[[NAME, 'dani']], 'secret'], [[[NAME, 'dani'], [PROOF, SECRET + 'x']], 'secret'], [[[NAME, 'dani'], [PROOF, '']], 'secret'],
    [[...good, [PROOF, SECRET]], 'secret'], [[[PROOF, SECRET]], 'missing'], [[[NAME, ''], [PROOF, SECRET]], 'missing'],
    [[...good, [NAME, 'eve']], 'name'], [[[NAME, 'dani, eve'], [PROOF, SECRET]], 'name'], [[[NAME, 'da ni'], [PROOF, SECRET]], 'name'],
    [[['X_authentik_username', 'dani'], [PROOF, SECRET]], 'missing']
  ]) assert.deepStrictEqual(ask('10.0.0.5', raw), { problem }, JSON.stringify(raw));
  assert.strictEqual(trustedList('')('127.0.0.1'), true);
  assert.strictEqual(trustedList('')('not an address'), false);
});

test('without a proven name every browser route is refused; the owner has them all', async () => {
  const app = await boot();
  try {
    const { gate } = { gate: app.server.app.routes().filter((r) => !['hook', 'agent', 'public'].includes(r.kind) && r.method === 'GET') };
    assert.ok(gate.length > 50);
    const open = ['/healthz', '/auth/status', '/auth/invite'];
    for (const { path } of gate) {
      if (open.includes(path) || path.endsWith('*')) continue;
      for (const headers of [{}, { [NAME]: 'dani' }, proven('dani', { [PROOF]: 'x'.repeat(40) }), proven('dani', { 'X-Forwarded-For': '203.0.113.9' })]) {
        const res = await app.api('GET', path, { headers });
        assert.strictEqual(res.status, 401, `${path} ${JSON.stringify(headers)}: ${res.status} ${res.text.slice(0, 200)}`);
      }
    }
    is(await app.api('GET', '/sessions'), 401, 'auth.proxyRequired', 'nobody');
    const owner = as(app, 'dani');
    const res = await owner.get('/sessions');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['set-cookie'], undefined, 'no cookie of ours');
    const status = (await owner.get('/auth/status')).json;
    assert.deepStrictEqual([status.mode, status.authenticated, status.user, status.role, status.signOutUrl], ['proxy', true, 'dani', 'owner', 'https://id.example/out']);
    const no = (await app.api('GET', '/auth/status')).json;
    assert.deepStrictEqual([no.authenticated, no.problem, no.user], [false, 'auth.proxyRequired', undefined]);
    // Neither of the ways in of the other mode is there.
    is(await owner.post('/auth/login', { user: 'dani', password: 'x' }), 404, 'auth.off', 'signing in');
    is(await app.api('POST', '/auth/accept', { body: { token: 'x', password: 'correct horse battery' } }), 404, 'auth.off', 'accepting a link');
    is(await owner.post('/people/invite', { user: 'ada', role: 'viewer', projects: ['x'] }), 409, 'people.otherWay', 'inviting');
    is(await owner.post('/people/reset', { id: 'x' }), 409, 'people.otherWay', 'a new password');
    // Still only for the page itself: another site cannot make the browser do things.
    assert.strictEqual((await app.api('POST', '/sessions/watching', { body: { client: 'c', sessions: [] }, headers: proven('dani', { 'X-Ghostdev': '' }) })).status, 403);
    assertMode(P.join(STATE, auth.PROXY_FILE), 0o600);
    assert.ok(!fs.readFileSync(P.join(STATE, auth.PROXY_FILE), 'utf8').includes(SECRET));
  } finally { await app.close(); }
});

test('other people: refused until added by exactly their name, then their role and projects', async () => {
  const app = await boot();
  try {
    const owner = as(app, 'dani'), ada = as(app, 'ada');
    h.repo('mine'); h.repo('other');
    const mine = (await owner.post('/projects/add', { path: 'mine' })).json, other = (await owner.post('/projects/add', { path: 'other' })).json;
    const no = await ada.get('/projects');
    is(no, 403, 'auth.notAdded', 'somebody nobody added');
    assert.deepStrictEqual((await ada.get('/auth/status')).json.params, { user: 'ada' });
    is(await as(app, 'Dani').get('/projects'), 403, 'auth.notAdded', 'the owner in capitals is somebody else');
    is(await owner.post('/people/add', { user: 'DANI', role: 'viewer', projects: [mine.id] }), 409, 'people.taken', 'a name like the owner\'s');
    const added = await owner.post('/people/add', { user: 'ada', role: 'viewer', projects: [mine.id] });
    assert.strictEqual(added.status, 200, added.text);
    assert.deepStrictEqual((await ada.get('/projects')).json.map((p) => p.id), [mine.id]);
    is(await ada.post('/projects/update', { id: mine.id, name: 'x' }), 403, 'auth.role', 'a viewer changes nothing');
    is(await ada.get('/people'), 403, 'auth.role', 'people');
    is(await as(app, 'ADA').get('/projects'), 403, 'auth.notAdded', 'ADA is not ada');
    // The terminal: ttyd is the owner's here too.
    const check = async (user) => (await app.api('GET', '/auth/check', { headers: user ? proven(user) : {} })).status;
    assert.deepStrictEqual([await check('dani'), await check('ada'), await check('eve'), await check('')], [204, 403, 403, 401]);
    // Another role ends what hangs on the old one, and the next request has the new one.
    const stream = http.get({ host: '127.0.0.1', port: app.port, path: '/events', headers: proven('ada'), agent: false });
    const closed = new Promise((resolve) => stream.on('response', (res) => { res.resume(); res.on('close', resolve); }).on('error', resolve));
    await new Promise((resolve) => stream.on('response', resolve));
    assert.strictEqual((await owner.post('/people/update', { id: added.json.id, role: 'editor', projects: [other.id] })).status, 200);
    await closed;
    assert.deepStrictEqual((await ada.get('/projects')).json.map((p) => p.id), [other.id]);
    assert.strictEqual((await owner.post('/people/remove', { id: added.json.id })).status, 200);
    is(await ada.get('/projects'), 403, 'auth.notAdded', 'after removal');
    const log = (await owner.get('/people/audit')).json;
    assert.ok(JSON.stringify(log).includes('/people/add'), 'it is in the log');
  } finally { await app.close(); }
});

test('new people as viewers of nothing, when the owner says so', async () => {
  const app = await boot({ GHOSTDEV_AUTH_PROXY_NEW_USERS: 'viewer' });
  try {
    const eve = as(app, 'eve'), owner = as(app, 'dani');
    await owner.post('/projects/add', { path: 'mine' });
    assert.deepStrictEqual((await eve.get('/projects')).json, []);
    assert.deepStrictEqual((await eve.get('/sessions')).json, []);
    const status = (await eve.get('/auth/status')).json;
    assert.deepStrictEqual([status.role, status.user], ['viewer', 'eve']);
    // Names that only differ in capitals are not let in next to each other.
    is(await as(app, 'EVE').get('/projects'), 403, 'auth.notAdded', 'EVE next to eve');
    is(await as(app, 'DANI').get('/projects'), 403, 'auth.notAdded', 'DANI next to dani');
    is(await as(app, 'e v').get('/projects'), 403, 'auth.proxyName', 'a name that cannot be kept');
    assert.deepStrictEqual((await owner.get('/people')).json.people.map((p) => [p.user, p.role, p.projects.length]), [['eve', 'viewer', 0]]);
  } finally { await app.close(); }
});

test('what somebody left open ends a while after their last request, and at once with "everywhere"', async () => {
  const app = await boot();
  try {
    const owner = as(app, 'dani');
    const open = () => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: app.port, path: '/events', headers: proven('dani'), agent: false }, (res) => { res.resume(); const s = { ended: false }; res.on('close', () => { s.ended = true; }); resolve(s); }).on('error', reject);
    });
    const first = await open();
    offset += auth.PROXY_LAPSE_MS - 60000;
    app.server.app.auth.sweep();
    assert.strictEqual(first.ended, false);
    offset += 120000;
    app.server.app.auth.sweep();
    await waitFor(() => first.ended, { what: 'the stream to end' });
    const second = await open();
    assert.strictEqual((await owner.post('/auth/logout-all')).status, 200);
    await waitFor(() => second.ended, { what: 'the stream to end' });
    assert.strictEqual((await owner.get('/sessions')).status, 200, 'the proxy still says who it is');
  } finally { await app.close(); }
});

test('agents, hooks and this machine\'s own programs do as with passwords, whatever name comes along', async () => {
  const app = await boot();
  try {
    const token = fs.readFileSync(P.join(STATE, auth.LOCAL_FILE), 'utf8').trim();
    assert.strictEqual((await app.api('GET', '/sessions', { headers: { 'X-Ghostdev-Local': token } })).status, 200);
    is(await app.api('GET', '/sessions', { headers: { 'X-Ghostdev-Local': token, 'X-Forwarded-For': '203.0.113.9' } }), 401, 'auth.proxyRequired', 'the local token from outside');
    for (const { method, path } of app.server.app.routes().filter((r) => ['agent', 'hook'].includes(r.kind))) {
      const res = await app.api(method, `${path}?s=x&id=x&call=/sessions`, { body: method === 'GET' ? undefined : {}, headers: proven('dani') });
      assert.ok([400, 401, 403, 404].includes(res.status), `${method} ${path}: ${res.status} ${res.text.slice(0, 100)}`);
    }
  } finally { await app.close(); }
});

test('another owner, or another way of signing in, leaves nothing of the old one', async () => {
  let app = await boot();
  const file = P.join(STATE, auth.PROXY_FILE);
  const epoch = () => JSON.parse(fs.readFileSync(file, 'utf8')).epoch;
  const first = epoch();
  await app.close();
  app = await boot();
  assert.strictEqual(epoch(), first, 'a restart changes nothing: paired phones stay');
  await app.close();
  app = await boot({ GHOSTDEV_AUTH_PROXY_OWNER: 'ada' });
  try {
    assert.notStrictEqual(epoch(), first);
    is(await as(app, 'dani').get('/sessions'), 403, 'auth.notAdded', 'the owner of before');
  } finally { await app.close(); }
  app = await h.boot({ GHOSTDEV_AUTH: 'password' });
  try {
    assert.strictEqual(fs.existsSync(file), false);
    is(await as(app, 'ada').get('/sessions'), 401, 'auth.required', 'a proven name in password mode');
  } finally { await app.close(); }
});

test('ghostdev auth: adds people by name, and says what does not go with a proxy', async () => {
  const app = await boot();
  try {
    await as(app, 'dani').post('/projects/add', { path: 'mine' });
    const status = await ghostdev('status');
    assert.match(status.stdout, /a proxy signs people in.*"dani"/);
    const added = await ghostdev('add', 'ada', '--role', 'viewer', '--project', 'mine');
    assert.strictEqual(added.code, 0, added.stderr);
    await waitFor(async () => (await as(app, 'ada').get('/projects')).status === 200, { what: 'the server to notice' });
    for (const args of [['invite', 'bob', '--role', 'viewer', '--project', 'mine'], ['reset', 'ada']]) assert.match((await ghostdev(...args)).stderr, /a proxy signs people in/);
    assert.strictEqual((await ghostdev('revoke', 'ada')).code, 0);
    await waitFor(async () => (await as(app, 'ada').get('/projects')).status === 403, { what: 'the server to notice' });
  } finally { await app.close(); }
});

// ---- the site install.sh renders, in a real nginx ----

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

test('through nginx: only the identity proxy can say who is asking', { skip: (WIN || HOST_BACKEND || !nginx || !whichSync('envsubst', process.env.PATH)) && 'needs nginx and envsubst' }, async () => {
  const PROXY = '127.0.0.9'; // the address the identity proxy has here; every other client is 127.0.0.1
  const app = await boot({ GHOSTDEV_TRUSTED_PROXIES: PROXY });
  // Stands in for ttyd: says what reached it.
  const ttyd = http.createServer((req, res) => res.end(JSON.stringify(req.headers)));
  await new Promise((r) => ttyd.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const dir = P.join(h.tmp, 'nginx');
  let child = null;
  try {
    fs.mkdirSync(P.join(dir, 'root', 'etc'), { recursive: true });
    fs.writeFileSync(P.join(dir, 'root', 'etc', 'ghostdev.env'), `GHOSTDEV_STATS_PORT="${app.port}"\nGHOSTDEV_TTYD_PORT="${ttyd.address().port}"\nGHOSTDEV_AUTH_PROXY_SECRET="${SECRET}"\n`);
    execFileSync('bash', [P.join(REPO, 'install', 'install.sh'), '--root', P.join(dir, 'root'), '--user', require('os').userInfo().username, '--port', String(port),
      '--auth', 'proxy', '--sso-owner', 'dani', '--sso-proxy', PROXY], { stdio: 'pipe', env: Object.assign({}, process.env, { GHOSTDEV_INSTALL_BASIC_AUTH: '' }) });
    const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map((k) => `${k}_temp_path ${dir}/${k};`).join('\n');
    fs.writeFileSync(P.join(dir, 'nginx.conf'), `daemon off;\npid ${dir}/pid;\nerror_log ${dir}/error.log;\nevents {}\nhttp {\naccess_log off;\n${temp}\ninclude ${dir}/root/etc/nginx/sites-available/ghostdev.conf;\n}\n`);
    child = spawn(nginx, ['-e', P.join(dir, 'error.log'), '-c', P.join(dir, 'nginx.conf')], { stdio: 'ignore' });
    const ask = (path, headers = {}, from = '127.0.0.1', method = 'GET') => h.request(port, method, path, { headers, localAddress: from });
    await waitFor(() => ask('/api/healthz').then((r) => r.status === 200, () => false), { what: `nginx: ${dir}/error.log` });

    const known = await ask('/api/sessions', proven('dani'), PROXY);
    assert.strictEqual(known.status, 200, known.text);
    is(await ask('/api/sessions', proven('dani')), 401, 'auth.proxyRequired', 'the right headers from another address');
    is(await ask('/api/sessions', proven('dani', { 'X-Forwarded-For': PROXY })), 401, 'auth.proxyRequired', 'and a claim to come from the proxy');
    is(await ask('/api/sessions', { [NAME]: 'dani' }, PROXY), 401, 'auth.proxyRequired', 'the address without the secret');
    is(await ask('/api/sessions', proven('dani', { 'X-Real-IP': PROXY, Forwarded: `for=${PROXY}` })), 401, 'auth.proxyRequired', 'other words for the same');
    // Every way in with proxy_set_header lines of its own.
    for (const path of ['/api/events', '/api/fs/read?path=x', '/api/machines/tty', '/api/shared/tty', '/api/people']) {
      const res = await ask(path, proven('dani'));
      assert.strictEqual(res.status, 401, `${path}: ${res.status} ${res.text}`);
    }
    // The terminal: the owner through the proxy, and what reaches ttyd has neither header.
    const tty = await ask('/tty/', proven('dani'), PROXY);
    assert.strictEqual(tty.status, 200, tty.text);
    assert.ok(!tty.text.includes(SECRET) && !/authentik/i.test(tty.text), tty.text);
    for (const [headers, from, status] of [[proven('dani'), '127.0.0.1', 401], [{}, PROXY, 401], [proven('eve'), PROXY, 403], [{ [NAME]: 'dani' }, PROXY, 401]]) assert.strictEqual((await ask('/tty/ws', headers, from)).status, status, JSON.stringify([headers, from]));
    assert.strictEqual((await ask('/_ghostdev_auth', proven('dani'), PROXY)).status, 404, 'the question is internal');
    // Addresses an identity proxy may leave open for being below /api/peer/ or an artifact's page.
    for (const path of ['/api/peer/../people', '/api/peer/%2e%2e/people', '/api/peer/..%2fpeople', '/api//people', '/api/artifacts/page/../../people', '/api/./people', '/tty/../api/people']) {
      const res = await ask(path, proven('dani'), PROXY);
      assert.ok(res.status === 401 || res.status === 404 || res.status === 400, `${path}: ${res.status} ${res.text.slice(0, 100)}`);
    }
    assert.strictEqual((await ask('/api/people?x=%2F..%2F//', proven('dani'), PROXY)).status, 200, 'what comes after ? is no path');
  } finally {
    if (child) { child.kill('SIGTERM'); await new Promise((r) => child.once('exit', r)); }
    ttyd.close();
    await app.close();
  }
});
