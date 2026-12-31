'use strict';
// The version a build of the desktop application gets from its tag (scripts/desktop-version.mjs).
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { compareVersions } = require('../modules/desktop/manifest');

const lib = import('../../scripts/desktop-version.mjs');

test('the tag gives the version, and without one it is older than anything published', async () => {
  const { versionOf, buildVersion, ownVersion, linuxVersion } = await lib;
  assert.strictEqual(versionOf('desktop-v0.1.0-preview.28'), '0.1.0-preview.28');
  assert.strictEqual(buildVersion(undefined, { GITHUB_REF_NAME: 'desktop-v1.2.3' }), '1.2.3');
  assert.strictEqual(buildVersion('0.0.9', { GITHUB_REF_NAME: 'desktop-v1.2.3' }), '0.0.9', 'an argument wins');
  assert.strictEqual(buildVersion(undefined, { GITHUB_REF_NAME: 'main' }), ownVersion());
  assert.ok(compareVersions(ownVersion(), '0.1.0-preview.1') < 0);
  assert.strictEqual(linuxVersion('0.1.0-preview.28'), '0.1.0~preview.28');
  for (const bad of ['', 'desktop-v', 'desktop-v1', 'desktop-preview.3', '1.0.0+a', '70000.0.0', '1.0.0-preview.01', '1.0.0 && x']) assert.throws(() => versionOf(bad), undefined, bad);
});

test('a deb gets the version dpkg orders before its release', { skip: spawnSync('dpkg-deb', ['--version']).status !== 0 && 'no dpkg-deb' }, async (t) => {
  const { retagDeb } = await lib;
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gddeb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tree = P.join(dir, 'tree'), file = P.join(dir, 'ghostdev_0.1.0-preview.28_amd64.deb');
  fs.mkdirSync(P.join(tree, 'DEBIAN'), { recursive: true }); fs.mkdirSync(P.join(tree, 'usr/bin'), { recursive: true });
  fs.chmodSync(P.join(tree, 'DEBIAN'), 0o755);
  fs.writeFileSync(P.join(tree, 'DEBIAN/control'), 'Package: ghostdev\nVersion: 0.1.0-preview.28\nArchitecture: amd64\nMaintainer: x\nDescription: x\n');
  fs.writeFileSync(P.join(tree, 'usr/bin/ghostdev-host'), 'x', { mode: 0o755 });
  execFileSync('dpkg-deb', ['--root-owner-group', '-Zgzip', '--build', tree, file], { stdio: 'pipe' });
  assert.strictEqual(retagDeb(file), '0.1.0~preview.28');
  assert.strictEqual(execFileSync('dpkg-deb', ['--field', file, 'Version'], { encoding: 'utf8' }).trim(), '0.1.0~preview.28');
  assert.match(execFileSync('dpkg-deb', ['--contents', file], { encoding: 'utf8' }), /^-rwxr-xr-x root\/root .*usr\/bin\/ghostdev-host$/m);
  assert.strictEqual(spawnSync('dpkg', ['--compare-versions', '0.1.0~preview.28', 'lt', '0.1.0']).status, 0);
});
