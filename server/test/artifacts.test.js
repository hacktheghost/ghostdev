'use strict';
// Artifacts against a real server: published with the real `ghostdev` command, looked at,
// commented on and shared as the interface does; and what must not be possible.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const P = require('path');
const { spawn } = require('child_process');
const auth = require('../lib/auth');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');
const { WIN } = require('./helpers/platform');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
const LIMITS = { GHOSTDEV_ARTIFACT_MAX_MB: '0.1', GHOSTDEV_ARTIFACT_MAX_FILES: '5', GHOSTDEV_ARTIFACT_VERSIONS: '3', GHOSTDEV_ARTIFACT_MAX: '4', GHOSTDEV_ARTIFACT_TOTAL_MB: '0.25' };

let ctx, app, one, two;
test.before(async () => {
  ctx = await createProjectBox('gdart-', LIMITS);
  app = ctx.app();
  [one, two] = [await make('one'), await make('two')];
});
test.after(() => ctx.cleanup());

async function make(name, fields) { const w = await ctx.make(name, fields); w.dir = (await app.workspace(w.id)).path; return w; }
function write(w, files) {
  for (const [path, data] of Object.entries(files)) {
    fs.mkdirSync(P.dirname(P.join(w.dir, path)), { recursive: true });
    fs.writeFileSync(P.join(w.dir, path), data);
  }
}
function cli(who, ...args) {
  const child = spawn(process.execPath, [CLI, 'artifact', ...args], { cwd: who.dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GHOSTDEV_URL: `http://127.0.0.1:${app.port}`, GHOSTDEV_WS: who.id, GHOSTDEV_TOKEN: who.token } });
  let out = '', err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
}
const publish = (who, path, more = {}) => ctx.agent(who, 'POST', '/agent/artifacts/publish', Object.assign({ path }, more));
const published = async (...args) => ctx.ok(publish(...args));
const refused = (res, status, code) => assert.deepStrictEqual([res.status, res.json && res.json.code], [status, code], res.text);
// As a browser that has nothing but the address: no header, no cookie. The path goes out as it is.
function visit(path, { method = 'GET', headers = {}, port = app.port } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: path[0] === '/' ? path : `/${path}`, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}
const open = async (id, version) => (await ctx.ok(app.post('/artifacts/open', { id, version }))).path;
const listed = async (id) => (await app.get('/artifacts')).artifacts.find((a) => a.id === id);
const stored = () => P.join(app.server.config.stateDir, 'artifacts');
const clear = async () => { for (const a of (await app.get('/artifacts')).artifacts) await ctx.ok(app.post('/artifacts/remove', { id: a.id })); };

test('an agent publishes, publishes again, and both versions stay', async () => {
  write(one, { 'report.md': '# The report\n\nFirst <b>draft</b>.\n' });
  const first = await cli(one, 'publish', 'report.md');
  assert.strictEqual(first.code, 0, first.err);
  assert.match(first.out, /^published artifact (\w{8}) "The report", version 1/);
  const id = /artifact (\w{8})/.exec(first.out)[1];
  assert.match((await cli(one, 'publish', 'report.md')).out, /nothing changed.*stays at version 1/);
  write(one, { 'report.md': '# The report\n\nSecond.\n' });
  assert.match((await cli(one, 'publish', './report.md', '--title', 'Report, final')).out, /"Report, final", version 2/);
  const a = await listed(id);
  assert.deepStrictEqual([a.workspaceId, a.title, a.source, a.versions.map((v) => [v.n, v.kind])], [one.id, 'Report, final', 'report.md', [[1, 'markdown'], [2, 'markdown']]]);
  const old = await visit(await open(id, 1)), now = await visit(await open(id));
  assert.match(old.text, /First &lt;b&gt;draft&lt;\/b&gt;/);
  assert.match(now.text, /Second/);
  assert.match((await cli(one, 'list')).out, new RegExp(`^${id}  v2  markdown Report, final  \\(report.md\\)`));
  assert.match((await cli(one, 'show', id)).out, /version 1 .*\n {2}version 2 /);
  assert.ok((await app.get('/notices')).some((n) => n.code === 'artifact.published' && n.params.id === id && n.params.version === 2));
  // Another workspace's agent does not see it.
  assert.match((await cli(two, 'list')).out, /no artifacts/);
  for (const args of [['show', id], ['comments', id], ['remove', id], ['publish', '.', '--id', id]]) assert.strictEqual((await cli(two, ...args)).code, 4, args.join(' '));
  assert.strictEqual((await cli(one, 'remove', id)).code, 0);
  assert.strictEqual(await listed(id), undefined);
  assert.ok(!fs.existsSync(P.join(stored(), id)));
  assert.strictEqual((await cli(one, 'nonsense')).code, 2);
});

test('a folder, HTML, a picture and text each have a page; nothing hidden goes along', async () => {
  await clear();
  write(one, { 'site/index.html': '<title>Shop &amp; more</title><script src="app.js"></script><script src="https://cdn.example/x.js"></script>', 'site/app.js': 'let a;', 'site/docs/index.html': 'docs', 'site/.env': 'SECRET=1', 'site/node_modules/x.js': 'x', 'pic.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', 'log.txt': '<i>raw</i>' });
  fs.symlinkSync(P.join(ctx.box.tmp, 'outside'), P.join(one.dir, 'site', 'out'), WIN ? 'junction' : 'dir');
  const site = await cli(one, 'publish', 'site');
  assert.match(site.out, /"Shop & more", version 1[^]*3 hidden file\(s\)[^]*warning: index\.html loads https:\/\/cdn\.example\/x\.js/);
  const id = /artifact (\w{8})/.exec(site.out)[1];
  const at = await open(id);
  const get = (path, options) => visit(at + path, options);
  const index = await get('');
  assert.deepStrictEqual([index.status, index.headers['content-type']], [200, 'text/html; charset=utf-8']);
  assert.match(index.headers['content-security-policy'], /^sandbox allow-scripts; default-src 'none'/);
  assert.deepStrictEqual(['x-content-type-options', 'referrer-policy', 'cache-control'].map((h) => index.headers[h]), ['nosniff', 'no-referrer', 'no-store']);
  assert.match(index.headers['x-robots-tag'], /noindex/);
  // What the page loads is "cross-site" to a browser, and comes without a cookie.
  const script = await get('app.js', { headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'null' } });
  assert.deepStrictEqual([script.status, script.text, script.headers['content-type'], script.headers['access-control-allow-origin']], [200, 'let a;', 'text/javascript; charset=utf-8', '*']);
  assert.strictEqual((await get('docs/')).text, 'docs');
  assert.deepStrictEqual([(await get('docs')).status, (await get('docs')).headers.location], [302, 'docs/']);
  assert.deepStrictEqual([(await visit(at.slice(0, -1))).status, (await get('app.js', { method: 'HEAD' })).text], [302, '']);
  for (const path of ['.env', 'node_modules/x.js', 'out/x', 'nope']) assert.strictEqual((await get(path)).status, 404, path);

  const page = async (path) => visit(await open((await published(one, path)).id));
  const pic = await page('pic.svg');
  assert.match(pic.text, /<img src="pic\.svg"/);
  assert.doesNotMatch(pic.headers['content-security-policy'], /allow-scripts/);
  const raw = await visit(await open((await published(one, 'pic.svg')).id) + 'pic.svg');
  assert.deepStrictEqual([raw.headers['content-type'], /allow-scripts/.test(raw.headers['content-security-policy']), /^sandbox;/.test(raw.headers['content-security-policy'])], ['image/svg+xml', false, true]);
  assert.match((await page('log.txt')).text, /&lt;i&gt;raw&lt;\/i&gt;/);

  const zipped = await app.api('GET', `/artifacts/download?id=${id}`);
  assert.match(zipped.headers['content-disposition'], /^attachment; filename="Shop & more-v1\.zip"/);
  assert.ok(zipped.text.startsWith('PK') && zipped.text.includes('docs/index.html') && !zipped.text.includes('SECRET'));
});

test('only what is in the workspace, and nothing hidden, can be published', async () => {
  fs.writeFileSync(P.join(ctx.box.tmp, 'outside', 'secret.txt'), 'secret');
  if (!WIN) fs.symlinkSync(P.join(ctx.box.tmp, 'outside', 'secret.txt'), P.join(one.dir, 'link.txt'));
  write(one, { '.env': 'A=1', '.git-like/x.txt': 'x', 'blob.bin': Buffer.from([0, 1, 2, 255]), 'empty/readme.txt': 'x' });
  refused(await publish(one, P.join(ctx.box.tmp, 'outside', 'secret.txt')), 403, 'fs.outsideRoot');
  refused(await publish(one, `${'../'.repeat(30)}etc`), WIN ? 404 : 403, WIN ? 'fs.notFound' : 'fs.outsideRoot');
  if (!WIN) refused(await publish(one, 'link.txt'), 403, 'fs.outsideRoot');
  refused(await publish(one, P.join(two.dir, 'README.md')), fs.existsSync(P.join(two.dir, 'README.md')) ? 403 : 404, fs.existsSync(P.join(two.dir, 'README.md')) ? 'fs.outsideRoot' : 'fs.notFound');
  for (const path of ['.env', '.git-like/x.txt']) refused(await publish(one, path), 403, 'artifacts.hidden');
  refused(await publish(one, 'nope.md'), 404, 'fs.notFound');
  refused(await publish(one, 'empty'), 400, 'artifacts.noIndex');
  refused(await publish(one, 'blob.bin'), 400, 'artifacts.badKind');
  for (const path of ['', null, 7, 'a\0b']) refused(await publish(one, path), 400, 'artifacts.badPath');
});

test('an address opens its own files and nothing else', async () => {
  await clear();
  write(one, { 'site/index.html': 'x', 'other.txt': 'other' });
  const a = await published(one, 'site'), b = await published(one, 'other.txt');
  const at = await open(a.id);
  for (const path of ['../', '..%2f', '%2e%2e/', '../../../state.json', '..%2f..%2fstate.json', '..%5c..%5cstate.json', '0', '1.json', './index.html', '/index.html', 'index.html%00', '%', '%ff', 'index.html/', `../${b.id}/1/0`, 'C:%5cWindows', 'constructor', '__proto__']) {
    const res = await visit(at + path);
    assert.strictEqual(res.status, 404, `${path}: ${res.status} ${res.text.slice(0, 80)}`);
    assert.match(res.headers['content-security-policy'], /^sandbox/, path);
  }
  // Every wrong secret gets the same answer: made up, cut short, longer, another case.
  const token = at.split('/')[2];
  const wrong = [];
  for (const t of ['', 'x', 'A'.repeat(43), token.slice(0, -1), `${token}A`, `${token}%00`, a.id, `${a.id}/1`, token === token.toLowerCase() ? token.toUpperCase() : token.toLowerCase()]) wrong.push(await visit(`/artifacts/page/${t}/`));
  assert.deepStrictEqual([...new Set(wrong.map((r) => r.status))], [404]);
  assert.strictEqual(new Set(wrong.map((r) => r.text)).size, 1);
  assert.ok(token.length === 43 && (await open(a.id)) !== at, 'a new one each time');
  // Nothing is written through it.
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.ok([403, 404, 405].includes((await visit(at, { method })).status), method);
  // The rest of the API still refuses what a sandboxed page would send.
  for (const path of ['/artifacts', '/sessions', '/fs/list?path=']) assert.strictEqual((await visit(path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403, path);
});

test('limits: size, files, versions, artifacts, and all of a workspace', async () => {
  await clear();
  const k = (n, c = 'a') => c.repeat(n * 1024);
  write(one, { 'big.txt': k(103), 'many/index.html': 'x', ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`many/${n}.txt`, 'x'])), 'heavy/index.html': k(60), 'heavy/b.txt': k(60) });
  refused(await publish(one, 'big.txt'), 413, 'artifacts.tooLarge');
  refused(await publish(one, 'many'), 413, 'artifacts.tooMany');
  refused(await publish(one, 'heavy'), 413, 'artifacts.tooLarge');
  assert.deepStrictEqual(fs.readdirSync(stored()), [], 'a refusal leaves nothing');
  let a;
  for (let n = 1; n <= 4; n++) { write(one, { 'v.txt': `version ${n}` }); a = await published(one, 'v.txt'); }
  assert.deepStrictEqual(a.versions.map((v) => v.n), [2, 3, 4]);
  assert.deepStrictEqual(fs.readdirSync(P.join(stored(), a.id)).sort(), ['2', '2.json', '3', '3.json', '4', '4.json']);
  refused(await app.post('/artifacts/open', { id: a.id, version: 1 }), 404, 'artifacts.noVersion');
  // A version a link shows is not the one that makes room.
  await ctx.ok(app.post('/artifacts/links', { enabled: true }));
  const link = await ctx.ok(app.post('/artifacts/share', { id: a.id, version: 2 }));
  write(one, { 'v.txt': 'version 5' });
  assert.deepStrictEqual((await published(one, 'v.txt')).versions.map((v) => v.n), [2, 4, 5]);
  assert.match((await visit(link.path)).text, /version 2/);
  write(one, { 'x1.txt': k(90), 'x2.txt': k(90, 'b'), 'x3.txt': k(90, 'c'), 'x4.txt': 'd' });
  await published(one, 'x1.txt');
  await published(one, 'x2.txt');
  refused(await publish(one, 'x3.txt'), 409, 'artifacts.full');
  await published(one, 'x4.txt');
  refused(await publish(one, 'site'), 409, 'artifacts.tooManyArtifacts');
  assert.strictEqual((await cli(one, 'publish', 'site')).code, 5);
  await ctx.ok(app.post('/artifacts/links', { enabled: false }));
});

test('the user comments; the agent is told, reads it, and the user sees that', async () => {
  const boxed = await make('boxed', { agent: 'boxed' });
  write(boxed, { 'plan.md': '# Plan' });
  const { id } = await published(boxed, 'plan.md');
  refused(await app.post('/artifacts/comment', { id, text: '  ' }), 400, 'field.required');
  refused(await app.post('/artifacts/comment', { id, text: 'x'.repeat(4001) }), 400, 'field.tooLong');
  refused(await app.post('/artifacts/comment', { id, version: 9, text: 'x' }), 404, 'artifacts.noVersion');
  await ctx.ok(app.post('/artifacts/comment', { id, version: 1, text: 'Shorter, please.\n$(rm -rf /)\u001b[2J' }));
  const typed = await waitFor(() => ctx.typed(boxed.session).find((l) => l.includes(id)), { what: 'the line in the terminal' });
  assert.strictEqual(typed, `[ghostdev] the user commented on your artifact ${id}. Read it with: ghostdev artifact comments ${id}`);
  assert.strictEqual((await listed(id)).comments[0].seen, false);
  assert.strictEqual((await ctx.agent(boxed, 'GET', `/agent/artifacts/get?id=${id}`)).json.unread, 1);
  const read = await cli(boxed, 'comments', id);
  assert.match(read.out, /the user, on version 1 {2}\(new\)\n {4}Shorter, please\.\n {4}\$\(rm -rf \/\)\[2J\n/);
  assert.strictEqual((await listed(id)).comments[0].seen, true);
  assert.doesNotMatch((await cli(boxed, 'comments', id)).out, /\(new\)/);
  await ctx.ok(app.post('/artifacts/comment/remove', { id, comment: (await listed(id)).comments[0].id }));
  assert.match((await cli(boxed, 'comments', id)).out, /no comments/);
});

test('share links: off until the user turns them on; each one ends when told', async () => {
  await clear();
  write(two, { 'a.html': '<p>one', 'b.txt': 'private' });
  const { id } = await published(two, 'a.html');
  const other = await published(two, 'b.txt');
  assert.strictEqual((await app.get('/artifacts')).links.enabled, false);
  refused(await app.post('/artifacts/share', { id }), 409, 'artifacts.linksOff');
  refused(await app.post('/artifacts/links', { enabled: 'yes' }), 400, 'artifacts.badValue');
  await ctx.ok(app.post('/artifacts/links', { enabled: true }));
  for (const days of [0, -1, 366, '7', NaN, true]) if (!Number.isNaN(days)) refused(await app.post('/artifacts/share', { id, days }), 400, 'artifacts.badDays');
  const fixed = await ctx.ok(app.post('/artifacts/share', { id, version: 1, days: 7 }));
  const newest = await ctx.ok(app.post('/artifacts/share', { id }));
  assert.match(fixed.path, /^artifacts\/page\/[A-Za-z0-9_-]{43}\/$/);
  assert.ok(Math.abs(fixed.expires - Date.now() - 7 * 86400000) < 60000 && newest.expires === null);
  write(two, { 'a.html': '<p>two' });
  await published(two, 'a.html');
  assert.deepStrictEqual([(await visit(fixed.path)).text, (await visit(newest.path)).text], ['<p>one', '<p>two']);
  assert.match((await visit(fixed.path)).headers['content-security-policy'], /^sandbox allow-scripts;/);
  assert.ok((await visit(fixed.path + 'b.txt')).status === 404 && !JSON.stringify(await listed(other.id)).includes('artifacts/page'));
  // Nothing an agent is told contains the address.
  for (const path of ['/agent/artifacts', `/agent/artifacts/get?id=${id}`]) assert.doesNotMatch((await ctx.agent(two, 'GET', path)).text, /page\//);
  assert.strictEqual((await ctx.agent(two, 'GET', `/agent/artifacts/get?id=${id}`)).json.shared, true);
  // Off closes every link at once, and on again they are what they were.
  await ctx.ok(app.post('/artifacts/links', { enabled: false }));
  assert.strictEqual((await visit(fixed.path)).status, 404);
  await ctx.ok(app.post('/artifacts/links', { enabled: true }));
  assert.strictEqual((await visit(fixed.path)).status, 200);
  await ctx.ok(app.post('/artifacts/unshare', { id, link: fixed.id }));
  assert.deepStrictEqual([(await visit(fixed.path)).status, (await visit(newest.path)).status], [404, 200]);
  // One that has run out.
  const short = await ctx.ok(app.post('/artifacts/share', { id, days: 0.00001 }));
  await waitFor(async () => (await visit(short.path)).status === 404, { what: 'the link to expire' });
  // They survive a restart; the frames of the app do not.
  const view = await open(id);
  app = await ctx.restart();
  assert.deepStrictEqual([(await visit(newest.path)).status, (await visit(view)).status], [200, 404]);
  await ctx.ok(app.post('/artifacts/remove', { id }));
  assert.strictEqual((await visit(newest.path)).status, 404);
  // The operator's word is above the interface's.
  app = await ctx.restart({ GHOSTDEV_ARTIFACT_LINKS: 'off' });
  assert.deepStrictEqual([(await app.get('/artifacts')).links.enabled, (await app.get('/artifacts')).links.locked], [false, true]);
  refused(await app.post('/artifacts/links', { enabled: true }), 409, 'artifacts.linksLocked');
  app = await ctx.restart();
});

test('agent tokens open none of the user\'s routes, and the browser none of the agent\'s', async () => {
  const { id } = await published(two, 'b.txt');
  for (const path of ['open', 'comment', 'comment/remove', 'remove', 'links', 'share', 'unshare']) refused(await app.api('POST', `/artifacts/${path}`, { body: { id, enabled: true }, headers: { 'X-Ghostdev-Agent': two.token } }), 403, 'artifacts.agent');
  refused(await app.api('GET', '/artifacts', { headers: { 'X-Ghostdev-Agent': two.token } }), 403, 'artifacts.agent');
  for (const path of ['/artifacts/share', '/artifacts/remove']) refused(await app.api('POST', path, { body: { id }, headers: { 'X-Ghostdev': '0' } }), 403, 'request.header');
  assert.strictEqual((await app.api('GET', '/agent/artifacts')).status, 401);
});

test('with the sign-in on, a link needs no session and gives none', async () => {
  const { id } = (await app.get('/artifacts')).artifacts[0];
  const link = await ctx.ok(app.post('/artifacts/share', { id }));
  await auth.setPassword(app.server.config.stateDir, { user: 'nora', password: 'correct horse battery', scrypt: { N: 1 << 14 } });
  app = await ctx.restart({ GHOSTDEV_AUTH: 'password' });
  try {
    const shared = await visit(link.path);
    assert.deepStrictEqual([shared.status, shared.headers['set-cookie']], [200, undefined]);
    assert.match(shared.text, /private/);
    // The secret is worth nothing anywhere else, however it is sent.
    const token = link.path.split('/')[2];
    for (const path of ['/artifacts', `/artifacts/download?id=${id}`, '/sessions', '/events', '/fs/list?path=', `/sessions?token=${token}`, '/artifacts/page', `/artifacts/open/${token}/`, `/artifacts/page%2f${token}/`]) {
      const res = await visit(path, { headers: { Cookie: `gd_session=${token}`, Authorization: `Bearer ${token}`, 'X-Ghostdev-Local': token, 'X-Ghostdev': '1' } });
      assert.strictEqual(res.status, 401, `${path}: ${res.status}`);
    }
    // Dots after the open prefix do not lead out of it.
    for (const path of [`/artifacts/page/../../sessions`, `/artifacts/page/${token}/../../../sessions`, `/artifacts/page/${token}/%2e%2e/%2e%2e/sessions`]) assert.strictEqual((await visit(path)).status, 404, path);
    assert.strictEqual((await visit(link.path, { method: 'POST' })).status, 401);

    // The app's own address for its frame needs no cookie either, and ends with the session.
    const login = await app.api('POST', '/auth/login', { body: { user: 'nora', password: 'correct horse battery' } });
    const Cookie = String(login.headers['set-cookie'][0]).split(';')[0];
    assert.strictEqual((await app.api('POST', '/artifacts/open', { body: { id } })).status, 401);
    const { path } = (await app.api('POST', '/artifacts/open', { body: { id }, headers: { Cookie } })).json;
    assert.strictEqual((await visit(path)).status, 200);
    await app.api('POST', '/auth/logout', { body: {}, headers: { Cookie } });
    assert.deepStrictEqual([(await visit(path)).status, (await visit(link.path)).status], [404, 200]);
  } finally { app = await ctx.restart(); }
});

test('through the gateway a page needs neither the window\'s cookie nor its origin, but the right host', async () => {
  const id = (await app.get('/artifacts')).artifacts[0].id;
  const link = (await listed(id)).links[0];
  app = await ctx.restart({ GHOSTDEV_WEB_ROOT: P.join(__dirname, '..', '..', 'web'), GHOSTDEV_ENTER_KEY: 'k'.repeat(43) });
  try {
    const host = `127.0.0.1:${app.port}`;
    const res = await visit(`/api/${link.path}`, { headers: { Host: host, Origin: 'null', 'Sec-Fetch-Site': 'cross-site' } });
    assert.deepStrictEqual([res.status, res.headers['content-security-policy'].startsWith('sandbox allow-popups')], [200, true]);
    assert.strictEqual((await visit(`/api/${link.path}`, { headers: { Host: 'evil.example' } })).status, 421);
    for (const path of ['/api/artifacts', '/api/sessions', '/']) assert.strictEqual((await visit(path, { headers: { Host: host } })).status, 401, path);
    assert.strictEqual((await visit('/api/artifacts', { headers: { Host: host, Origin: 'null' } })).status, 403);
  } finally { app = await ctx.restart(); }
});

test('what is left over goes at the start; a deleted workspace takes its artifacts along', async () => {
  const { id } = await published(two, 'b.txt');
  fs.mkdirSync(P.join(stored(), 'new-orphan'));
  fs.mkdirSync(P.join(stored(), id, '77'));
  app = await ctx.restart();
  await waitFor(() => !fs.existsSync(P.join(stored(), 'new-orphan')) && !fs.existsSync(P.join(stored(), id, '77')), { what: 'the leftovers to go' });
  assert.ok(fs.existsSync(P.join(stored(), id, '1', '0')));
  const link = (await listed(id)).links[0];
  assert.strictEqual((await visit(link.path)).status, 200);
  await ctx.ok(app.post('/workspaces/delete', { id: two.id, force: true, deleteBranch: true }));
  await waitFor(() => !fs.existsSync(P.join(stored(), id)), { what: 'the files to go' });
  assert.deepStrictEqual([await listed(id), (await visit(link.path)).status], [undefined, 404]);
});

test('the proxies in front let exactly these pages through', () => {
  for (const file of ['install/nginx-ghostdev.conf.tmpl', 'docker/nginx.conf.tmpl']) {
    const conf = fs.readFileSync(P.join(__dirname, '..', '..', file), 'utf8');
    const block = /location \^~ \/api\/artifacts\/page\/ \{([^}]*\}?[^}]*)\}/.exec(conf)[1];
    assert.match(block, /auth_basic off;[^]*access_log off;[^]*proxy_pass http:\/\/127\.0\.0\.1:\$\{\w+\}\/artifacts\/page\/;/, file);
    // Two policies would both apply, and the one of the API runs no script.
    assert.ok(conf.indexOf("~^/api/artifacts/page/ \"frame-ancestors 'self'\"") < conf.indexOf('~^/api(/|$)'), file);
    // The update folder leads to its own prefix of the server, which is a 404 unless it is set up.
    assert.match(/location \^~ \/updates\/ \{([^}]*\}?[^}]*)\}/.exec(conf)[1], /auth_basic off;[^]*proxy_pass http:\/\/127\.0\.0\.1:\$\{\w+\}\/updates\/;/, file);
    assert.strictEqual(conf.split('auth_basic off;').length - 1, 4, `${file}: healthz, peers, pages and updates`);
  }
});
