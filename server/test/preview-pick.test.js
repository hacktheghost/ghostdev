'use strict';
// "Pick element" of the preview browser: which single answer gets the picker, what is done to
// that answer and to nothing else, and the parts of the picker that need no browser.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { createProxy } = require('../modules/preview/proxy');
const { createAccess } = require('../modules/preview/access');
const { createPicks, documentRequest, injectable, picker, pickerTag, allowScript } = require('../modules/preview/pick');

const WS = 'abcd1234';
const ORIGIN = 'https://preview.example';
const APP = 'https://dev.example';
let clock = Date.now();
const now = () => clock;

// ---- the grant ---------------------------------------------------------------------------

test('a pick is armed by its own ticket being redeemed, and taken once', () => {
  const picks = createPicks({ now, armMs: 1000 });
  const nonce = picks.issue('ticket-a', WS, 3000, APP, now() + 60000);
  assert.match(nonce, /^[\w-]{24}$/);
  assert.notStrictEqual(picks.issue('ticket-b', WS, 3001, APP, now() + 60000), nonce);
  assert.strictEqual(picks.take(WS, 3000), null, 'asking for a ticket arms nothing');
  assert.strictEqual(picks.redeemed('some other ticket'), false);
  assert.strictEqual(picks.take(WS, 3000), null);
  assert.strictEqual(picks.redeemed('ticket-a'), true);
  assert.strictEqual(picks.redeemed('ticket-a'), false, 'once');
  assert.strictEqual(picks.take(WS, 3001), null, 'another port');
  assert.strictEqual(picks.take('zzzz9999', 3000), null, 'another workspace');
  const grant = picks.take(WS, 3000);
  assert.deepStrictEqual([grant.nonce, grant.origin], [nonce, APP]);
  assert.strictEqual(picks.take(WS, 3000), null, 'one document only');
});

test('a pick expires: with its ticket before it is redeemed, soon after', () => {
  const picks = createPicks({ now, armMs: 1000 });
  picks.issue('late', WS, 3000, APP, now() + 60000);
  clock += 60001;
  assert.strictEqual(picks.redeemed('late'), false);
  picks.issue('slow', WS, 3000, APP, now() + 60000);
  assert.strictEqual(picks.redeemed('slow'), true);
  clock += 1001;
  assert.strictEqual(picks.take(WS, 3000), null, 'the document was not asked for in time');

  // A redirect hands it back for the next document, unless it ran out or a newer one is there.
  picks.issue('one', WS, 3000, APP, now() + 60000);
  picks.redeemed('one');
  const grant = picks.take(WS, 3000);
  picks.giveBack(WS, 3000, grant);
  assert.strictEqual(picks.take(WS, 3000), grant);
  clock += 1001;
  picks.giveBack(WS, 3000, grant);
  assert.strictEqual(picks.take(WS, 3000), null);
  assert.strictEqual(picks.size(), 0);
});

test('tickets that are never used do not pile up', () => {
  const picks = createPicks({ now });
  for (let i = 0; i < 500; i++) picks.issue(`t${i}`, WS, 3000, APP, now() + 60000);
  assert.ok(picks.size() <= 64, String(picks.size()));
  assert.strictEqual(picks.redeemed('t0'), false, 'the oldest were dropped');
  assert.strictEqual(picks.redeemed('t499'), true);
});

// ---- which answers ------------------------------------------------------------------------

test('only a page loading in the frame, only HTML as it is', () => {
  const req = (headers, method = 'GET') => ({ method, headers });
  assert.strictEqual(documentRequest(req({ 'sec-fetch-dest': 'iframe' })), true);
  for (const dest of ['script', 'image', 'empty', 'document', 'style']) assert.strictEqual(documentRequest(req({ 'sec-fetch-dest': dest, accept: 'text/html' })), false, dest);
  assert.strictEqual(documentRequest(req({ 'sec-fetch-dest': 'iframe' }, 'POST')), false);
  // Browsers leave Sec-Fetch-* out over plain http to another machine: Accept decides then.
  assert.strictEqual(documentRequest(req({ accept: 'text/html,application/xhtml+xml,*/*;q=0.8' })), true);
  assert.strictEqual(documentRequest(req({ accept: '*/*' })), false);
  assert.strictEqual(documentRequest(req({})), false);

  const reply = (statusCode, headers) => ({ statusCode, headers });
  assert.strictEqual(injectable(reply(200, { 'content-type': 'text/html; charset=utf-8' })), true);
  assert.strictEqual(injectable(reply(200, { 'content-type': 'TEXT/HTML' })), true);
  assert.strictEqual(injectable(reply(200, { 'content-type': 'text/html', 'content-encoding': 'identity' })), true);
  assert.strictEqual(injectable(reply(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })), false);
  assert.strictEqual(injectable(reply(200, { 'content-type': 'text/html; charset=UTF-16' })), false);
  assert.strictEqual(injectable(reply(200, { 'content-type': 'application/json' })), false);
  assert.strictEqual(injectable(reply(200, { 'content-type': 'text/htmlx' })), false);
  assert.strictEqual(injectable(reply(200, {})), false);
  for (const status of [204, 206, 301, 304, 404, 500]) assert.strictEqual(injectable(reply(status, { 'content-type': 'text/html' })), false, String(status));
});

// ---- the script ---------------------------------------------------------------------------

test('the picker is one self-contained ASCII script whose hash names it exactly', () => {
  const tag = pickerTag({ nonce: 'N', origin: APP, base: `/${WS}/3000` });
  const m = /^<script data-ghostdev="pick">([\s\S]*)<\/script>$/.exec(tag.html);
  assert.ok(m);
  assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(m[1]), 'ASCII only: it is appended to pages of any ASCII-compatible charset');
  assert.ok(!/<\/script|<!--/i.test(m[1]), 'nothing that ends the element early');
  assert.strictEqual(tag.hash, `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`);
  assert.ok(m[1].endsWith(`({"nonce":"N","origin":"${APP}","base":"/${WS}/3000"});`));
  assert.notStrictEqual(pickerTag({ nonce: 'M', origin: APP, base: '/x' }).hash, tag.hash);
  // Whatever the values, they stay inside the script as data.
  const odd = pickerTag({ nonce: '</script><script>alert(1)</script>', origin: 'x\u2028y', base: '<!--' });
  assert.strictEqual(odd.html.match(/<\/script>/g).length, 1);
  assert.ok(!odd.html.includes('<!--') && !odd.html.includes('\u2028'));
  // It runs as a function: no syntax a browser would refuse.
  assert.doesNotThrow(() => new Function(m[1].replace(/\(\{"nonce".*$/, '({"helpers":true});')));
  // No way out of the page except postMessage to the frame's parent.
  for (const word of ['fetch', 'XMLHttpRequest', 'WebSocket', 'sendBeacon', 'cookie', 'localStorage', 'eval(', 'innerHTML', 'top.']) {
    assert.ok(!m[1].includes(word), word);
  }
});

// The few things of a DOM that selectorOf reads.
function el(tag, { id = '', children = [] } = {}) {
  const node = { nodeType: 1, localName: tag, id, children, parentElement: null };
  for (const child of children) child.parentElement = node;
  return node;
}
const docOf = (root) => {
  const all = [];
  (function walk(n) { all.push(n); n.children.forEach(walk); })(root);
  return { querySelectorAll: (sel) => all.filter((n) => '#' + n.id === sel) };
};

test('a selector leads from a unique id, or from body, to the element', () => {
  const { selectorOf, clip, describe } = picker({ helpers: true, base: `/${WS}/3000` });
  const target = el('a');
  const twin = el('p', { id: 'dup' });
  const card = el('div', { id: 'card', children: [el('p'), el('span'), el('p', { children: [el('b'), target] })] });
  const plain = el('li');
  const odd = el('p', { id: '1 strange"id' });
  const body = el('body', { children: [el('header'), el('main', { children: [card, twin, el('p', { id: 'dup' })] }), el('ul', { children: [el('li'), plain, el('li')] }), odd] });
  const html = el('html', { children: [el('head'), body] });
  const doc = docOf(html);
  assert.strictEqual(selectorOf(target, doc), '#card > p:nth-of-type(2) > a');
  assert.strictEqual(selectorOf(card, doc), '#card');
  assert.strictEqual(selectorOf(plain, doc), 'body > ul > li:nth-of-type(2)');
  assert.strictEqual(selectorOf(twin, doc), 'body > main > p:nth-of-type(1)', 'an id used twice names nothing');
  assert.strictEqual(selectorOf(odd, doc), 'body > p', 'an id that would need escaping is not written');
  assert.strictEqual(selectorOf(body, doc), 'body');
  assert.strictEqual(selectorOf(html, doc), 'html');

  // Very deep trees and very long values are cut.
  let deep = el('i');
  const leaf = deep;
  for (let i = 0; i < 300; i++) deep = el('div', { children: [deep] });
  assert.ok(selectorOf(leaf, docOf(deep)).length <= 501);
  assert.strictEqual(clip('abcdef', 3), 'abc\u2026');
  assert.strictEqual(clip(null, 3), '');

  const found = describe(Object.assign(target, { innerText: '  Read \n more ', outerHTML: '<a href="/x">' + 'y'.repeat(9000) + '</a>' }), doc,
    { pathname: `/${WS}/3000/docs/a`, search: '?tab=2' });
  assert.deepStrictEqual([found.selector, found.tag, found.text, found.page], ['#card > p:nth-of-type(2) > a', 'a', 'Read more', '/docs/a?tab=2']);
  assert.strictEqual(found.html.length, 4001);
  assert.strictEqual(describe(target, doc, { pathname: `/${WS}/3000`, search: '' }).page, '/');
});

// ---- the page's own script policy -----------------------------------------------------------

test('a policy that would refuse the picker allows that one script, and nothing else changes', () => {
  const H = "'sha256-abc='";
  const one = (policy) => allowScript([policy], H)[0];
  assert.strictEqual(one("frame-ancestors 'self'"), "frame-ancestors 'self'", 'no script policy: nothing to allow');
  assert.strictEqual(one("script-src 'self'; img-src *"), `script-src 'self' ${H}; img-src *`);
  assert.strictEqual(one("script-src 'none'"), `script-src ${H}`);
  assert.strictEqual(one("script-src 'self' 'nonce-r4nd'"), `script-src 'self' 'nonce-r4nd' ${H}`);
  assert.strictEqual(one("script-src 'unsafe-inline' 'strict-dynamic' 'nonce-x'"), `script-src 'unsafe-inline' 'strict-dynamic' 'nonce-x' ${H}`);
  // Inline scripts already run: a hash would switch the page's own ones off.
  assert.strictEqual(one("script-src 'self' 'unsafe-inline'"), "script-src 'self' 'unsafe-inline'");
  assert.strictEqual(one("default-src 'self' 'unsafe-inline'"), "default-src 'self' 'unsafe-inline'");
  // script-src-elem decides for <script> elements when it is there.
  assert.strictEqual(one("script-src 'unsafe-inline'; script-src-elem 'self'"), `script-src 'unsafe-inline'; script-src-elem 'self' ${H}`);
  // default-src stays as it is: scripts get a directive of their own.
  assert.strictEqual(one("default-src 'self'; img-src data:"), `default-src 'self'; img-src data:; script-src 'self' ${H}`);
  assert.strictEqual(one("DEFAULT-SRC 'none'"), `DEFAULT-SRC 'none'; script-src ${H}`);
  assert.deepStrictEqual(allowScript(["script-src 'self'", "frame-ancestors 'self' https://dev.example"], H),
    [`script-src 'self' ${H}`, "frame-ancestors 'self' https://dev.example"]);
  assert.deepStrictEqual(allowScript(undefined, H), []);
});

// ---- through the proxy ----------------------------------------------------------------------

const servers = [];
const listen = (server) => new Promise((resolve) => {
  servers.push(server);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const access = createAccess({ secure: true, now });
const picks = createPicks({ now });
const PAGE = '<!doctype html><html><head><title>t</title></head><body><h1 id="hero">Hello</h1></body></html>';
let upstreamHandler = (req, res) => res.end();
let upstreamPort, frontPort, proxy;

test.before(async () => {
  upstreamPort = await listen(http.createServer((req, res) => upstreamHandler(req, res)));
  proxy = createProxy({ access, origin: ORIGIN, picks, frameAncestors: () => [APP], resolve: async () => ({ host: '127.0.0.1' }) });
  frontPort = await listen(http.createServer((req, res) => proxy.request(req, res)));
});
test.after(async () => {
  proxy.close();
  for (const server of servers) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
});

const base = () => `/${WS}/${upstreamPort}`;
const cookie = () => access.cookie(WS, upstreamPort).split(';')[0];
function get(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: frontPort, path, headers: Object.assign({ Cookie: cookie() }, headers), agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks), body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}
const FRAME = { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'cross-site', Accept: 'text/html' };
// What the app and the frame do before the page loads: a ticket asked with `pick`, redeemed.
async function arm() {
  const ticket = access.ticket(WS, upstreamPort, { frame: true });
  const nonce = picks.issue(ticket, WS, upstreamPort, APP, Number(ticket.split('.')[0]));
  const entry = await get(`${base()}/?gdp_ticket=${ticket}`, Object.assign({}, FRAME, { Cookie: '' }));
  assert.strictEqual(entry.status, 303);
  return nonce;
}
const html = (res, body = PAGE, headers = {}) => { res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) }, headers)); res.end(body); };

test('the page that loads after a pick ticket ends with the picker; the next one does not', async () => {
  let seen;
  upstreamHandler = (req, res) => { seen = req.headers; html(res, PAGE, { ETag: '"v1"', 'Cache-Control': 'max-age=600' }); };
  const nonce = await arm();
  const first = await get(`${base()}/`, Object.assign({ 'Accept-Encoding': 'gzip, br', 'If-None-Match': '"v1"', 'If-Modified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT', Range: 'bytes=0-10' }, FRAME));
  assert.strictEqual(first.status, 200);
  assert.ok(first.body.startsWith(PAGE), 'the program’s bytes come first, untouched');
  const tail = first.body.slice(PAGE.length);
  assert.deepStrictEqual(tail, pickerTag({ nonce, origin: APP, base: base() }).html);
  assert.ok(tail.includes(JSON.stringify(nonce)) && tail.includes(JSON.stringify(APP)));
  // Asked for whole and uncompressed, whatever the browser's cache held.
  assert.strictEqual(seen['accept-encoding'], 'identity');
  for (const name of ['if-none-match', 'if-modified-since', 'range']) assert.strictEqual(seen[name], undefined, name);
  // No longer the program's own answer: no length or validator of it, and never cached.
  assert.strictEqual(first.headers['content-length'], undefined);
  assert.strictEqual(first.headers.etag, undefined);
  assert.strictEqual(first.headers['cache-control'], 'no-store');
  assert.strictEqual(first.headers['content-security-policy'], `frame-ancestors 'self' ${APP}`, 'framing is as ever');

  const second = await get(`${base()}/`, Object.assign({ 'Accept-Encoding': 'gzip' }, FRAME));
  assert.strictEqual(second.body, PAGE);
  assert.strictEqual(seen['accept-encoding'], 'gzip');
  assert.strictEqual(second.headers.etag, '"v1"');
  assert.strictEqual(second.headers['cache-control'], 'max-age=600');
});

test('without a pick ticket, and for a ticket nobody asked a pick with, nothing is added', async () => {
  upstreamHandler = (req, res) => html(res);
  assert.strictEqual((await get(`${base()}/`, FRAME)).body, PAGE);
  const ticket = access.ticket(WS, upstreamPort, { frame: true });
  assert.strictEqual((await get(`${base()}/?gdp_ticket=${ticket}`, Object.assign({}, FRAME, { Cookie: '' }))).status, 303);
  assert.strictEqual((await get(`${base()}/`, FRAME)).body, PAGE);
  // A pick whose ticket was never redeemed arms nothing either.
  picks.issue(access.ticket(WS, upstreamPort, { frame: true }), WS, upstreamPort, APP, now() + 60000);
  assert.strictEqual((await get(`${base()}/`, FRAME)).body, PAGE);
});

test('scripts, images and data the page asks for are never touched, and do not use the pick up', async () => {
  upstreamHandler = (req, res) => html(res);
  await arm();
  for (const dest of ['script', 'empty', 'image', 'document']) {
    const reply = await get(`${base()}/app.js`, { 'Sec-Fetch-Dest': dest, 'Sec-Fetch-Site': 'same-origin', Accept: 'text/html' });
    assert.strictEqual(reply.body, PAGE, dest);
  }
  assert.ok((await get(`${base()}/`, FRAME)).body.length > PAGE.length, 'still there for the frame’s page');
});

test('what is not plain HTML passes unchanged and the pick is spent', async () => {
  const zipped = zlib.gzipSync(PAGE);
  upstreamHandler = (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip', 'Content-Length': zipped.length }); res.end(zipped); };
  await arm();
  const reply = await get(`${base()}/`, FRAME);
  assert.ok(reply.raw.equals(zipped), 'a program that compresses anyway');
  assert.strictEqual(reply.headers['content-length'], String(zipped.length));
  upstreamHandler = (req, res) => html(res);
  assert.strictEqual((await get(`${base()}/`, FRAME)).body, PAGE);

  upstreamHandler = (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"a":1}'); };
  await arm();
  assert.strictEqual((await get(`${base()}/`, FRAME)).body, '{"a":1}');
  upstreamHandler = (req, res) => { res.writeHead(500, { 'Content-Type': 'text/html' }); res.end(PAGE); };
  await arm();
  assert.strictEqual((await get(`${base()}/`, FRAME)).body, PAGE, 'an error page');
});

test('a redirect passes the pick on to the page it leads to', async () => {
  upstreamHandler = (req, res) => {
    if (req.url === '/') { res.writeHead(302, { Location: '/login' }); return res.end(); }
    html(res);
  };
  const nonce = await arm();
  const hop = await get(`${base()}/`, FRAME);
  assert.deepStrictEqual([hop.status, hop.headers.location, hop.body], [302, `${base()}/login`, '']);
  const landed = await get(hop.headers.location, FRAME);
  assert.ok(landed.body.endsWith(pickerTag({ nonce, origin: APP, base: base() }).html));
  assert.strictEqual((await get(`${base()}/login`, FRAME)).body, PAGE);
});

test('the page’s script policy lets the picker in for that one answer only', async () => {
  upstreamHandler = (req, res) => html(res, PAGE, { 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'" });
  const nonce = await arm();
  const picked = await get(`${base()}/`, FRAME);
  const { hash } = pickerTag({ nonce, origin: APP, base: base() });
  assert.strictEqual(picked.headers['content-security-policy'], `default-src 'self'; script-src 'self' ${hash}, frame-ancestors 'self' ${APP}`);
  assert.strictEqual((await get(`${base()}/`, FRAME)).headers['content-security-policy'], `default-src 'self', frame-ancestors 'self' ${APP}`);
});

test('a streamed page gets the picker after its last chunk', async () => {
  upstreamHandler = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.write(PAGE.slice(0, 20));
    setTimeout(() => res.end(PAGE.slice(20)), 30);
  };
  const nonce = await arm();
  assert.strictEqual((await get(`${base()}/`, FRAME)).body, PAGE + pickerTag({ nonce, origin: APP, base: base() }).html);
});

test('a proxy made without picks never changes an answer', async () => {
  const plain = createProxy({ access, origin: ORIGIN, resolve: async () => ({ host: '127.0.0.1' }) });
  const port = await listen(http.createServer((req, res) => plain.request(req, res)));
  upstreamHandler = (req, res) => html(res);
  const fetchFrom = (path, headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  // Tickets of both kinds still let a browser in, and a pick asked of another proxy means nothing here.
  for (const frame of [true, false]) {
    const ticket = access.ticket(WS, upstreamPort, { frame });
    picks.issue(ticket, WS, upstreamPort, APP, now() + 60000);
    assert.strictEqual((await fetchFrom(`${base()}/?gdp_ticket=${ticket}`, FRAME)).status, 303, `frame: ${frame}`);
    assert.strictEqual((await fetchFrom(`${base()}/`, Object.assign({ Cookie: cookie() }, FRAME))).body, PAGE);
  }
  plain.close();
});
