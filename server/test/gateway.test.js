'use strict';
// The gateway: static files, the terminal page, /api through the router, and the checks a proxy
// would make. First on its own with a stand-in router and terminal backend, then in front of
// the real server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { createGateway, CSP_UI } = require('../lib/gateway');
const { HttpError } = require('../lib/http');
const { createReveal, TICKET_MS } = require('../lib/reveal');
const { createHarness } = require('./helpers/server-harness');
const { HOST_BACKEND } = require('./helpers/platform');

const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdgw-')));
const root = P.join(tmp, 'web');
const servers = [];
const write = (path, content) => {
  const file = P.join(root, path);
  fs.mkdirSync(P.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

test.before(() => {
  write('index.html', '<!doctype html><title>app</title>');
  write('app.css', 'body{}');
  write('js/main.js', 'export {};');
  write('js/worker.mjs', 'export {};');
  write('manifest.webmanifest', '{}');
  write('assets/bg.png', 'PNG');
  write('icons/icon.svg', '<svg/>');
  write('ghost-mark.png', 'PNG');
  write('docs/index.html', 'docs');
  write('data.bin', 'bytes');
  write('.secret', 'hidden');
  write('term/index.html', '<!doctype html><title>term</title>');
  write('term/term.js', '// term');
  write('term/vendor/xterm.js', '// xterm');
  write('term/vendor/deep/x.js', '// too deep');
  fs.writeFileSync(P.join(tmp, 'outside.txt'), 'outside');
  fs.symlinkSync(P.join(tmp, 'outside.txt'), P.join(root, 'link.txt'));
});
test.after(() => {
  for (const server of servers) { server.close(); server.closeAllConnections(); }
  fs.rmSync(tmp, { recursive: true, force: true });
});

// A gateway on its own port. The stand-in router answers with the URL it was given.
async function boot({ enterKey = '', terminal, cfg = {}, reveal } = {}) {
  const seen = [];
  const dispatch = async (req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === '/boom') throw new HttpError(418, 'no coffee', { code: 'probe.teapot', params: {} });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ url: req.url }));
  };
  let gateway;
  const server = http.createServer((req, res) => gateway.handle(req, res));
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  gateway = createGateway({ cfg, dispatch, terminal, webRoot: root, enterKey, port: () => port, reveal });
  // `path` goes out as written: no normalising of dots or escapes by the client.
  const request = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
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
    req.end(body);
  });
  return { port, seen, gateway, request, get: (path, headers) => request('GET', path, headers) };
}

test('static files: types, caching, 304, HEAD and the page for unknown paths', async () => {
  const gw = await boot();
  const index = await gw.get('/');
  assert.deepStrictEqual([index.status, index.headers['content-type'], index.headers['cache-control'], index.text],
    [200, 'text/html; charset=utf-8', 'no-cache', '<!doctype html><title>app</title>']);
  assert.match(index.headers.etag, /^"[0-9a-f]+-[0-9a-f]+"$/);
  const cases = [
    ['/app.css', 'text/css; charset=utf-8', 'no-cache'], ['/js/main.js?v=3', 'text/javascript; charset=utf-8', 'no-cache'],
    ['/js/worker.mjs', 'text/javascript; charset=utf-8', 'no-cache'], ['/manifest.webmanifest', 'application/manifest+json; charset=utf-8', 'no-cache'],
    ['/assets/bg.png', 'image/png', 'max-age=2592000'], ['/icons/icon.svg', 'image/svg+xml', 'max-age=2592000'],
    ['/ghost-mark.png', 'image/png', 'max-age=604800'], ['/data.bin', 'application/octet-stream', 'no-cache'], ['/docs/', 'text/html; charset=utf-8', 'no-cache']
  ];
  for (const [path, type, cache] of cases) {
    const r = await gw.get(path);
    assert.deepStrictEqual([r.status, r.headers['content-type'], r.headers['cache-control']], [200, type, cache], path);
  }
  const again = await gw.get('/', { 'If-None-Match': index.headers.etag });
  assert.deepStrictEqual([again.status, again.text, again.headers.etag], [304, '', index.headers.etag]);
  const head = await gw.request('HEAD', '/app.css');
  assert.deepStrictEqual([head.status, head.headers['content-length'], head.text], [200, '6', '']);

  // The interface routes by itself; a missing file with an extension is missing.
  assert.strictEqual((await gw.get('/workspaces/abc')).text, index.text);
  const missing = await gw.get('/js/nope.js');
  assert.deepStrictEqual([missing.status, missing.json.code, missing.headers['cache-control']], [404, 'request.notFound', 'no-store']);
  const post = await gw.request('POST', '/app.css', { 'X-Ghostdev': '1' });
  assert.deepStrictEqual([post.status, post.headers.allow], [405, 'GET, HEAD']);
});

test('security headers on every answer, with the CSP of each area', async () => {
  const gw = await boot({ terminal: { wsPort: 4567 } });
  for (const path of ['/', '/js/nope.js', '/api/stats', '/tty/', '/agent/status']) {
    const r = await gw.get(path);
    assert.deepStrictEqual([r.headers['x-frame-options'], r.headers['x-content-type-options'], r.headers['referrer-policy']],
      ['SAMEORIGIN', 'nosniff', 'no-referrer'], path);
    assert.ok(r.headers['content-security-policy'], path);
  }
  const ui = (await gw.get('/')).headers['content-security-policy'];
  assert.strictEqual(ui, CSP_UI);
  // The same policy nginx sends for the interface.
  const template = fs.readFileSync(P.join(__dirname, '../../install/nginx-ghostdev.conf.tmpl'), 'utf8');
  assert.ok(template.replace('${GHOSTDEV_FRAME_SRC}', '').includes(`"${ui}"`));
  // With previews configured the page may also frame the preview origin, for the preview panel.
  const env = { GHOSTDEV_PREVIEW_PORT: '9091', GHOSTDEV_PREVIEW_ORIGIN: 'https://preview.example.net' };
  const framing = await boot({ cfg: { env, port: 9090 } });
  assert.strictEqual((await framing.get('/')).headers['content-security-policy'],
    CSP_UI.replace("frame-src 'self';", "frame-src 'self' https://preview.example.net;"));
  assert.ok(!(await framing.get('/api/stats')).headers['content-security-policy'].includes('preview.example.net'));
  // A preview origin the server refuses (here: the app's own) is not added.
  const refused = await boot({ cfg: { env: Object.assign({ GHOSTDEV_PUBLIC_ORIGIN: 'https://preview.example.net' }, env), port: 9090 } });
  assert.strictEqual((await refused.get('/')).headers['content-security-policy'], CSP_UI);
  assert.ok(template.includes(`"${(await gw.get('/api/stats')).headers['content-security-policy']}"`));
  assert.strictEqual((await gw.get('/tty/')).headers['content-security-policy'],
    "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:4567; frame-ancestors 'self'");
  assert.match((await (await boot()).get('/tty/')).headers['content-security-policy'], /connect-src 'self' ws:\/\/127\.0\.0\.1:\*;/);
});

test('nothing outside the web root is served', async () => {
  const gw = await boot();
  const attempts = ['/../outside.txt', '/..%2foutside.txt', '/%2e%2e/outside.txt', '/%2e%2e%2foutside.txt', '/js/../../outside.txt',
    '/js/..%5c..%5coutside.txt', '/..\\outside.txt', '/%5c..%5coutside.txt', '/js/%2e%2e/%2e%2e/outside.txt', '//etc/passwd', '/%00', '/a%00.html',
    '/%zz', '/link.txt', '/.secret', '/js/.hidden/x', '/tty/../../outside.txt', '/tty/..%2f..%2foutside.txt', '/tty/%2e%2e/index.html',
    '/tty/vendor/deep/x.js', '/tty/vendor/../../index.html'];
  for (const path of attempts) {
    const r = await gw.get(path);
    assert.ok(r.status === 404 || (r.status === 200 && r.text === '<!doctype html><title>app</title>'), `${path}: ${r.status} ${r.text.slice(0, 40)}`);
    assert.ok(!r.text.includes('outside') && !r.text.includes('hidden') && !r.text.includes('root:'), path);
  }
  assert.deepStrictEqual(gw.seen, [], 'none of them reached the router');
});

test('the terminal page lives under /tty/', async () => {
  const gw = await boot();
  assert.deepStrictEqual([(await gw.get('/tty')).status, (await gw.get('/tty')).headers.location], [301, '/tty/']);
  assert.strictEqual((await gw.get('/tty/?arg=g-main&fontSize=14')).text, '<!doctype html><title>term</title>');
  assert.deepStrictEqual([(await gw.get('/tty/term.js')).text, (await gw.get('/tty/vendor/xterm.js')).text], ['// term', '// xterm']);
  assert.strictEqual((await gw.get('/tty/nope')).status, 404, 'no fallback to the interface here');
  assert.strictEqual((await gw.get('/tty/token')).status, 404);
});

test('/api goes to the router without its prefix; agent and hook routes unchanged', async () => {
  const gw = await boot();
  assert.deepStrictEqual((await gw.get('/api/sessions?x=1')).json, { url: '/sessions?x=1' });
  assert.deepStrictEqual((await gw.request('POST', '/api/fs/save', { 'X-Ghostdev': '1' }, '{}')).json, { url: '/fs/save' });
  assert.deepStrictEqual((await gw.get('/api/healthz')).json, { url: '/healthz' });
  assert.deepStrictEqual((await gw.get('/agent/status')).json, { url: '/agent/status' });
  assert.deepStrictEqual((await gw.request('POST', '/hooks/claude?s=x')).json, { url: '/hooks/claude?s=x' });
  const failed = await gw.get('/api/boom');
  assert.deepStrictEqual([failed.status, failed.json], [418, { error: 'no coffee', code: 'probe.teapot', params: {} }]);
  assert.strictEqual((await gw.get('/api')).text, '<!doctype html><title>app</title>', '"/api" alone is not the API');
  assert.deepStrictEqual(gw.seen, ['GET /sessions?x=1', 'POST /fs/save', 'GET /healthz', 'GET /agent/status', 'POST /hooks/claude?s=x', 'GET /boom']);
});

test('a foreign Host or Origin is refused before anything else', async () => {
  const gw = await boot();
  const own = [`127.0.0.1:${gw.port}`, `localhost:${gw.port}`, `[::1]:${gw.port}`, `LOCALHOST:${gw.port}`];
  for (const host of own) assert.strictEqual((await gw.get('/', { Host: host })).status, 200, host);
  for (const host of ['evil.test', `evil.test:${gw.port}`, '127.0.0.1', `127.0.0.1:${gw.port + 1}`, `127.0.0.1.evil.test:${gw.port}`, `192.168.1.5:${gw.port}`]) {
    for (const path of ['/', '/api/stats', '/api/healthz', '/agent/status', '/hooks/claude', '/tty/', '/api/local/enter?k=x']) {
      const r = await gw.get(path, { Host: host });
      assert.deepStrictEqual([r.status, r.json.code], [421, 'gateway.host'], `${host} ${path}`);
    }
  }
  // No Host at all (HTTP/1.0 allows that), written by hand: a client library would add one.
  const bare = await new Promise((resolve, reject) => {
    const socket = require('net').connect(gw.port, '127.0.0.1', () => socket.end('GET / HTTP/1.0\r\n\r\n'));
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('close', () => resolve(text));
    socket.on('error', reject);
  });
  assert.match(bare, /^HTTP\/1\.[01] 421 /);
  for (const origin of ['https://evil.test', 'http://evil.test', `http://127.0.0.1:${gw.port + 1}`, `https://127.0.0.1:${gw.port}`, 'null']) {
    for (const [method, path] of [['GET', '/'], ['GET', '/api/stats'], ['POST', '/api/sessions/send'], ['POST', '/api/tty/ticket']]) {
      const r = await gw.request(method, path, { Origin: origin, 'X-Ghostdev': '1' });
      assert.deepStrictEqual([r.status, r.json.code], [403, 'gateway.origin'], `${origin} ${path}`);
    }
  }
  assert.strictEqual((await gw.request('POST', '/api/x', { Origin: `http://127.0.0.1:${gw.port}`, 'X-Ghostdev': '1' })).status, 200);
  assert.strictEqual((await gw.request('POST', '/api/x', { Origin: `http://localhost:${gw.port}`, 'X-Ghostdev': '1' })).status, 200);
  assert.deepStrictEqual(gw.seen, ['POST /x', 'POST /x']);
});

test('access cookie: bought once with the key, asked for by everything of the user', async () => {
  const gw = await boot({ enterKey: 'one-time-key', terminal: { ticket: async () => ({ url: 'ws://127.0.0.1:1/attach', ticket: 't' }) } });
  for (const [method, path] of [['GET', '/'], ['GET', '/app.css'], ['GET', '/api/stats'], ['POST', '/api/sessions/send'], ['GET', '/tty/'], ['POST', '/api/tty/ticket']]) {
    const r = await gw.request(method, path, { 'X-Ghostdev': '1' });
    assert.deepStrictEqual([r.status, r.json.code], [401, 'gateway.auth'], path);
  }
  assert.strictEqual((await gw.get('/', { Cookie: 'gd_local=guess' })).status, 401);
  // Open without it: health, and what carries tokens of its own.
  assert.strictEqual((await gw.get('/api/healthz')).status, 200);
  assert.strictEqual((await gw.get('/agent/status')).status, 200);
  assert.strictEqual((await gw.request('POST', '/hooks/claude')).status, 200);

  for (const k of ['', 'wrong', 'one-time-key2', 'one-time-ke']) {
    const r = await gw.get(`/api/local/enter?k=${k}`);
    assert.deepStrictEqual([r.status, r.json.code, r.headers['set-cookie']], [403, 'gateway.key', undefined], k);
  }
  assert.strictEqual((await gw.request('POST', '/api/local/enter?k=one-time-key', { 'X-Ghostdev': '1' })).status, 403);
  const enter = await gw.get('/api/local/enter?k=one-time-key');
  assert.deepStrictEqual([enter.status, enter.headers.location, enter.headers['cache-control']], [302, '/', 'no-store']);
  const [cookie] = enter.headers['set-cookie'];
  assert.match(cookie, /^gd_local=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/$/);
  const second = await gw.get('/api/local/enter?k=one-time-key');
  assert.deepStrictEqual([second.status, second.headers['set-cookie']], [403, undefined], 'the key works once');

  const Cookie = `other=1; ${cookie.split(';')[0]}`;
  assert.strictEqual((await gw.get('/', { Cookie })).status, 200);
  assert.deepStrictEqual((await gw.get('/api/stats', { Cookie })).json, { url: '/stats' });
  assert.strictEqual((await gw.get('/tty/', { Cookie })).status, 200);
  assert.strictEqual((await gw.request('POST', '/api/tty/ticket', { Cookie, 'X-Ghostdev': '1' })).status, 200);

  // Without a key (development) nothing is asked for.
  const open = await boot();
  assert.strictEqual((await open.get('/api/stats')).status, 200);
  assert.strictEqual((await open.get('/api/local/enter?k=')).status, 403);
});

test('terminal ticket: from the backend, for the page of this origin', async () => {
  const asked = [];
  const gw = await boot({ terminal: { ticket: async (origin) => { asked.push(origin); return { url: 'ws://127.0.0.1:4567/attach', ticket: 'abc', more: 'not passed on' }; } } });
  const r = await gw.request('POST', '/api/tty/ticket', { 'X-Ghostdev': '1' });
  assert.deepStrictEqual([r.status, r.json, r.headers['cache-control']], [200, { url: 'ws://127.0.0.1:4567/attach', ticket: 'abc' }, 'no-store']);
  assert.deepStrictEqual(asked, [`http://127.0.0.1:${gw.port}`]);
  assert.strictEqual((await gw.request('POST', '/api/tty/ticket')).status, 403, 'the browser header is required');
  assert.strictEqual((await gw.get('/api/tty/ticket')).status, 405);
  assert.deepStrictEqual(gw.seen, [], 'never the router');

  const none = await (await boot({ terminal: {} })).request('POST', '/api/tty/ticket', { 'X-Ghostdev': '1' });
  assert.deepStrictEqual([none.status, none.json.code], [501, 'gateway.noTerminal']);
});

test('a ticket is traded for a path once, without the cookie and without the router', async () => {
  let at = 1000;
  const inside = P.join(root, 'app.css');
  const reveal = createReveal({ cfg: { webRoot: root, filesRoot: root }, now: () => at });
  const gw = await boot({ enterKey: 'k', reveal });
  const trade = (ticket) => gw.get(`/api/local/reveal?ticket=${ticket}`);
  const { ticket } = await reveal.issue(inside);
  assert.match(ticket, /^[0-9a-f]{48}$/); // what the shell takes for a ticket (reveal.rs)
  const r = await trade(ticket);
  assert.deepStrictEqual([r.status, r.json, r.headers['cache-control']], [200, { path: inside }, 'no-store']);
  assert.strictEqual(Number(r.headers['content-length']), JSON.stringify({ path: inside }).length, 'the shell reads no chunks');
  for (const spent of [ticket, '', 'x']) assert.deepStrictEqual([(await trade(spent)).status, (await trade(spent)).json.code], [403, 'reveal.ticket']);
  const late = (await reveal.issue(inside)).ticket;
  at += TICKET_MS;
  assert.strictEqual((await trade(late)).status, 403);
  assert.deepStrictEqual(gw.seen, []);
  // Links resolved, and in an allowed folder; and only where there is a shell.
  await assert.rejects(reveal.issue(P.join(root, 'link.txt')), { status: 403 });
  await assert.rejects(reveal.issue(P.join(root, 'nope')), { code: 'ENOENT' });
  await assert.rejects(createReveal({ cfg: { filesRoot: root } }).issue(inside), { status: 409 });
  assert.strictEqual((await (await boot()).get('/api/local/reveal?ticket=x')).status, 403);
});

test('in front of the real server: the interface, the API with its own guards, loopback only', async () => {
  const box = createHarness('gdgwe-');
  try {
    const web = P.join(__dirname, '../../web');
    const env = { GHOSTDEV_WEB_ROOT: web, GHOSTDEV_ENTER_KEY: 'k1' };
    const app = await box.boot(env);
    assert.ok(!('GHOSTDEV_ENTER_KEY' in app.server.config.env), 'the key is not handed down to agents');
    const call = (method, path, headers = {}, body) => app.api(method, path, { headers: Object.assign({ 'X-Ghostdev': '' }, headers), body });
    assert.strictEqual((await call('GET', '/api/healthz')).json.ok, true);
    assert.strictEqual((await call('GET', '/healthz')).status, 401, 'the bare routes are the interface now, behind the cookie');
    assert.strictEqual((await call('GET', '/api/stats')).status, 401);
    const enter = await call('GET', '/api/local/enter?k=k1');
    const Cookie = enter.headers['set-cookie'][0].split(';')[0];

    const index = await call('GET', '/', { Cookie });
    assert.ok(index.status === 200 && index.text.includes('<title>GHOST.dev'));
    assert.strictEqual((await call('GET', '/js/main.js', { Cookie })).headers['content-type'], 'text/javascript; charset=utf-8');
    const term = await call('GET', '/tty/?arg=g-main', { Cookie });
    assert.ok(term.status === 200 && term.text.includes('vendor/xterm.js'));
    assert.strictEqual((await call('GET', '/tty/vendor/xterm.js', { Cookie })).status, 200);

    assert.strictEqual((await call('GET', '/api/stats', { Cookie })).json.version, require('../package.json').version);
    assert.ok(Array.isArray((await call('GET', '/api/sessions', { Cookie })).json));
    // A file of the explorer, for the shell to show; an agent cannot ask, nor anyone for what is outside.
    fs.writeFileSync(P.join(box.root, 'a b.txt'), '');
    const post = (path, body, headers) => call('POST', path, Object.assign({ Cookie, 'X-Ghostdev': '1' }, headers), body);
    const { ticket: shown } = (await post('/api/fs/reveal', { path: 'a b.txt' })).json;
    assert.deepStrictEqual((await call('GET', `/api/local/reveal?ticket=${shown}`)).json, { path: P.join(box.root, 'a b.txt') });
    assert.strictEqual((await post('/api/fs/reveal', { path: '../outside' })).status, 404);
    assert.strictEqual((await post('/api/fs/reveal', { path: 'none' })).status, 404);
    assert.strictEqual((await call('POST', '/api/fs/reveal', { 'X-Ghostdev': '1' }, { path: 'a b.txt' })).status, 401);
    assert.strictEqual((await post('/api/drops/reveal', { id: 'none' })).json.code, 'drops.notFound');
    // The router's own guards still apply behind the gateway.
    const noHeader = await call('POST', '/api/sessions/send', { Cookie }, { s: 'x', text: 'y' });
    assert.deepStrictEqual([noHeader.status, noHeader.json.code], [403, 'request.header']);
    assert.strictEqual((await call('GET', '/api/stats', { Cookie, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.strictEqual((await call('GET', '/api/nope', { Cookie })).status, 404);
    // tmux has no websocket of its own: the page is told so. The session host has one.
    const ticket = await call('POST', '/api/tty/ticket', { Cookie, 'X-Ghostdev': '1' });
    if (HOST_BACKEND) assert.deepStrictEqual([ticket.status, typeof ticket.json.ticket], [200, 'string']);
    else assert.deepStrictEqual([ticket.status, ticket.json.code], [501, 'gateway.noTerminal']);
    assert.strictEqual((await call('GET', '/', { Cookie, Host: 'evil.test' })).status, 421);

    const { createServer } = require('../index');
    assert.throws(() => createServer({ env: Object.assign({}, app.env, env, { GHOSTDEV_STATS_BIND: '0.0.0.0' }) }), /loopback only/);
    // Without a web root everything is as before.
    const plain = await box.boot();
    assert.strictEqual((await plain.api('GET', '/healthz')).json.ok, true);
    assert.strictEqual((await plain.api('GET', '/')).status, 404);
  } finally { await box.cleanup(); }
});
