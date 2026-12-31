'use strict';
// What a new user needs before the first session (modules/setup.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness } = require('./helpers/server-harness');
const { createShellRegistry } = require('../lib/shells');
const { register, folderName, gitFolders } = require('../modules/setup');

async function boot(t, env, prepare = () => {}) {
  const h = createHarness('gdsetup-');
  prepare(h);
  const app = await h.boot(env);
  t.after(async () => { await app.close(); await h.cleanup(); });
  return { app, h };
}
const code = (res, status, wanted) => assert.deepStrictEqual([res.status, res.json && res.json.code], [status, wanted], res.text);

test('names every system takes for a folder', () => {
  for (const good of ['my-project', 'Año 2', 'a.b', ' padded ']) assert.strictEqual(folderName(good), good.trim(), good);
  for (const bad of ['', ' ', '.', '..', '.git', 'a/b', 'a\\b', 'C:', 'a?', 'end.', 'NUL', 'com1.txt', 'x'.repeat(61), 'a\nb', null, undefined]) assert.strictEqual(folderName(bad), null, String(bad));
});

test('it shows in the desktop application until it is done or there is a project', async (t) => {
  const { app, h } = await boot(t, { GHOSTDEV_DESKTOP_VERSION: '0.1.0' });
  const first = await app.get('/setup');
  assert.deepStrictEqual([first.desktop, first.done, first.show, first.git.ok], [true, false, true, true]);
  assert.match(first.git.version, /^\d+\.\d+/);
  assert.strictEqual(first.folder, P.join(h.root, 'Projects'));

  const { path } = (await app.post('/setup/folder', { name: 'first one' })).json;
  assert.strictEqual(path, P.join(first.folder, 'first one'));
  assert.ok(fs.statSync(path).isDirectory());
  code(await app.post('/setup/folder', { name: 'first one' }), 409, 'setup.folderExists');
  code(await app.post('/setup/folder', { name: '../out' }), 400, 'setup.badName');
  assert.strictEqual((await app.get('/setup')).show, true, 'a folder is not a project yet');

  // The way the page goes: a repository, a project, a workspace in the folder itself.
  const project = (await app.post('/projects/init', { path })).json;
  assert.strictEqual(project.path, path);
  assert.strictEqual((await app.get('/setup')).show, false);
  await app.post('/projects/remove', { id: project.id });
  assert.strictEqual((await app.post('/setup', { done: true })).json.done, true);
  assert.strictEqual((await app.get('/setup')).show, false);
  code(await app.post('/setup', { done: 'yes' }), 400, 'setup.badValue');
});

test('a server installation never shows it by itself, and a link out of the files root is refused', { skip: process.platform === 'win32' }, async (t) => {
  let outside;
  const { app } = await boot(t, { GHOSTDEV_DESKTOP_VERSION: '' }, (h) => {
    outside = h.outside;
    fs.symlinkSync(outside, P.join(h.root, 'Projects'));
  });
  const state = await app.get('/setup');
  assert.deepStrictEqual([state.desktop, state.show, state.unsigned], [false, false, false]);
  code(await app.post('/setup/folder', { name: 'x' }), 403, 'folder.outside');
  assert.deepStrictEqual(fs.readdirSync(outside), []);
});

// The module alone, on a made-up Windows.
function alone(env, { files = [], shells, exec } = {}) {
  const routes = {}, data = {};
  class HttpError extends Error { constructor(status, message, extra) { super(message); Object.assign(this, { status, extra }); } }
  const app = {
    cfg: { env, filesRoot: '/nowhere', filesRw: true }, HttpError, readJson: async (req) => req.body,
    store: { get: (k) => data[k], set: (k, v) => { data[k] = v; } }, projects: { list: () => [] }, workspaces: { list: () => [] },
    resolvePath: Object.assign(async () => env.PATH, { invalidate() { app.forgot = true; } }),
    exec: exec || (async () => { if (!/Git\\cmd/.test(env.PATH || '')) throw Object.assign(new Error('x'), { code: 'ENOENT' }); return { code: 0, stdout: 'git version 2.47.1.windows.1\n' }; }),
    route: (method, path, fn) => { routes[`${method} ${path}`] = fn; }
  };
  register(app, { platform: 'win32', isFile: async (p) => files.includes(p), shells });
  return { app, data, get: (q = '') => routes['GET /setup']({}, {}, new URLSearchParams(q)), post: (body) => routes['POST /setup']({ body }) };
}
const list = (...ids) => ids.map((id) => ({ id, name: id, file: id }));

test('Windows: Git installed while the server runs is found', async () => {
  const env = { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\L', PATH: 'C:\\none', GHOSTDEV_DESKTOP_VERSION: '0.1.0' };
  assert.deepStrictEqual(gitFolders(env), ['C:\\Program Files\\Git\\cmd', 'C:\\L\\Programs\\Git\\cmd']);
  const shells = async () => ({ shells: list('powershell', 'cmd'), default: list('powershell')[0] });
  const files = [];
  const m = alone(env, { files, shells });
  const before = await m.get();
  assert.deepStrictEqual([before.git.ok, before.git.version, before.unsigned], [false, null, true]);
  assert.match(before.git.command, /^winget install --id Git\.Git /);
  files.push('C:\\Program Files\\Git\\cmd\\git.exe');
  assert.deepStrictEqual((({ ok, version }) => [ok, version])((await m.get()).git), [true, '2.47.1']);
  assert.strictEqual(env.PATH, 'C:\\none;C:\\Program Files\\Git\\cmd');
  assert.ok(m.app.forgot, 'terminals get the new PATH as well');
});

test('Windows: each shell with its version and whose it is, PowerShell 7 recommended', async () => {
  const files = { pwsh: 'C:\\L\\Microsoft\\WindowsApps\\pwsh.exe', powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', cmd: 'C:\\Windows\\System32\\cmd.exe' };
  const found = Object.entries(files).map(([id, file]) => ({ id, name: id, file }));
  const shells = Object.assign(async () => ({ shells: found, default: found[0] }), { invalidate() {}, versionOf: async (file) => (file === files.pwsh ? '7.7.1' : null) });
  const { shell } = await alone({ LOCALAPPDATA: 'C:\\L', SystemRoot: 'C:\\Windows', PATH: '', GHOSTDEV_TERMINAL: 'host' }, { shells }).get();
  assert.deepStrictEqual(shell.shells.map((s) => [s.id, s.by, s.version, !!s.recommended]), [['pwsh', 'store', '7.7.1', true], ['powershell', 'windows', null, false], ['cmd', 'windows', null, false]]);
  assert.strictEqual(shell.better, null, 'there is nothing better to get');
});

test('the shell: chosen here, kept, and not over the environment', async () => {
  const fake = (env) => async () => ({ shells: list('powershell', 'cmd'), default: { id: env.GHOSTDEV_DEFAULT_SHELL || 'powershell' } });
  const env = { GHOSTDEV_TERMINAL: 'host', PATH: '' };
  const m = alone(env, { shells: fake(env) });
  const first = (await m.get()).shell;
  assert.deepStrictEqual([first.choosable, first.default, first.better.id], [true, 'powershell', 'pwsh']);
  assert.strictEqual((await m.post({ shell: 'cmd' })).shell.default, 'cmd');
  assert.strictEqual(env.GHOSTDEV_DEFAULT_SHELL, 'cmd');
  await assert.rejects(m.post({ shell: 'zsh' }), (e) => e.extra.code === 'setup.noShell');

  const set = { GHOSTDEV_TERMINAL: 'host', GHOSTDEV_DEFAULT_SHELL: 'cmd', PATH: '' };
  const f = alone(set, { shells: fake(set) });
  assert.strictEqual((await f.get()).shell.choosable, false);
  await assert.rejects(f.post({ shell: 'powershell' }), (e) => e.extra.code === 'setup.shellFixed');
});

// It looks at the real files of a Linux system, which a Windows machine does not have.
test('a shell registry follows the setting without looking for shells again', { skip: process.platform === 'win32' && 'needs the shells of a POSIX system' }, async () => {
  const env = { PATH: process.env.PATH, SHELL: '/bin/bash' };
  const registry = createShellRegistry({ env, platform: 'linux' });
  const { shells } = await registry();
  env.GHOSTDEV_DEFAULT_SHELL = '/opt/other';
  const now = await registry();
  assert.strictEqual(now.default.file, '/opt/other');
  assert.strictEqual(now.shells.length, shells.length + 1);
});
