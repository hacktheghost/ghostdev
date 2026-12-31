'use strict';
// Updates of the desktop application (modules/desktop.js) against an update server on loopback.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { compareVersions, parseVersion, readManifest, sourceUrl, manifestUrl, fetchText, channelOf } = require('../modules/desktop/manifest');
const { readKey, readSignature, verifyFile } = require('../modules/desktop/minisign');
const { download } = require('../modules/desktop/download');
const { metered } = require('../modules/desktop/metered');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { makeKey, manifest, updateSite } = require('./helpers/update-site');

const KEY = makeKey();
const code = (res, status, wanted) => assert.deepStrictEqual([res.status, res.json && res.json.code], [status, wanted], res.text);
const scratch = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdupd-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

async function site(t, options) {
  const s = await updateSite(options);
  t.after(s.close);
  return s;
}
// A publisher.json whose keys are `keys`.
function publisherFile(t, keys) {
  const file = path.join(scratch(t), 'publisher.json');
  const facts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'publisher.json'), 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...facts, updates: { url: null, keys } }));
  return file;
}
// The application as version 0.1.0-preview.1 of an AppImage, on `s` or with updates off.
async function boot(t, s, { keys = [KEY.pub], h = null, ...more } = {}) {
  const harness = h || createHarness('gdupd-');
  const app = await harness.boot({
    GHOSTDEV_DESKTOP_VERSION: '0.1.0-preview.1', GHOSTDEV_DESKTOP_PACKAGE: 'linux-x64-appimage',
    GHOSTDEV_UPDATE_URL: s ? s.url : 'off', GHOSTDEV_PUBLISHER_FILE: publisherFile(t, keys), ...more
  });
  let closed = false;
  app.stop = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(async () => { await app.stop(); if (!h) await harness.cleanup(); });
  return app;
}
const check = async (app) => (await app.post('/desktop/update/check', {})).json;
const settled = async (app, status) => {
  let state;
  await waitFor(async () => { state = await app.get('/desktop/update'); return state.update && state.update.status === status; }, { what: `an update that is ${status}` });
  return state;
};

test('versions compare as semantic versioning orders them', () => {
  const order = ['0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-dev', '0.1.0-preview.2', '0.1.0-preview.10', '0.1.0', '0.1.1', '0.2.0-rc.1', '0.10.0', '1.0.0'];
  for (let i = 0; i < order.length; i++) for (let j = 0; j < order.length; j++) assert.strictEqual(Math.sign(compareVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} ${order[j]}`);
  assert.strictEqual(compareVersions('1.0.0+a', '1.0.0+b'), 0);
  for (const bad of ['', 'v1.0.0', '1.0', '1.0.0-', '1.0.0 ', null, 3, '1.0.0/../x']) assert.strictEqual(parseVersion(bad), null, String(bad));
  assert.deepStrictEqual([channelOf('1.0.0'), channelOf('1.0.0-preview.1')], ['stable', 'preview']);
});

test('updates come over https, over http only from here, or from the LAN when that is said', () => {
  for (const good of ['https://updates.example.com/', 'http://127.0.0.1:1/', 'http://localhost/x']) assert.ok(sourceUrl(good), good);
  for (const bad of ['http://example.com/', 'http://192.168.1.5/', 'file:///etc/passwd', 'off', '', null, 'https://u:p@example.com/', 'https://example.com/?a=1']) assert.strictEqual(sourceUrl(bad), null, String(bad));
  for (const good of ['http://192.168.1.5/', 'http://172.16.10.80:8000/', 'http://nas/', 'http://updates.lan/', 'http://[fd00::1]/']) assert.ok(sourceUrl(good, { lan: true }), good);
  for (const bad of ['http://example.com/', 'http://172.32.0.1/', 'http://8.8.8.8/']) assert.strictEqual(sourceUrl(bad, { lan: true }), null, bad);
  assert.strictEqual(manifestUrl(new URL('https://a.example/updates'), 'preview').href, 'https://a.example/updates/preview/latest.json');
  assert.strictEqual(manifestUrl(new URL('https://a.example/m.json'), 'preview').href, 'https://a.example/m.json');
});

test('a manifest keeps what is understood, and packages of its own server only', () => {
  const from = new URL('https://a.example/preview/latest.json');
  const good = readManifest(JSON.stringify(manifest(KEY, '0.2.0', Buffer.from('x'))), from);
  assert.deepStrictEqual([good.version, good.notes, good.rollout, good.hostProtocol], ['0.2.0', { en: 'New things', es: 'Novedades' }, 100, 1]);
  assert.strictEqual(good.packages['windows-x86_64-nsis'].url, 'https://a.example/releases/0.2.0/ghostdev.exe');
  const odd = readManifest(JSON.stringify({ version: '1.0.0', notes: 'a\u0007b', platforms: {
    'linux-x86_64-deb': { url: 'https://b.example/x.deb' }, 'linux-x86_64-rpm': { url: 'http://a.example/x.rpm' }, 'windows-x86_64-nsis': { url: 'https://u:p@a.example/x' }, 'linux-x86_64-appimage': { url: '/x', signature: 4 }, other: { url: '/y' }
  }, ghostdev: { page: 'javascript:alert(1)', rollout: 900, minimumVersion: 'new' } }), from);
  assert.deepStrictEqual(odd, { version: '1.0.0', notes: { en: 'ab' }, page: null, date: null, rollout: 100, minimumVersion: null, hostProtocol: null,
    packages: { 'linux-x86_64-appimage': { url: 'https://a.example/x', signature: '', size: null, sha256: null } } });
  for (const bad of ['', '<html>', '[]', '{}', '{"version":"latest"}']) assert.throws(() => readManifest(bad, from), { code: 'desktopUpdate.manifest' }, bad);
});

test('another server behind a redirect, and an endless manifest, are refused', async (t) => {
  const s = await site(t);
  const url = new URL(`${s.url}/preview/latest.json`);
  s.answer = (req, res) => { res.writeHead(302, { Location: 'https://example.com/m.json' }).end(); return true; };
  await assert.rejects(fetchText(url), { code: 'desktopUpdate.origin' });
  s.answer = (req, res) => { res.writeHead(302, { Location: url.href }).end(); return true; };
  await assert.rejects(fetchText(url), { code: 'desktopUpdate.origin' }, 'a circle');
  s.answer = (req, res) => { res.end('x'.repeat(300 * 1024)); return true; };
  await assert.rejects(fetchText(url), { code: 'desktopUpdate.manifest' });
});

test('only a package signed by a known key, as that version, is right', async (t) => {
  const file = path.join(scratch(t), 'package');
  const content = Buffer.from('a package');
  fs.writeFileSync(file, content);
  const spare = makeKey(), keys = [KEY.pub, spare.pub];
  assert.ok(readKey(KEY.pub) && readSignature(KEY.sign(content, '1.0.0')).version === '1.0.0');
  assert.deepStrictEqual([readKey('nonsense'), readKey(null), readSignature(KEY.pub)], [null, null, null]);
  assert.strictEqual(await verifyFile(file, KEY.sign(content, '1.0.0'), keys, '1.0.0'), 0);
  assert.strictEqual(await verifyFile(file, spare.sign(content, '1.0.0'), keys, '1.0.0'), 1, 'the spare key too');
  for (const [why, signature] of [['another key', makeKey().sign(content, '1.0.0')], ['another file', KEY.sign('else', '1.0.0')], ['an older version', KEY.sign(content, '0.9.0')], ['no version', KEY.sign(content)], ['none', '']]) {
    assert.strictEqual(await verifyFile(file, signature, keys, '1.0.0'), -1, why);
  }
  // The version sits in the comment, which is signed as well.
  const bent = Buffer.from(Buffer.from(KEY.sign(content, '0.9.0'), 'base64').toString().replace('version:0.9.0', 'version:1.0.0')).toString('base64');
  assert.strictEqual(await verifyFile(file, bent, keys, '1.0.0'), -1, 'a changed comment');
});

test('a download is bounded, continued, and thrown away when it is not what was announced', async (t) => {
  const s = await site(t);
  const file = path.join(scratch(t), 'package');
  const pack = { url: `${s.url}/releases/1/x`, signature: KEY.sign(s.content, '1.0.0'), size: s.content.length, sha256: crypto.createHash('sha256').update(s.content).digest('hex') };
  const how = { version: '1.0.0', keys: [KEY.pub] };
  await assert.rejects(download({ ...pack, size: 1000 }, file, how), { code: 'desktopUpdate.size' });
  await assert.rejects(download(pack, file, { ...how, max: 1000 }), { code: 'desktopUpdate.size' });
  await assert.rejects(download({ ...pack, sha256: '0'.repeat(64) }, file, how), { code: 'desktopUpdate.checksum' });
  await assert.rejects(download({ ...pack, signature: makeKey().sign(s.content, '1.0.0') }, file, how), { code: 'desktopUpdate.signature' });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), [], 'nothing of it stays');

  s.answer = (req, res) => { res.writeHead(200, { 'Content-Length': s.content.length }); res.write(s.content.subarray(0, 50000)); setTimeout(() => res.destroy(), 50); return true; };
  await assert.rejects(download(pack, file, how), { code: 'desktopUpdate.unreachable' });
  assert.ok(fs.statSync(`${file}.part`).size > 0, 'what arrived is kept');
  s.answer = null; s.asked.length = 0;
  await download(pack, file, how);
  assert.match(s.asked[0].headers.range, /^bytes=\d+-$/);
  assert.ok(fs.readFileSync(file).equals(s.content));
});

test('a paid connection is recognised, and not knowing is not an answer', async () => {
  const answers = (stdout, exit = 0) => async () => ({ code: exit, stdout, stderr: '' });
  const win = (text) => metered(answers(text), { platform: 'win32', env: {} }), linux = (text) => metered(answers(text), { platform: 'linux' });
  assert.deepStrictEqual([await win('Fixed False\r\n'), await win('Unrestricted False'), await win('Unrestricted True'), await win('Unknown False'), await win('')], [true, false, true, null, null]);
  assert.deepStrictEqual([await linux('u 1\n'), await linux('u 4\n'), await linux('u 0\n')], [true, false, null]);
  assert.strictEqual(await metered(async () => { throw new Error('ENOENT'); }, { platform: 'linux' }), null);
});

test('a newer version is fetched, checked and ready, and its server learns nothing', async (t) => {
  const s = await site(t);
  s.channels.preview = manifest(KEY, '0.1.0-preview.2', s.content);
  const h = createHarness('gdupd-');
  const app = await boot(t, s, { h });
  const live = app.subscribe();
  t.after(() => live.close());
  const before = await app.get('/desktop/update');
  assert.deepStrictEqual([before.desktop, before.current, before.enabled, before.channel, before.update], [true, '0.1.0-preview.1', true, 'preview', null]);
  await check(app);
  const { update } = await settled(app, 'ready');
  assert.deepStrictEqual([update.version, update.byHand, update.sessions, update.size], ['0.1.0-preview.2', null, 'keep', s.content.length]);
  await live.wait('desktop-update', (d) => d.update && d.update.status === 'ready');
  for (const { method, headers } of s.asked) {
    assert.strictEqual(method, 'GET');
    assert.deepStrictEqual(Object.keys(headers).sort(), ['accept', 'connection', 'host', 'user-agent']);
    assert.strictEqual(headers['user-agent'], 'ghostdev');
  }

  const folder = path.join(h.env.GHOSTDEV_STATE_DIR, 'updates');
  const ready = JSON.parse(fs.readFileSync(path.join(folder, 'ready.json'), 'utf8'));
  assert.deepStrictEqual([ready.version, ready.file, ready.onQuit, Object.keys(ready.manifest.platforms)], ['0.1.0-preview.2', 'ghostdev-0.1.0-preview.2.AppImage', false, ['linux-x86_64-appimage']]);
  assert.ok(fs.readFileSync(path.join(folder, ready.file)).equals(s.content));
  await app.post('/desktop/update', { onQuit: true });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(folder, 'ready.json'), 'utf8')).onQuit, true);

  // Started again: still ready, without another download. An installation that failed is told.
  await app.stop();
  fs.writeFileSync(path.join(folder, 'attempt.json'), JSON.stringify({ version: '0.1.0-preview.2', error: 'desktopUpdate.notInstalled', detail: 'exit 5' }));
  const packages = () => s.asked.filter((r) => r.url.startsWith('/releases/')).length, had = packages();
  const again = await boot(t, s, { h });
  const failed = (await settled(again, 'failed')).update;
  assert.deepStrictEqual([failed.failure, failed.ready], [{ code: 'desktopUpdate.notInstalled', detail: 'exit 5' }, true]);
  assert.strictEqual((await again.post('/desktop/update/download', {})).json.update.status, 'ready');
  assert.strictEqual(packages(), had);
  await again.stop();

  // Started as the new version: what is new is shown until it was read, and the package goes.
  const updated = await boot(t, s, { h, GHOSTDEV_DESKTOP_VERSION: '0.1.0-preview.2' });
  const after = await updated.get('/desktop/update');
  assert.deepStrictEqual([after.update, after.news], [null, { from: '0.1.0-preview.1', version: '0.1.0-preview.2', notes: { en: 'New things', es: 'Novedades' } }]);
  assert.deepStrictEqual(fs.readdirSync(folder), []);
  assert.strictEqual((await updated.post('/desktop/update', { news: false })).json.news, null);
  t.after(() => h.cleanup()); // after the servers: hooks run in the order they were given
});

test('skipping, channels and the switch', async (t) => {
  const s = await site(t);
  s.channels.preview = manifest(KEY, '0.1.0-preview.2', s.content);
  s.channels.stable = manifest(KEY, '0.1.0', s.content);
  const app = await boot(t, s);
  await check(app);
  await settled(app, 'ready');
  const skipped = (await app.post('/desktop/update', { skip: '0.1.0-preview.2' })).json.update;
  assert.deepStrictEqual([skipped.skipped, skipped.ready], [true, false]);
  assert.strictEqual((await check(app)).update.status, 'available', 'a skipped version is not fetched');
  s.channels.preview = manifest(KEY, '0.1.0-preview.3', s.content);
  assert.strictEqual((await check(app)).update.skipped, false, 'the next one shows again');

  assert.strictEqual((await app.post('/desktop/update', { channel: 'stable' })).json.channel, 'stable');
  await waitFor(async () => { const { update } = await app.get('/desktop/update'); return update && update.version === '0.1.0'; }, { what: 'the version of the other channel' });
  code(await app.post('/desktop/update', { channel: 'nightly' }), 400, 'desktopUpdate.badValue');
  code(await app.post('/desktop/update', { enabled: 'yes' }), 400, 'desktopUpdate.badValue');
  code(await app.post('/desktop/update', { skip: 'x' }), 400, 'desktopUpdate.badValue');

  const off = (await app.post('/desktop/update', { enabled: false })).json;
  assert.deepStrictEqual([off.enabled, off.update], [false, null]);
  code(await app.post('/desktop/update/check', {}), 409, 'desktopUpdate.off');
  const asked = s.asked.length;
  await app.post('/desktop/update', { enabled: true });
  await waitFor(() => s.asked.length > asked, { what: 'a check when it is turned on again' });
});

test('what cannot be installed from here is announced, never fetched', async (t) => {
  const s = await site(t);
  const by = async (made, env) => {
    s.channels.preview = made;
    const app = await boot(t, s, env);
    const { update } = await check(app);
    code(await app.post('/desktop/update/download', {}), 409, 'desktopUpdate.nothing');
    await app.stop();
    return update.byHand;
  };
  const next = '0.1.0-preview.2', good = manifest(KEY, next, s.content);
  assert.strictEqual(await by(good, { keys: [] }), 'noKey');
  assert.strictEqual(await by(manifest(null, next, s.content)), 'unsigned');
  assert.strictEqual(await by(good, { GHOSTDEV_DESKTOP_PACKAGE: 'linux-x64-deb' }), 'package');
  assert.strictEqual(await by(manifest(KEY, next, s.content, { platforms: {} })), 'noPackage');
  assert.strictEqual(await by(manifest(KEY, next, s.content, { ghostdev: { minimumVersion: next } })), 'tooOld');
  assert.ok(!s.asked.some((r) => r.url.startsWith('/releases/')));
});

test('an older or equal version says nothing; a slow release waits its turn unless asked for', async (t) => {
  const s = await site(t);
  s.channels.preview = manifest(KEY, '0.1.0-preview.1', s.content);
  const app = await boot(t, s);
  assert.strictEqual((await check(app)).update, null);
  s.channels.preview = manifest(KEY, '0.0.9', s.content);
  assert.strictEqual((await check(app)).update, null);
  s.channels.preview = manifest(KEY, '0.1.0-preview.2', s.content, { ghostdev: { rollout: 0 } });
  assert.strictEqual((await check(app)).update.version, '0.1.0-preview.2', 'asked for by hand');
  s.answer = (req, res) => { res.writeHead(404).end(); return true; };
  assert.deepStrictEqual((await check(app)).error, { code: 'desktopUpdate.unreachable', params: { detail: 'http 404' } });
});

test('a wrong signature is refused, and its server is no longer offered', async (t) => {
  const s = await site(t);
  s.channels.preview = manifest(makeKey(), '0.1.0-preview.2', s.content);
  const app = await boot(t, s);
  await check(app);
  const { update } = await settled(app, 'failed');
  assert.deepStrictEqual([update.failure.code, update.download, update.ready], ['desktopUpdate.signature', null, false]);
});

test('off or without a server there is nothing to turn on, and a server install has no updates', async (t) => {
  const off = await boot(t, null);
  const state = await off.get('/desktop/update');
  assert.deepStrictEqual([state.desktop, state.enabled, state.fixed], [true, false, 'off']);
  code(await off.post('/desktop/update', { enabled: true }), 409, 'desktopUpdate.fixed');
  const none = await boot(t, null, { GHOSTDEV_UPDATE_URL: '' });
  assert.strictEqual((await none.get('/desktop/update')).fixed, 'notConfigured');
  code(await none.post('/desktop/update/check', {}), 409, 'desktopUpdate.notConfigured');
  const plain = await boot(t, null, { GHOSTDEV_UPDATE_URL: 'http://example.com/' });
  assert.strictEqual((await plain.get('/desktop/update')).fixed, 'badAddress');
  const server = await boot(t, null, { GHOSTDEV_DESKTOP_VERSION: '' });
  assert.deepStrictEqual(await server.get('/desktop/update'), { desktop: false });
  code(await server.post('/desktop/update/check', {}), 409, 'desktopUpdate.notDesktop');
});
