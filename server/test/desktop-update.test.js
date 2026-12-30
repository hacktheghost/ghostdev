'use strict';
// The desktop application's update notice (modules/desktop.js) against a manifest served here.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { compareVersions, parseVersion, readManifest, sourceUrl, fetchText } = require('../modules/desktop/manifest');
const { createHarness, waitFor } = require('./helpers/server-harness');

// A web server for the manifest: `answer(req, res)` can be replaced; what it was asked is kept.
async function publisher(t, manifest) {
  const site = { asked: [], manifest, answer: null };
  const server = http.createServer((req, res) => {
    site.asked.push({ method: req.method, url: req.url, headers: req.headers });
    if (site.answer) return site.answer(req, res);
    res.end(JSON.stringify(site.manifest));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  site.url = `http://127.0.0.1:${server.address().port}/desktop-manifest.json`;
  return site;
}

const MANIFEST = {
  version: '0.2.0', notes: { en: 'New things', es: 'Novedades' }, page: 'https://example.com/releases/0.2.0',
  downloads: { 'linux-x64-deb': 'https://example.com/ghostdev_0.2.0_amd64.deb', 'windows-x64': 'https://example.com/setup.exe' }
};

async function boot(t, env) {
  const h = createHarness('gdupd-');
  const app = await h.boot(env);
  t.after(async () => { await app.close(); await h.cleanup(); });
  return app;
}
const desktop = (site, more = {}) => ({ GHOSTDEV_DESKTOP_VERSION: '0.1.0', GHOSTDEV_DESKTOP_PACKAGE: 'linux-x64-deb', GHOSTDEV_UPDATE_URL: site ? site.url : 'off', ...more });
const code = (res, status, wanted) => assert.deepStrictEqual([res.status, res.json && res.json.code], [status, wanted], res.text);

test('versions compare as semantic versioning orders them', () => {
  const order = ['0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-preview.2', '0.1.0-preview.10', '0.1.0', '0.1.1', '0.2.0-rc.1', '0.10.0', '1.0.0'];
  for (let i = 0; i < order.length; i++) for (let j = 0; j < order.length; j++) assert.strictEqual(Math.sign(compareVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} ${order[j]}`);
  assert.strictEqual(compareVersions('1.0.0+a', '1.0.0+b'), 0);
  for (const bad of ['', 'v1.0.0', '1.0', '1.0.0-', '1.0.0 ', null, 3, '1.0.0/../x']) assert.strictEqual(parseVersion(bad), null, String(bad));
});

test('a manifest keeps what is understood, and only https links', () => {
  assert.deepStrictEqual(readManifest(JSON.stringify(MANIFEST)), MANIFEST);
  const odd = readManifest(JSON.stringify({ version: '1.0.0', notes: 'a\u0007b', page: 'javascript:alert(1)', downloads: { 'linux-x64-deb': 'http://example.com/x', 'windows-x64': 'https://u:p@example.com/x', other: 'https://example.com' } }));
  assert.deepStrictEqual(odd, { version: '1.0.0', notes: { en: 'ab' }, page: null, downloads: {} });
  for (const bad of ['', '<html>', '[]', '{}', '{"version":"latest"}']) assert.throws(() => readManifest(bad), { code: 'desktopUpdate.manifest' }, bad);
  assert.ok(sourceUrl('https://example.com/m.json') && sourceUrl('http://127.0.0.1:1/m.json'));
  for (const bad of ['http://example.com/m.json', 'file:///etc/passwd', 'off', 'https://u:p@example.com/']) assert.strictEqual(sourceUrl(bad), null, bad);
});

test('a redirect to plain http and an endless manifest are refused', async (t) => {
  const site = await publisher(t, MANIFEST);
  site.answer = (req, res) => { res.writeHead(302, { Location: 'http://example.com/m.json' }); res.end(); };
  await assert.rejects(fetchText(new URL(site.url)), { code: 'desktopUpdate.unreachable' });
  site.answer = (req, res) => { res.writeHead(302, { Location: site.url }); res.end(); };
  await assert.rejects(fetchText(new URL(site.url)), { code: 'desktopUpdate.unreachable' });
  site.answer = (req, res) => { res.end('x'.repeat(100 * 1024)); };
  await assert.rejects(fetchText(new URL(site.url)), { code: 'desktopUpdate.manifest' });
});

test('a newer version is announced, hidden, and gone with the switch', async (t) => {
  const site = await publisher(t, MANIFEST);
  const app = await boot(t, desktop(site));
  const live = app.subscribe();
  t.after(() => live.close());
  const before = await app.get('/desktop/update');
  assert.deepStrictEqual([before.desktop, before.current, before.enabled, before.update], [true, '0.1.0', true, null]);

  const found = (await app.post('/desktop/update/check', {})).json;
  assert.deepStrictEqual(found.update, { version: '0.2.0', notes: MANIFEST.notes, page: MANIFEST.page, download: MANIFEST.downloads['linux-x64-deb'], hidden: false });
  assert.ok(found.checkedAt > 0 && found.error === null);
  await live.wait('desktop-update', (d) => d.update && d.update.version === '0.2.0');
  // What the publisher learns: nothing but the request itself.
  const [{ method, headers }] = site.asked;
  assert.strictEqual(method, 'GET');
  assert.deepStrictEqual(Object.keys(headers).sort(), ['accept', 'connection', 'host', 'user-agent']);
  assert.strictEqual(headers['user-agent'], 'ghostdev');

  assert.strictEqual((await app.post('/desktop/update', { hide: '0.2.0' })).json.update.hidden, true);
  site.manifest = { ...MANIFEST, version: '0.3.0', downloads: {} };
  const next = (await app.post('/desktop/update/check', {})).json.update;
  assert.deepStrictEqual([next.version, next.hidden, next.download], ['0.3.0', false, null], 'another version shows again');

  const off = (await app.post('/desktop/update', { enabled: false })).json;
  assert.deepStrictEqual([off.enabled, off.update], [false, null]);
  code(await app.post('/desktop/update/check', {}), 409, 'desktopUpdate.off');
  code(await app.post('/desktop/update', { enabled: 'yes' }), 400, 'desktopUpdate.badValue');
  code(await app.post('/desktop/update', { hide: 'x' }), 400, 'desktopUpdate.badValue');

  const asked = site.asked.length;
  await app.post('/desktop/update', { enabled: true });
  await waitFor(() => site.asked.length > asked, { what: 'a check when it is turned on again' });
});

test('the same or an older version, or no answer at all, says nothing', async (t) => {
  const site = await publisher(t, { version: '0.1.0' });
  const app = await boot(t, desktop(site));
  assert.strictEqual((await app.post('/desktop/update/check', {})).json.update, null);
  site.answer = (req, res) => { res.writeHead(404); res.end(); };
  const failed = (await app.post('/desktop/update/check', {})).json;
  assert.deepStrictEqual([failed.update, failed.error], [null, { code: 'desktopUpdate.unreachable', params: { detail: 'http 404' } }]);
});

test('off in the environment stays off, and a server install has no updates', async (t) => {
  const off = await boot(t, desktop(null));
  const state = await off.get('/desktop/update');
  assert.deepStrictEqual([state.desktop, state.enabled, state.fixed], [true, false, true]);
  code(await off.post('/desktop/update', { enabled: true }), 409, 'desktopUpdate.fixed');
  const server = await boot(t, { GHOSTDEV_DESKTOP_VERSION: '' });
  assert.deepStrictEqual(await server.get('/desktop/update'), { desktop: false });
  code(await server.post('/desktop/update/check', {}), 409, 'desktopUpdate.notDesktop');
});
