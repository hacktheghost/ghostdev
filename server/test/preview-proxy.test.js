'use strict';
// The preview reverse proxy on its own, between real HTTP and WebSocket servers.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { createProxy, framePolicies, rewriteLocation, rewriteCookie, previewCookies, splitTicket } = require('../modules/preview/proxy');
const { createAccess } = require('../modules/preview/access');
const { heldPort } = require('./helpers/ports');

const WS = 'abcd1234';
const ORIGIN = 'https://preview.example';
let clock = Date.now();
const access = createAccess({ secure: true, now: () => clock });
const servers = new Set();
const sockets = new Set();
const holds = [];

// Every port is one the kernel hands out. A fixed range shared with the other test files, which
// run at the same time, let one of them bind the port this file needs nobody to listen on
// (docs/qa/flaky-tests.md).
function listen(server) {
  servers.add(server);
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address().port); });
  });
}

const allowed = new Map(); // port -> { host, keepPrefix }
let upstreamHandler = (req, res) => res.end();
let upstreamUpgrade = null;
let upstreamPort, front, frontPort, proxy, deadPort, unlisted;
let framers = []; // the app origins that may frame a preview

test.before(async () => {
  const upstream = http.createServer((req, res) => upstreamHandler(req, res));
  upstream.on('upgrade', (req, socket, head) => upstreamUpgrade(req, socket, head));
  upstreamPort = await listen(upstream);
  allowed.set(upstreamPort, { host: '127.0.0.1' });


  proxy = createProxy({
    access, origin: ORIGIN, headerTimeout: 400, frameAncestors: () => framers,
    async resolve(ws, port) {
      const target = ws === WS && allowed.get(port);
      if (!target) throw Object.assign(new Error('not listening'), { status: 403, extra: { notListening: true } });
      return target;
    }
  });
  front = http.createServer((req, res) => proxy.request(req, res));
  front.on('upgrade', proxy.upgrade);
  frontPort = await listen(front);

  // deadPort: listed, with nothing listening. unlisted: a port the resolver does not know.
  // Both are held, so that no other process can start listening there meanwhile.
  for (const held of [await heldPort(), await heldPort()]) holds.push(held);
  deadPort = holds[0].port;
  allowed.set(deadPort, { host: '127.0.0.1' });
  unlisted = holds[1].port;
});

test.after(async () => {
  proxy.close();
  for (const held of holds) await held.release();
  for (const s of sockets) s.destroy();
  for (const server of servers) if (server.listening) await new Promise((r) => server.close(r));
});

const path = (rest = '/', port = upstreamPort, ws = WS) => `/${ws}/${port}${rest}`;

// The session cookie a browser would hold for the workspace and port of `url`.
const session = (url, issuer = access) => {
  const m = /^\/([a-z0-9]{8})\/(\d+)/.exec(url);
  return m ? issuer.cookie(m[1], Number(m[2])).split(';')[0] : '';
};
const signedIn = (url, headers) => Object.assign({}, headers, { Cookie: [headers.Cookie, session(url)].filter(Boolean).join('; ') });

// Resolves when the response headers arrive; `body` collects the rest.
function request(url, { method = 'GET', headers = {}, body, anonymous = false } = {}) {
  if (!anonymous) headers = signedIn(url, headers);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: frontPort, path: url, method, headers, agent: false }, (res) => {
      // Data is only read once somebody asks: until then the response stays paused.
      let failure = null;
      res.on('error', (e) => { failure = e; });
      const read = () => new Promise((ok, bad) => {
        if (failure) return bad(failure);
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => ok(Buffer.concat(chunks).toString()));
        res.on('error', bad);
      });
      resolve({ status: res.statusCode, headers: res.headers, res, body: read });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('forwards path and query, and keeps ghostdev credentials to itself', async () => {
  let seen;
  upstreamHandler = (req, res) => {
    seen = { method: req.method, url: req.url, headers: req.headers };
    res.end('hello');
  };
  const reply = await request(path('/a%20b/c?x=1&y=%2F'), {
    headers: {
      Host: 'ghost.example', Cookie: `authentik_session=secret; gdp_${WS}_${upstreamPort}_sid=abc; gdp_other000_1_sid=no; theme=dark`,
      Authorization: 'Basic c2VjcmV0', 'Proxy-Authorization': 'x', 'X-Forwarded-User': 'daniel', 'X-Authentik-Jwt': 'jwt', 'Remote-User': 'd',
      'Cf-Access-Jwt-Assertion': 'j', 'X-Ghostdev': '1', 'X-Forwarded-For': '10.1.1.1', 'X-Forwarded-Proto': 'https', Referer: 'https://ghost.example/',
      Accept: 'text/plain', Connection: 'close, X-Hop', 'X-Hop': '1', 'X-App': 'kept'
    }
  });
  assert.strictEqual(reply.status, 200);
  assert.strictEqual(await reply.body(), 'hello');
  assert.strictEqual(reply.headers['x-accel-buffering'], 'no');
  assert.strictEqual(seen.url, '/a%20b/c?x=1&y=%2F');
  const h = seen.headers;
  assert.strictEqual(h.cookie, 'sid=abc');
  for (const name of ['authorization', 'proxy-authorization', 'x-forwarded-user', 'x-authentik-jwt', 'remote-user', 'cf-access-jwt-assertion', 'x-ghostdev', 'referer', 'x-hop']) {
    assert.strictEqual(h[name], undefined, name);
  }
  assert.strictEqual(h.host, `localhost:${upstreamPort}`);
  assert.strictEqual(h['x-forwarded-host'], 'ghost.example');
  assert.strictEqual(h['x-forwarded-proto'], 'https');
  assert.strictEqual(h['x-forwarded-for'], '10.1.1.1, 127.0.0.1');
  assert.strictEqual(h['x-forwarded-prefix'], `/${WS}/${upstreamPort}`);
  assert.deepStrictEqual([h.accept, h['x-app']], ['text/plain', 'kept']);
});

test('only listed ports, well formed paths and same-site requests get through', async () => {
  let hits = 0;
  upstreamHandler = (req, res) => { hits++; res.end(); };
  const cases = [
    [path('/', upstreamPort, 'other000'), {}, 403], // another workspace
    [path('/', unlisted), {}, 403], // not listed
    [`/${WS}/`, {}, 404], [`/${WS}/abc/`, {}, 404], [`/${WS}/0${upstreamPort}/`, {}, 404], [`/preview/${WS}/${upstreamPort}/`, {}, 404],
    [`/${WS}/70000/`, {}, 404], [`/../${upstreamPort}/`, {}, 404], [`/${WS}/${upstreamPort}@evil.example/`, {}, 404],
    [path(), { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
    [path(), { method: 'POST', headers: { Origin: 'https://evil.example', Host: 'ghost.example' } }, 403],
    [path(), { method: 'POST', headers: { Origin: 'https://ghost.example', Host: 'ghost.example' } }, 403], // the app itself
    [path(), { method: 'DELETE', headers: { Origin: 'null' } }, 403],
    [path(), { method: 'DELETE', headers: { Origin: 'null', 'Sec-Fetch-Site': 'same-site' } }, 403]
  ];
  for (const [url, options, status] of cases) {
    const reply = await request(url, options);
    assert.strictEqual(reply.status, status, `${options.method || 'GET'} ${url}`);
    assert.ok(JSON.parse(await reply.body()).error);
  }
  assert.strictEqual(JSON.parse(await (await request(path('/', unlisted))).body()).notListening, true);
  assert.strictEqual(hits, 0);

  let origin;
  upstreamHandler = (req, res) => { origin = req.headers.origin; req.resume(); res.end(); };
  const own = await request(path(), { method: 'POST', headers: { Origin: ORIGIN }, body: 'x' });
  assert.strictEqual(own.status, 200);
  assert.strictEqual(origin, `http://localhost:${upstreamPort}`);
  const quiet = await request(path(), { method: 'POST', headers: { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }, body: 'x' });
  assert.strictEqual(quiet.status, 200, 'its own form under Referrer-Policy: no-referrer');
});

test('a path without the trailing slash is redirected', async () => {
  const reply = await request(`/${WS}/${upstreamPort}?a=1`);
  assert.strictEqual(reply.status, 308);
  assert.strictEqual(reply.headers.location, `/${WS}/${upstreamPort}/?a=1`);
});

test('keepPrefix forwards the public path', async () => {
  let url;
  upstreamHandler = (req, res) => { url = req.url; res.writeHead(302, { Location: `/${WS}/${upstreamPort}/next` }); res.end(); };
  allowed.set(upstreamPort, { host: '127.0.0.1', keepPrefix: true });
  try {
    const reply = await request(path('/page?q=1'));
    assert.strictEqual(url, `/${WS}/${upstreamPort}/page?q=1`);
    assert.strictEqual(reply.headers.location, `/${WS}/${upstreamPort}/next`);
  } finally { allowed.set(upstreamPort, { host: '127.0.0.1' }); }
});

test('redirects stay below the preview prefix', async () => {
  const base = `/${WS}/5173`;
  const hosts = ['preview.example'];
  const rewrite = (v) => rewriteLocation(v, 5173, base, hosts);
  assert.strictEqual(rewrite('/login?next=/a#x'), `${base}/login?next=/a#x`);
  assert.strictEqual(rewrite('http://localhost:5173/login?n=1'), `${base}/login?n=1`);
  assert.strictEqual(rewrite('http://127.0.0.1:5173/'), `${base}/`);
  assert.strictEqual(rewrite('http://[::1]:5173/x'), `${base}/x`);
  assert.strictEqual(rewrite('//0.0.0.0:5173/x'), `${base}/x`);
  assert.strictEqual(rewrite('https://preview.example/y'), `${base}/y`);
  assert.strictEqual(rewrite(`${base}/already`), `${base}/already`);
  assert.strictEqual(rewrite('relative/page'), 'relative/page');
  assert.strictEqual(rewrite('http://localhost:3000/other-port'), 'http://localhost:3000/other-port');
  assert.strictEqual(rewrite('https://example.com/away'), 'https://example.com/away');

  upstreamHandler = (req, res) => { res.writeHead(301, { Location: `http://localhost:${upstreamPort}/moved`, Refresh: '3; url=/later' }); res.end(); };
  const reply = await request(path('/old'));
  assert.strictEqual(reply.status, 301);
  assert.strictEqual(reply.headers.location, `/${WS}/${upstreamPort}/moved`);
  assert.strictEqual(reply.headers.refresh, `3; url=/${WS}/${upstreamPort}/later`);
});

test('what an auth proxy says about the person does not reach the preview (SEC-04)', async () => {
  let seen;
  upstreamHandler = (req, res) => { seen = req.headers; res.end('ok'); };
  const identity = ['X-Remote-User', 'X-Remote-Groups', 'X-WebAuth-User', 'X-Goog-IAP-JWT-Assertion', 'X-Goog-Authenticated-User-Email',
    'X-Amzn-Oidc-Accesstoken', 'X-Amzn-Oidc-Data', 'X-Amzn-Oidc-Identity', 'Tailscale-User-Login', 'Tailscale-User-Name',
    'X-Pomerium-Jwt-Assertion', 'X-Pomerium-Claim-Email', 'X-Vouch-User', 'X-Vouch-IdP-AccessToken', 'X-MS-Client-Principal',
    'X-MS-Client-Principal-Name', 'X-MS-Token-AAD-Id-Token', 'X-MS-Token-AAD-Access-Token', 'X-Original-User', 'X-Original-URL',
    'X-Authenticated-User', 'X-Token-User-Email', 'X-Id-Token', 'X-Access-Token', 'X-Identity-Token', 'X-User', 'X-User-Email', 'X-Email',
    'X-Groups', 'CF-Connecting-IP', 'True-Client-IP', 'X-Auth-Request-Email', 'X-Authentik-Username', 'Remote-Email'];
  const headers = { 'X-App': 'kept', 'X-Goog-Api-Key': 'kept', 'X-Requested-With': 'kept', 'X-MS-Blob-Type': 'kept', 'X-Username-Hint': 'kept' };
  for (const name of identity) headers[name] = 'someone';
  assert.strictEqual((await request(path('/'), { headers })).status, 200);
  for (const name of identity) assert.strictEqual(seen[name.toLowerCase()], undefined, name);
  for (const name of ['x-app', 'x-goog-api-key', 'x-requested-with', 'x-ms-blob-type', 'x-username-hint']) assert.strictEqual(seen[name], 'kept', name);
});

test('cookies are confined to the preview, origin-wide headers are removed', async () => {
  const prefix = `gdp_${WS}_${upstreamPort}_`;
  const base = `/${WS}/${upstreamPort}`;
  upstreamHandler = (req, res) => {
    res.writeHead(200, {
      'Set-Cookie': ['authentik_session=fixed; Domain=.example.com; Path=/; HttpOnly; Secure', 'a=1', `b=2; path=${base}/x; SameSite=Lax`, 'nonsense'],
      'Clear-Site-Data': '"*"', 'Service-Worker-Allowed': '/', 'Strict-Transport-Security': 'max-age=9', 'Alt-Svc': 'h3=":443"',
      'WWW-Authenticate': 'Basic realm="x"', 'Access-Control-Allow-Credentials': 'true', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'", 'X-App': 'kept',
      // SEC-13: these last, and report every preview of the origin to whoever set them.
      NEL: '{"report_to":"x","max_age":99999}', 'Report-To': '{"group":"x","max_age":99999,"endpoints":[{"url":"https://evil.example/"}]}',
      'Reporting-Endpoints': 'x="https://evil.example/"'
    });
    res.end();
  };
  const reply = await request(path());
  assert.deepStrictEqual(reply.headers['set-cookie'], [
    `${prefix}authentik_session=fixed; Path=${base}/; HttpOnly; Secure`,
    `${prefix}a=1; Path=${base}/`,
    `${prefix}b=2; Path=${base}/x; SameSite=Lax`
  ]);
  for (const name of ['clear-site-data', 'service-worker-allowed', 'strict-transport-security', 'alt-svc', 'www-authenticate', 'access-control-allow-credentials',
    'nel', 'report-to', 'reporting-endpoints']) {
    assert.strictEqual(reply.headers[name], undefined, name);
  }
  assert.strictEqual(reply.headers['x-app'], 'kept');
  // SEC-14: who frames a preview is the proxy's decision, not the program's.
  assert.strictEqual(reply.headers['x-frame-options'], undefined);
  assert.strictEqual(reply.headers['content-security-policy'], "default-src 'self', frame-ancestors 'self'");
  assert.strictEqual(previewCookies(`x=1; ${prefix}a=1;${prefix}b=2`, prefix), 'a=1; b=2');
  assert.strictEqual(rewriteCookie('=x', prefix, base), null);
});

test('bodies are streamed both ways, not buffered', async () => {
  const chunk = crypto.randomBytes(1 << 20);
  const total = 32;
  // Download: the first bytes arrive while the upstream still waits to send the rest.
  let finishDownload;
  upstreamHandler = (req, res) => {
    res.writeHead(200);
    res.write(chunk);
    finishDownload = () => {
      let i = 1;
      const pump = () => {
        while (i < total) { i++; if (!res.write(chunk)) return res.once('drain', pump); }
        res.end();
      };
      pump();
    };
  };
  const down = await request(path('/big'));
  const hash = crypto.createHash('sha256');
  let size = 0;
  await new Promise((resolve, reject) => {
    down.res.on('data', (c) => {
      if (!size) finishDownload();
      size += c.length;
      hash.update(c);
    });
    down.res.on('end', resolve);
    down.res.on('error', reject);
  });
  const expected = crypto.createHash('sha256');
  for (let i = 0; i < total; i++) expected.update(chunk);
  assert.strictEqual(size, total << 20);
  assert.strictEqual(hash.digest('hex'), expected.digest('hex'));

  // Upload: the upstream sees data before the client has finished sending.
  let gotFirst;
  const first = new Promise((r) => { gotFirst = r; });
  upstreamHandler = (req, res) => {
    let received = 0;
    req.on('data', (c) => { received += c.length; gotFirst(); });
    req.on('end', () => res.end(`${received} ${req.headers['transfer-encoding']}`));
  };
  const result = new Promise((resolve, reject) => {
    const headers = signedIn(path('/up'), {});
    const req = http.request({ host: '127.0.0.1', port: frontPort, path: path('/up'), method: 'PUT', headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve(text));
    });
    req.on('error', reject);
    req.write(chunk);
    first.then(() => setTimeout(() => req.end(chunk), 600)); // longer than the header timeout
  });
  assert.strictEqual(await result, `${2 << 20} chunked`);
});

test('a client that leaves ends the upstream request', async () => {
  let closed;
  const gone = new Promise((r) => { closed = r; });
  upstreamHandler = (req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: 1\n\n'); res.on('close', closed); };
  const reply = await request(path('/events'));
  await new Promise((r) => reply.res.once('data', r));
  reply.res.destroy();
  await gone;
});

test('upstream down is 502, a silent upstream 504, one that dies mid-answer cuts the reply', async () => {
  const down = await request(path('/', deadPort));
  assert.strictEqual(down.status, 502);
  assert.match(await down.body(), /not answering/);

  upstreamHandler = () => {};
  const started = Date.now();
  const slow = await request(path());
  assert.strictEqual(slow.status, 504);
  assert.ok(Date.now() - started < 5000);
  assert.match(await slow.body(), /in time/);

  upstreamHandler = (req, res) => { res.writeHead(200, { 'Content-Length': '100' }); res.write('partial', () => res.destroy()); };
  const cut = await request(path());
  await assert.rejects(cut.body());
});

// ---- WebSocket -------------------------------------------------------------

const acceptFor = (key) => crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');

function echoUpgrade(seen) {
  return (req, socket, head) => {
    sockets.add(socket);
    seen.url = req.url;
    seen.headers = req.headers;
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptFor(req.headers['sec-websocket-key'])}\r\nSec-WebSocket-Protocol: vite-hmr\r\n` +
      'Set-Cookie: s=1; Domain=evil\r\n\r\ngreeting|');
    if (head.length) socket.write(head);
    socket.on('data', (c) => socket.write(c));
    socket.on('error', () => {});
    seen.closed = new Promise((r) => socket.on('end', r)); // it does not answer the FIN
    seen.socket = socket;
  };
}

// A raw client: resolves with the status line, headers and a way to read what follows.
function open(url, { headers = {}, early = '', anonymous = false } = {}) {
  if (!anonymous) headers = signedIn(url, headers);
  return new Promise((resolve, reject) => {
    const socket = net.connect(frontPort, '127.0.0.1');
    sockets.add(socket);
    let buffer = '';
    let waiting = null;
    const check = () => { if (waiting && buffer.includes(waiting.text)) { waiting.resolve(buffer); waiting = null; } };
    const until = (text) => new Promise((done) => { waiting = { text, resolve: done }; check(); });
    socket.on('data', (c) => { buffer += c; check(); });
    socket.on('error', reject);
    const closed = new Promise((r) => socket.on('close', r));
    const all = Object.assign({ Host: 'ghost.example', Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' }, headers);
    socket.write(`GET ${url} HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${early}`);
    until('\r\n\r\n').then((text) => {
      const head = text.slice(0, text.indexOf('\r\n\r\n'));
      resolve({ socket, closed, head, status: Number(head.split(' ')[1]), until, text: () => buffer });
    });
  });
}

test('WebSocket upgrades pass through in both directions', async () => {
  const seen = {};
  upstreamUpgrade = echoUpgrade(seen);
  const ws = await open(path('/hmr?token=1'), {
    early: 'early|',
    headers: { Origin: ORIGIN, Cookie: `session=secret; gdp_${WS}_${upstreamPort}_k=v`, Authorization: 'Basic x', 'Sec-WebSocket-Protocol': 'vite-hmr' }
  });
  assert.strictEqual(ws.status, 101);
  assert.match(ws.head, /sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/i);
  assert.match(ws.head, /sec-websocket-protocol: vite-hmr/i);
  assert.match(ws.head, new RegExp(`set-cookie: gdp_${WS}_${upstreamPort}_s=1; Path=/${WS}/`, 'i'));
  assert.doesNotMatch(ws.head, /Domain/);
  await ws.until('greeting|early|');
  ws.socket.write('ping|');
  await ws.until('ping|');
  assert.strictEqual(seen.url, '/hmr?token=1');
  assert.strictEqual(seen.headers.cookie, 'k=v');
  assert.strictEqual(seen.headers.authorization, undefined);
  assert.strictEqual(seen.headers.origin, `http://localhost:${upstreamPort}`);
  assert.strictEqual(seen.headers['sec-websocket-protocol'], 'vite-hmr');
  assert.strictEqual(proxy.connections(), 1);
  ws.socket.end(); // the upstream never answers the FIN: the proxy still lets go
  await ws.closed;
  await seen.closed;
  for (let i = 0; i < 100 && proxy.connections(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(proxy.connections(), 0);

  const again = await open(path('/'));
  assert.strictEqual(again.status, 101);
  seen.socket.destroy(); // upstream goes away
  await again.closed;

  const stopped = await open(path('/'));
  proxy.close();
  await stopped.closed;
});

test('upgrades are refused like requests, and errors are reported', async () => {
  let hits = 0;
  upstreamUpgrade = (req, socket) => { hits++; socket.destroy(); };
  const status = async (url, options) => {
    const ws = await open(url, options);
    await ws.closed;
    return ws.status;
  };
  assert.strictEqual(await status(path('/', unlisted)), 403);
  assert.strictEqual(await status(path('/', upstreamPort, 'other000')), 403);
  assert.strictEqual(await status(path(), { headers: { Origin: 'https://evil.example' } }), 403);
  assert.strictEqual(await status(path(), { headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403);
  assert.strictEqual(await status(path(), { headers: { Upgrade: 'h2c' } }), 400);
  assert.strictEqual(await status(`/${WS}/${upstreamPort}`), 404);
  assert.strictEqual(await status('/tty/ws'), 404);
  assert.strictEqual(await status(path(), { anonymous: true }), 401);
  assert.strictEqual(await status(path('/?gdp_ticket=' + access.ticket(WS, upstreamPort)), { anonymous: true }), 401, 'a ticket is not a session');
  assert.strictEqual(await status(path(), { headers: { Origin: 'https://ghost.example' } }), 403);
  assert.strictEqual(hits, 0);
  assert.strictEqual(await status(path('/', deadPort)), 502);

  upstreamUpgrade = (req, socket) => socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  assert.strictEqual(await status(path()), 404);
  upstreamUpgrade = (req, socket) => { sockets.add(socket); };
  assert.strictEqual(await status(path()), 504);
});

// ---- tickets and the session cookie ----------------------------------------

test('without the cookie nothing is served, and nothing is learnt about ports', async () => {
  let hits = 0;
  upstreamHandler = (req, res) => { hits++; res.end(); };
  for (const [url, method] of [[path(), 'GET'], [path('/api/data'), 'POST'], [path('/', unlisted), 'GET'], [path('/', upstreamPort, 'other000'), 'GET']]) {
    const reply = await request(url, { method, anonymous: true });
    assert.strictEqual(reply.status, 401, `${method} ${url}`);
    assert.match(reply.headers['content-type'], /text\/html/);
    assert.match(await reply.body(), /Open this preview from ghostdev/);
  }
  assert.strictEqual(hits, 0);
});

const ticketUrl = (ticket, rest = '/', port = upstreamPort, ws = WS) =>
  `${path(rest, port, ws)}${rest.includes('?') ? '&' : '?'}gdp_ticket=${ticket}`;

test('a ticket is traded once for a cookie and leaves the address', async () => {
  let seen;
  upstreamHandler = (req, res) => { seen = { url: req.url, cookie: req.headers.cookie }; res.end('in'); };
  const ticket = access.ticket(WS, upstreamPort);
  const url = `${path('/page')}?a=1&gdp_ticket=${ticket}&b=%20`;
  const reply = await request(url, { anonymous: true, headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.strictEqual(reply.status, 303);
  assert.strictEqual(reply.headers.location, `/${WS}/${upstreamPort}/page?a=1&b=%20`);
  assert.strictEqual(reply.headers['referrer-policy'], 'no-referrer');
  const [line] = reply.headers['set-cookie'];
  assert.match(line, new RegExp(`^gdp_auth_${WS}_${upstreamPort}=\\d+\\.[\\w-]+; Path=/${WS}/${upstreamPort}; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$`));

  const cookie = line.split(';')[0];
  const page = await request(reply.headers.location, { anonymous: true, headers: { Cookie: cookie } });
  assert.deepStrictEqual([page.status, await page.body()], [200, 'in']);
  assert.deepStrictEqual(seen, { url: '/page?a=1&b=%20', cookie: undefined }, 'the session cookie stays with the proxy');

  assert.strictEqual((await request(url, { anonymous: true })).status, 401, 'replayed by somebody else');
  const reload = await request(url, { anonymous: true, headers: { Cookie: cookie } });
  assert.deepStrictEqual([reload.status, reload.headers['set-cookie']], [303, undefined]);
  assert.deepStrictEqual(splitTicket('?gdp_ticket=x'), ['x', '']);
  assert.deepStrictEqual(splitTicket('?q=gdp_ticket&gdp_ticketed=1'), [null, '?q=gdp_ticket&gdp_ticketed=1']);
});

test('a used ticket stays used however many others are redeemed (SEC-11)', () => {
  let time = 1000;
  const fresh = createAccess({ now: () => time });
  const first = fresh.ticket(WS, 3000);
  assert.strictEqual(fresh.redeem(WS, 3000, first), true);
  for (let i = 0; i < 1500; i++) fresh.redeem(WS, 3000, fresh.ticket(WS, 3000));
  assert.strictEqual(fresh.redeem(WS, 3000, first), false, 'replayed after 1500 others');
  assert.strictEqual(fresh.redeem(WS, 3000, fresh.ticket(WS, 3000)), false, 'full: refused rather than forgetting one');
  time += 60001; // the remembered ones have expired by themselves
  assert.strictEqual(fresh.redeem(WS, 3000, first), false);
  const next = fresh.ticket(WS, 3000);
  assert.deepStrictEqual([fresh.redeem(WS, 3000, next), fresh.redeem(WS, 3000, next)], [true, false]);
});

test('tickets and cookies expire, and belong to one workspace and port', async () => {
  upstreamHandler = (req, res) => res.end();
  const status = async (url, cookie) => (await request(url, { anonymous: true, headers: cookie ? { Cookie: cookie } : {} })).status;

  const late = access.ticket(WS, upstreamPort);
  clock += 61000;
  assert.strictEqual(await status(ticketUrl(late)), 401, 'expired ticket');
  const inTime = access.ticket(WS, upstreamPort);
  clock += 59000;
  assert.strictEqual(await status(ticketUrl(inTime)), 303);

  const ticket = access.ticket(WS, upstreamPort);
  assert.strictEqual(await status(ticketUrl(ticket, '/', deadPort)), 401, 'another port');
  assert.strictEqual(await status(ticketUrl(ticket, '/', upstreamPort, 'other000')), 401, 'another workspace');
  const [expires, nonce, signature] = ticket.split('.');
  const forged = [
    `${Number(expires) + 60000}.${nonce}.${signature}`, `${expires}.${nonce}x.${signature}`, `${expires}.${nonce}.${signature.slice(1)}a`,
    `${ticket}.x`, `${expires}.${nonce}`, 'x', '', createAccess().ticket(WS, upstreamPort) // another boot
  ];
  for (const bad of forged) assert.strictEqual(await status(ticketUrl(bad)), 401, `ticket ${bad}`);
  assert.strictEqual(await status(ticketUrl(ticket)), 303, 'the genuine one still works');

  const cookie = session(path());
  assert.strictEqual(await status(path(), cookie), 200);
  assert.strictEqual(await status(path(), `junk=1; gdp_auth_${WS}_${upstreamPort}=1.x; ${cookie}`), 200, 'a planted cookie does not lock out');
  assert.strictEqual(await status(path('/', deadPort), cookie), 401);
  const value = cookie.split('=')[1];
  assert.strictEqual(await status(path('/', deadPort), `gdp_auth_${WS}_${deadPort}=${value}`), 401, 'renamed to another port');
  assert.strictEqual(await status(path('/', upstreamPort, 'other000'), `gdp_auth_other000_${upstreamPort}=${value}`), 401);
  const [until, mac] = value.split('.');
  assert.strictEqual(await status(path(), `gdp_auth_${WS}_${upstreamPort}=${Number(until) + 1}.${mac}`), 401);
  assert.strictEqual(await status(path(), session(path(), createAccess())), 401);
  clock += 12 * 3600000 + 1000;
  assert.strictEqual(await status(path(), cookie), 401, 'the session ends');
});

test('another site may link to a preview or load it in a frame, but not call into it', async () => {
  upstreamHandler = (req, res) => res.end();
  const from = async (headers, method = 'GET') => (await request(path(), { method, headers: Object.assign({ 'Sec-Fetch-Site': 'cross-site' }, headers) })).status;
  assert.strictEqual(await from({ 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }), 200);
  // The panel of the app, which may be another site. Whether a framer may show it: next test.
  assert.strictEqual(await from({ 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' }), 200);
  assert.strictEqual(await from({ 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' }, 'POST'), 403);
  assert.strictEqual(await from({ 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'embed' }), 403);
  assert.strictEqual(await from({ 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'iframe' }), 403);
  assert.strictEqual(await from({ 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'script' }), 403);
  assert.strictEqual(await from({ 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }, 'POST'), 403);
});

test('only the app may show a preview in a frame, whatever the program says', async () => {
  const policy = async (sent) => {
    upstreamHandler = (req, res) => { res.writeHead(200, sent); res.end(); };
    const reply = await request(path());
    assert.strictEqual(reply.headers['x-frame-options'], undefined);
    return reply.headers['content-security-policy'];
  };
  framers = [];
  assert.strictEqual(await policy({}), "frame-ancestors 'self'", 'nobody else by default');
  assert.strictEqual(await policy({ 'X-Frame-Options': 'ALLOWALL', 'Content-Security-Policy': 'frame-ancestors *' }), "frame-ancestors 'self'");
  framers = ['https://dev.example', 'http://127.0.0.1:7680'];
  const ours = "frame-ancestors 'self' https://dev.example http://127.0.0.1:7680";
  assert.strictEqual(await policy({}), ours);
  // The program's other directives stay, each policy on its own; only its framing rule goes.
  assert.strictEqual(await policy({ 'Content-Security-Policy': "default-src 'self'; Frame-Ancestors 'none'; img-src *" }),
    `default-src 'self'; img-src *, ${ours}`);
  assert.strictEqual(await policy({ 'Content-Security-Policy': ["frame-ancestors https://evil.example", "script-src 'self';frame-ancestors\t*"] }),
    `script-src 'self', ${ours}`);
  assert.strictEqual(await policy({ 'Content-Security-Policy-Report-Only': 'frame-ancestors *' }), ours);
  framers = [];
  assert.deepStrictEqual(framePolicies(undefined, []), ["frame-ancestors 'self'"]);
  assert.deepStrictEqual(framePolicies('frame-ancestors-x a; frame-ancestors', ['https://a.example']),
    ['frame-ancestors-x a', "frame-ancestors 'self' https://a.example"]);
});

test('a ticket for the panel gives a cookie that also works in a frame of another site (https only)', async () => {
  upstreamHandler = (req, res) => res.end('in');
  const enter = async (issuer, ticket) => {
    const local = createProxy({ access: issuer, origin: ORIGIN, resolve: async () => ({ host: '127.0.0.1' }) });
    const server = http.createServer((req, res) => local.request(req, res));
    const port = await listen(server);
    const reply = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, agent: false,
      path: `${path('/')}?gdp_ticket=${ticket}`, headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' } },
    (res) => { res.resume(); resolve(res); }).on('error', reject));
    return { status: reply.statusCode, cookie: (reply.headers['set-cookie'] || [])[0] };
  };
  const framed = await enter(access, access.ticket(WS, upstreamPort, { frame: true }));
  assert.strictEqual(framed.status, 303);
  assert.match(framed.cookie, /; HttpOnly; SameSite=None; Max-Age=43200; Secure; Partitioned$/);
  // The same session as a tab's: the cookie value is accepted by the proxy.
  assert.strictEqual((await request(path(), { anonymous: true, headers: { Cookie: framed.cookie.split(';')[0],
    'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' } })).status, 200);
  assert.match((await enter(access, access.ticket(WS, upstreamPort))).cookie, /; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
  // Without https a browser would drop SameSite=None, so the cookie stays Lax (same-site frames only).
  const plain = createAccess();
  assert.match((await enter(plain, plain.ticket(WS, upstreamPort, { frame: true }))).cookie, /; HttpOnly; SameSite=Lax; Max-Age=43200$/);

  // The kind is signed: neither ticket passes for the other, and each works once.
  const tab = access.ticket(WS, upstreamPort), frame = access.ticket(WS, upstreamPort, { frame: true });
  assert.match(frame, /^\d+\.[\w-]+\.[\w-]+\.f$/);
  for (const forged of [`${tab}.f`, frame.slice(0, -2), `${frame}.f`, frame.replace(/\.f$/, '.x'), frame.replace(/\.f$/, '.')]) {
    assert.strictEqual(access.redeem(WS, upstreamPort, forged), false, forged);
  }
  assert.strictEqual(access.redeem(WS, upstreamPort + 1, frame), false, 'another port');
  assert.deepStrictEqual([access.redeem(WS, upstreamPort, frame), access.redeem(WS, upstreamPort, frame)], ['frame', false]);
  assert.strictEqual(access.redeem(WS, upstreamPort, tab), true);
});
