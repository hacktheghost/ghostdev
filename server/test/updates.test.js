'use strict';
// The folder of updates this server hands out (modules/updates.js), and that the desktop
// application can take one from it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness } = require('./helpers/server-harness');

async function serve(t, env = {}) {
  const h = createHarness('gdups-');
  const dir = P.join(h.tmp, 'updates');
  const put = (name, text) => { fs.mkdirSync(P.dirname(P.join(dir, name)), { recursive: true }); fs.writeFileSync(P.join(dir, name), text); };
  put('preview/latest.json', '{"version":"0.1.0-preview.2"}');
  put('releases/0.1.0-preview.2/ghostdev.deb', '0123456789');
  put('releases/0.1.0-preview.2/.hidden', 'x');
  put('private.txt', 'x'); put('nightly/latest.json', '{}');
  fs.writeFileSync(P.join(h.tmp, 'secret'), 'x');
  if (process.platform !== 'win32') fs.symlinkSync(P.join(h.tmp, 'secret'), P.join(dir, 'releases/0.1.0-preview.2/link'));
  const app = await h.boot({ GHOSTDEV_UPDATES_DIR: dir, ...env });
  t.after(async () => { await app.close(); await h.cleanup(); });
  return app;
}

test('manifests and packages are served to anybody, whole or in part', async (t) => {
  const app = await serve(t, { GHOSTDEV_AUTH: 'password' });
  const get = (path, headers) => app.api('GET', path, { headers });
  const latest = await get('/updates/preview/latest.json', { 'sec-fetch-site': 'cross-site' });
  assert.deepStrictEqual([latest.status, latest.json.version, latest.headers['cache-control']], [200, '0.1.0-preview.2', 'no-cache']);
  assert.strictEqual((await get('/updates/preview/latest.json', { 'If-None-Match': latest.headers.etag })).status, 304);
  const file = '/updates/releases/0.1.0-preview.2/ghostdev.deb';
  const whole = await get(file);
  assert.deepStrictEqual([whole.text, whole.headers['content-length'], whole.headers['x-content-type-options']], ['0123456789', '10', 'nosniff']);
  assert.match(whole.headers['cache-control'], /immutable/);
  const part = await get(file, { Range: 'bytes=4-' });
  assert.deepStrictEqual([part.status, part.text, part.headers['content-range']], [206, '456789', 'bytes 4-9/10']);
  assert.strictEqual((await get(file, { Range: 'bytes=20-' })).status, 416);
  const head = await app.api('HEAD', file, {});
  assert.deepStrictEqual([head.status, head.text, head.headers['content-length']], [200, '', '10']);
});

test('nothing else of the folder, and nothing outside it', async (t) => {
  const app = await serve(t);
  for (const path of ['', 'preview/', 'preview', 'stable/latest.json', 'nightly/latest.json', 'private.txt', 'releases/', 'releases/0.1.0-preview.2/', 'releases/0.1.0-preview.2/.hidden', 'releases/0.1.0-preview.2/link',
    '../secret', '..%2fsecret', 'releases/../private.txt', 'releases/0.1.0-preview.2/..%2f..%2fprivate.txt', 'releases/x/ghostdev.deb', 'releases/0.1.0-preview.2/a%00']) {
    const res = await app.api('GET', `/updates/${path}`);
    assert.deepStrictEqual([res.status, res.text], [404, 'not found\n'], path);
  }
  assert.strictEqual((await app.api('POST', '/updates/preview/latest.json', { body: {} })).status, 404, 'reading only');
});

test('without the variable there is no such address', async (t) => {
  const app = await serve(t, { GHOSTDEV_UPDATES_DIR: '' });
  assert.strictEqual((await app.api('GET', '/updates/preview/latest.json')).status, 404);
});
