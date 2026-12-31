'use strict';
// The folder of an update server (scripts/publish-update.mjs), and an application that takes its
// update from that folder, served by another ghostdev.
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { makeKey } = require('./helpers/update-site');

const SCRIPT = P.join(__dirname, '..', '..', 'scripts', 'publish-update.mjs');
const FACTS = JSON.parse(fs.readFileSync(P.join(__dirname, '..', 'data', 'publisher.json'), 'utf8'));
const NAMES = (v) => [`ghostdev_${v}_x64-setup.exe`, `ghostdev_${v}_amd64.AppImage`, `ghostdev_${v}_amd64.deb`, `ghostdev-${v}-1.x86_64.rpm`];

function shop(t) {
  const h = createHarness('gdpub-');
  t.after(() => h.cleanup());
  const key = makeKey(), out = P.join(h.tmp, 'out'), keys = P.join(h.tmp, 'publisher.json');
  fs.writeFileSync(keys, JSON.stringify({ ...FACTS, updates: { url: null, keys: [key.pub] } }));
  const env = { ...process.env, GITHUB_REF_NAME: '' };
  return {
    h, key, out, keys,
    build(version, signer = key) {
      const dir = P.join(h.tmp, `build-${version}-${crypto.randomBytes(3).toString('hex')}`);
      fs.mkdirSync(dir);
      for (const name of NAMES(version)) {
        const content = crypto.randomBytes(5000);
        fs.writeFileSync(P.join(dir, name), content);
        if (signer) fs.writeFileSync(P.join(dir, `${name}.sig`), signer.sign(content, version, name));
      }
      return dir;
    },
    run: (...args) => { const r = spawnSync(process.execPath, [SCRIPT, '--out', out, '--keys', keys, ...args], { encoding: 'utf8', env }); return { code: r.status, out: r.stdout, err: r.stderr.trim() }; },
    latest: (channel) => JSON.parse(fs.readFileSync(P.join(out, channel, 'latest.json'), 'utf8'))
  };
}

test('a preview, a stable version, and what must not be published', async (t) => {
  const s = shop(t);
  const first = s.build('0.2.0-preview.1');
  assert.strictEqual(s.run('--from', first, '--version', '0.2.0-preview.1').code, 0);
  assert.ok(!fs.existsSync(P.join(s.out, 'stable')));
  const made = s.latest('preview');
  assert.deepStrictEqual([made.version, Object.keys(made.platforms).length, made.ghostdev.rollout, made.platforms['linux-x86_64-deb'].url], ['0.2.0-preview.1', 4, 100, '../releases/0.2.0-preview.1/ghostdev_0.2.0-preview.1_amd64.deb']);
  assert.deepStrictEqual(Object.keys(made.ghostdev.notes), ['en', 'es', 'pt', 'fr'], 'desktop/release-notes.json has the four languages');
  assert.strictEqual(fs.readFileSync(P.join(s.out, 'releases/0.2.0-preview.1/SHA256SUMS'), 'utf8').trim().split('\n').length, 4);

  assert.strictEqual(s.run('--from', first, '--version', '0.2.0-preview.1').code, 0, 'the same again changes nothing');
  assert.match(s.run('--from', s.build('0.2.0-preview.1'), '--version', '0.2.0-preview.1').err, /published already and differs/);
  assert.match(s.run('--from', s.build('0.1.0'), '--version', '0.1.0', '--channel', 'preview').err, /newer/);
  assert.match(s.run('--from', s.build('0.3.0', makeKey()), '--version', '0.3.0').err, /every installation would refuse it/);
  assert.match(s.run('--from', first, '--version', '0.3.0').err, /not a package of/);
  assert.match(s.run('--from', s.build('0.3.0-preview.1'), '--version', '0.3.0-preview.1', '--channel', 'stable').err, /does not belong/);

  assert.strictEqual(s.run('--from', s.build('0.2.0'), '--version', '0.2.0', '--rollout', '10', '--minimum', '0.1.0', '--base-url', 'https://updates.example.com/').code, 0);
  assert.deepStrictEqual([s.latest('stable').version, s.latest('preview').version, s.latest('stable').ghostdev.minimumVersion], ['0.2.0', '0.2.0', '0.1.0']);
  assert.match(s.latest('stable').platforms['windows-x86_64-nsis'].url, /^https:\/\/updates\.example\.com\/releases\/0\.2\.0\/ghostdev_0\.2\.0_x64-setup\.exe$/);
  assert.strictEqual(s.run('--channel', 'stable', '--rollout', '0').code, 0);
  assert.deepStrictEqual([s.latest('stable').ghostdev.rollout, s.latest('preview').ghostdev.rollout], [0, 10]);

  const bare = s.build('0.4.0-preview.1', null);
  assert.match(s.run('--from', bare, '--version', '0.4.0-preview.1', '--require-signed').err, /not signed/);
  assert.match(s.run('--from', bare, '--version', '0.4.0-preview.1').out, /NOT SIGNED/);
  assert.strictEqual(s.latest('preview').platforms['linux-x86_64-deb'].signature, '');
});

test('from the script to an application, through a ghostdev that serves the folder', async (t) => {
  const s = shop(t);
  assert.strictEqual(s.run('--from', s.build('0.2.0-preview.2'), '--version', '0.2.0-preview.2').code, 0);
  const server = await s.h.boot({ GHOSTDEV_UPDATES_DIR: s.out });
  const app = await s.h.boot({
    GHOSTDEV_STATE_DIR: P.join(s.h.tmp, 'state-app'), GHOSTDEV_DESKTOP_VERSION: '0.2.0-preview.1', GHOSTDEV_DESKTOP_PACKAGE: 'windows-x64',
    GHOSTDEV_UPDATE_URL: `http://127.0.0.1:${server.port}/updates`, GHOSTDEV_PUBLISHER_FILE: s.keys
  });
  await app.post('/desktop/update/check', {});
  await waitFor(async () => { const { update } = await app.get('/desktop/update'); return update && update.ready; }, { what: 'the update' });
  assert.ok(fs.existsSync(P.join(s.h.tmp, 'state-app/updates/ghostdev-0.2.0-preview.2.exe')));
  await app.close(); await server.close();
});
