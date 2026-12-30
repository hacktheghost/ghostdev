'use strict';
// The allowed folders (lib/roots.js, modules/roots.js): what may be one, who may add one, and
// that everything that confines a path agrees on them.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const roots = require('../lib/roots');
const { folderFacts } = require('../lib/win-owner');
const auth = require('../lib/auth');
const { findRepos } = require('../lib/projects');
const { createHarness } = require('./helpers/server-harness');
const { createMachine, pairMachines } = require('./helpers/machines-stack');
const { WIN, assertMode, needsSymlinks } = require('./helpers/platform');

const code = (res, status, wanted) => {
  assert.deepStrictEqual([res.status, res.json && res.json.code], [status, wanted], res.text);
  return res.json;
};
const ok = (res) => { assert.strictEqual(res.status, 200, res.text); return res.json; };
const query = (path) => encodeURIComponent(path);

// A server with `outside` (box.outside, as the owner's /opt/colibri: a plain folder with files).
async function start(t, env = {}, { box = createHarness('gdroots-'), files = true } = {}) {
  const booted = [], boot = box.boot;
  box.boot = async (...args) => { const app = await boot(...args); booted.push(app); return app; };
  t.after(async () => { for (const app of booted) await app.close().catch(() => {}); await box.cleanup(); });
  const app = await box.boot(env);
  if (files) {
    fs.mkdirSync(P.join(box.outside, 'site'));
    fs.writeFileSync(P.join(box.outside, 'CLAUDE.md'), '# Colibri\n');
  }
  return { box, app };
}
const allow = async (app, path) => ok(await app.post('/roots/add', { path }));

// ---- units ----

test('what can never be allowed, on Linux', () => {
  const at = { platform: 'linux', stateDir: '/srv/ghost/state', homes: ['/home/dev'], uid: 1000, ownerOf: (p) => (p === '/home/dev' || p === '/home/disk' ? 1000 : 0) };
  const why = (path, extra) => { const n = roots.neverRoot(path, { ...at, ...extra }); return n && n.code; };
  for (const path of ['/', '/etc', '/etc/nginx', '/proc', '/sys/fs', '/dev', '/dev/shm', '/boot', '/usr', '/usr/bin', '/usr/local', '/usr/local/bin', '/var', '/var/lib/docker', '/run', '/run/user/1000', '/lib', '/nix/store']) assert.strictEqual(why(path), 'root.system', path);
  for (const path of ['/srv/ghost/state', '/srv/ghost/state/accounts', '/srv/ghost', '/srv']) assert.strictEqual(why(path), 'root.state', path);
  for (const path of ['/home', '/home/other', '/home/other/code', '/root', '/root/x']) assert.strictEqual(why(path), 'root.otherHome', path);
  for (const path of ['/home/dev/.ssh', '/home/dev/.gnupg/private-keys-v1.d']) assert.strictEqual(why(path), 'root.secrets', path);
  for (const path of ['/opt', '/opt/colibri', '/srv/www', '/var/www/site', '/mnt/data', '/media/usb', '/run/media/dev/usb', '/home/dev/code', '/home/disk/code', '/usr/local/src/x', '/etcetera', '/usr/src/linux']) assert.strictEqual(why(path), null, path);
  // Root's own home is its own; a service may work in the home it was given, never in /etc.
  assert.strictEqual(why('/root/code', { homes: ['/root'], uid: 0 }), null);
  assert.strictEqual(why('/var/lib/ghost/code', { homes: ['/var/lib/ghost'] }), null);
  assert.strictEqual(why('/usr/bin', { homes: ['/usr/bin'] }), 'root.system');
  assert.strictEqual(why('/etc', { homes: ['/'] }), 'root.system');
  assert.strictEqual(why('/root/x', { homes: ['/'] }), 'root.otherHome');
});

test('what can never be allowed, on Windows and macOS', () => {
  const win = { platform: 'win32', stateDir: 'C:\\Users\\Dev\\.ghostdev', homes: ['C:\\Users\\Dev'], systemDrive: 'C:' };
  const why = (path) => { const n = roots.neverRoot(path, win); return n && n.code; };
  for (const path of ['C:\\', 'c:\\', '\\\\?\\C:\\', 'C:\\Windows', 'c:\\windows\\System32', 'D:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)\\App', 'C:\\ProgramData\\x', 'D:\\$Recycle.Bin', 'D:\\System Volume Information',
    '\\\\.\\PhysicalDrive0', '\\\\?\\GLOBALROOT\\Device', '\\\\?\\C:\\Windows']) assert.strictEqual(why(path), 'root.system', path);
  for (const path of ['C:\\Users\\Other', 'c:\\users\\other\\code', 'C:\\Users\\Public']) assert.strictEqual(why(path), 'root.otherHome', path);
  for (const path of ['C:\\Users', 'C:\\Users\\Dev', 'c:\\USERS\\dev\\.ghostdev\\accounts']) assert.strictEqual(why(path), 'root.state', path);
  for (const path of ['.ssh', 'AppData\\Roaming\\gnupg', 'appdata\\local\\microsoft\\Credentials\\x', 'AppData\\Roaming\\Microsoft\\Protect']) assert.strictEqual(why(`C:\\Users\\Dev\\${path}`), 'root.secrets', path);
  for (const path of ['D:\\', 'D:\\code', 'd:/code/app', 'C:\\work', 'C:\\Users\\Dev\\code', '\\\\nas\\share\\code', '\\\\?\\D:\\code', 'D:\\Windows tools']) assert.strictEqual(why(path), null, path);

  // A profile can be anywhere: Windows says where the others are.
  const listed = (path) => { const n = roots.neverRoot(path, { ...win, otherHomes: ['D:\\Profiles\\Ana'] }); return n && n.code; };
  for (const path of ['D:\\Profiles\\Ana', 'd:\\profiles\\ana\\code', 'D:\\Profiles', 'D:\\']) assert.strictEqual(listed(path), 'root.otherHome', path);
  for (const path of ['D:\\Profiles\\Anabel', 'D:\\code', 'C:\\Users\\Dev\\code']) assert.strictEqual(listed(path), null, path);

  const mac = { platform: 'darwin', stateDir: '/Users/dev/.ghostdev', homes: ['/Users/dev'], uid: 501, ownerOf: () => 0 };
  const onMac = (path) => { const n = roots.neverRoot(path, mac); return n && n.code; };
  for (const path of ['/private/etc', '/private/var', '/private', '/system/Library', '/Volumes', '/Applications']) assert.strictEqual(onMac(path), 'root.system', path);
  assert.strictEqual(onMac('/Users/other/x'), 'root.otherHome');
  for (const path of ['/Volumes/Disk/code', '/Users/dev/code', '/opt/app', '/private/tmp/x']) assert.strictEqual(onMac(path), null, path);
});

test('the owner on Windows: asked of the system, and not known when it does not say', async (t) => {
  const me = 'S-1-5-21-1-2-3-1001', b64 = (...lines) => Buffer.from(lines.map((l) => l.join('\t')).join('\n')).toString('base64');
  const profiles = [['profile', 'S-1-5-18', 'C:\\Windows\\system32\\config\\systemprofile'], ['profile', me, 'C:\\Users\\Dev'], ['profile', 'S-1-5-21-1-2-3-1002', 'D:\\Año'], ['profile', 'S-1-5-21-1-2-3-1003', '']];
  let call = null;
  const ask = (...lines) => folderFacts('D:\\it\'s; $(x)', { env: { SYSTEMROOT: 'C:\\Windows' }, exec: async (...args) => { call = args; return { stdout: b64(...lines) }; } });
  assert.deepStrictEqual(await ask(['me', me], ['owner', me, 'PC\\Dev'], ...profiles), { owner: { name: 'PC\\Dev', mine: true }, otherHomes: ['D:\\Año'] });
  assert.strictEqual(call[0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepStrictEqual(call[2].env, { GHOSTDEV_FOLDER: 'D:\\it\'s; $(x)' });
  assert.ok(!call[1].join(' ').includes('it\'s'));
  assert.deepStrictEqual((await ask(['me', me], ['owner', 'S-1-5-32-544', 'BUILTIN\\Administrators'])).owner, { name: 'BUILTIN\\Administrators', mine: false });
  assert.strictEqual((await ask(['me', me])).owner, null);
  await assert.rejects(ask());

  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdowner-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const d of ['main', 'state', 'x']) fs.mkdirSync(P.join(tmp, d));
  const cfg = { filesRoot: P.join(tmp, 'main'), env: {} };
  const check = (facts) => roots.createRoots({ filesRoot: cfg.filesRoot, stateDir: P.join(tmp, 'state'), facts }).describe(cfg, P.join(tmp, 'x'));
  const silent = await check(async () => { throw new Error('no PowerShell'); });
  assert.deepStrictEqual([silent.owner, silent.refused], [null, null]);
  const other = { name: 'PC\\Ana', mine: false };
  assert.deepStrictEqual((await check(async () => ({ owner: other, otherHomes: [] }))).owner, other);
});

test('typed paths: ~, quotes and drives', () => {
  const linux = (s) => roots.expand(s, { home: '/home/dev', platform: 'linux' });
  assert.deepStrictEqual(['~', '~/code/', ' /opt/x/ ', '~other/x', '"a"'].map(linux), ['/home/dev', '/home/dev/code/', '/opt/x/', '~other/x', '"a"']);
  const win = (s) => roots.expand(s, { home: 'C:\\Users\\Dev', platform: 'win32' });
  assert.deepStrictEqual(['~', '~\\code', '~/code', '"D:\\my code"', 'D:/code', 'd:'].map(win), ['C:\\Users\\Dev', 'C:\\Users\\Dev\\code', 'C:\\Users\\Dev\\code', 'D:\\my code', 'D:/code', 'd:\\']);
});

test('the way to an allowed folder, whichever separator, case or "~" is typed', () => {
  const win = (typed) => roots.leadingTo(['D:\\Work\\root', 'C:\\Users\\Dev\\code'], typed, { home: 'C:\\Users\\Dev', platform: 'win32' }).map((r) => r.shown);
  assert.deepStrictEqual(win('D:\\Work\\'), ['D:\\Work\\root']);
  assert.deepStrictEqual(win('D:\\Work/'), ['D:\\Work/root']);
  assert.deepStrictEqual(win('d:/work/ro'), ['d:/work/root']);
  assert.deepStrictEqual(win('d:/'), ['d:/Work\\root']);
  assert.deepStrictEqual(['d', 'D:'].map(win), [['D:\\Work\\root'], ['D:\\Work\\root']]);
  assert.deepStrictEqual(['~/', '~\\co'].map(win), [['~/code'], ['~\\code']]);
  assert.strictEqual(win('~').length, 2);
  assert.deepStrictEqual(['E:/', '/', 'D:\\Works/'].map(win), [[], [], []]);
  const linux = (typed) => roots.leadingTo(['/srv/Work', '/home/dev/code'], typed, { home: '/home/dev', platform: 'linux' }).map((r) => r.shown);
  assert.deepStrictEqual(['/srv/', '/SRV/w', '~/c', '/srv\\'].map(linux), [['/srv/Work'], ['/srv/Work'], ['~/code'], []]);
});

test('shown paths: the main root as ever, the others with their id, and nothing in between', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdshown-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const main = P.join(tmp, 'main'), a = P.join(tmp, 'a'), deep = P.join(a, 'deep');
  const id = (n) => `r${String(n).repeat(10)}`;
  const cfg = { filesRoot: main, roots: { list: () => [{ id: id(1), path: a, source: 'user' }, { id: id(2), path: deep, source: 'config' }] } };
  assert.strictEqual(roots.shownPath(cfg, P.join(main, 'x', 'y')), 'x/y');
  assert.strictEqual(roots.shownPath(cfg, main), '');
  assert.strictEqual(roots.shownPath(cfg, P.join(a, 'x')), `//${id(1)}/x`);
  assert.strictEqual(roots.shownPath(cfg, P.join(deep, 'x')), `//${id(2)}/x`, 'the closest root');
  assert.strictEqual(roots.shownPath(cfg, tmp), null);
  assert.deepStrictEqual(roots.cleanShown(cfg, `//${id(1)}/../../x//y/`), { path: `//${id(1)}/x/y`, atRoot: false });
  assert.deepStrictEqual(roots.cleanShown(cfg, `//${id(1)}/`), { path: `//${id(1)}`, atRoot: true });
  assert.strictEqual(roots.cleanShown(cfg, `/${id(1)}/x`).path, `${id(1)}/x`, 'a folder of that name in the main root');
  assert.throws(() => roots.cleanShown(cfg, '//rffffffffff/x'), (e) => e.status === 404 && e.extra.code === 'fs.rootGone');
  // What a hand-made configuration knows is its files root.
  assert.ok(roots.allows({ filesRoot: main }, P.join(main, 'x')) && !roots.allows({ filesRoot: main }, a));
});

test('GHOSTDEV_EXTRA_ROOTS: a list, with what may not be in it left out and said', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdextra-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const d of ['main/in', 'one', 'two']) fs.mkdirSync(P.join(tmp, d), { recursive: true });
  const said = [];
  const list = roots.createRoots({
    filesRoot: P.join(tmp, 'main'), stateDir: P.join(tmp, 'state'), log: (l) => said.push(l),
    env: { HOME: P.join(tmp, 'home'), GHOSTDEV_EXTRA_ROOTS: [P.join(tmp, 'one'), '/', 'relative', P.join(tmp, 'main', 'in'), P.join(tmp, 'one') + P.sep, P.join(tmp, 'not-mounted'), tmp].join(P.delimiter) }
  }).list();
  assert.deepStrictEqual(list.map((r) => [r.path, r.source]), [[P.join(tmp, 'one'), 'config'], [P.join(tmp, 'not-mounted'), 'config']]);
  assert.strictEqual(said.length, 3, said.join('\n')); // "/", "relative" and the folder of the state directory
});

// ---- the API ----

test('the owner\'s case: a folder outside, refused with help, allowed, opened as a folder', async (t) => {
  const { box, app } = await start(t);
  const refused = code(await app.post('/projects/add', { path: `${box.outside}/`, name: 'Colibri' }), 403, 'folder.outside');
  assert.deepStrictEqual(refused.params, { path: box.outside, allowed: [box.root] });
  code(await app.post('/workspaces/create', { projectId: null, name: 'Colibri', path: box.outside }), 403, 'folder.outside');

  const seen = ok(await app.post('/roots/check', { path: `${box.outside}/` }));
  assert.deepStrictEqual([seen.path, seen.writable, seen.refused], [box.outside, true, null]);
  // What an administrator makes on Windows can belong to the group.
  assert.ok(seen.owner && (seen.owner.mine || (WIN && /\\\S/.test(seen.owner.name))), JSON.stringify(seen.owner));
  const stream = app.subscribe();
  t.after(() => stream.close());
  const root = await allow(app, seen.path);
  await stream.wait('roots');
  const file = P.join(box.env.GHOSTDEV_STATE_DIR, 'roots', 'roots.json');
  assertMode(file, 0o600);
  assertMode(P.dirname(file), 0o700);

  assert.strictEqual(code(await app.post('/projects/add', { path: `${box.outside}/`, name: 'Colibri' }), 400, 'project.notRepo').params.path, box.outside);
  const ws = await app.status(ok(await app.post('/workspaces/create', { projectId: null, name: 'Colibri', path: `${box.outside}/`, agent: 'fake' })).id, 'ready');
  assert.deepStrictEqual([ws.kind, ws.path], ['dir', box.outside]);
  assert.strictEqual((await box.fakeReport(ws.sessions[0])).cwd, box.outside);
  const again = code(await app.post('/workspaces/create', { projectId: null, name: 'again', path: box.outside }), 409, 'workspace.inUse');
  assert.strictEqual(again.id, ws.id);

  // In use it stays; free, it goes, and what it gave goes with it.
  assert.deepStrictEqual(code(await app.post('/roots/remove', { id: root.id }), 409, 'root.inUse').params.names, ['Colibri']);
  ok(await app.post('/workspaces/delete', { id: ws.id }));
  ok(await app.post('/roots/remove', { id: root.id }));
  code(await app.api('GET', `/fs/list?path=${query(`//${root.id}`)}`), 404, 'fs.rootGone');
  code(await app.post('/workspaces/create', { projectId: null, name: 'x', path: box.outside }), 403, 'folder.outside');
  code(await app.post('/roots/remove', { id: root.id }), 404, 'root.notFound');
  assert.ok(fs.existsSync(P.join(box.outside, 'CLAUDE.md')));
});

test('a plain folder becomes a repository only when asked, and what git refuses is told apart', async (t) => {
  const { box, app } = await start(t);
  await allow(app, box.outside);
  const project = ok(await app.post('/projects/init', { path: box.outside, name: 'Colibri' }));
  assert.deepStrictEqual([project.path, project.name, project.defaultBase], [box.outside, 'Colibri', null]);
  assert.ok(fs.existsSync(P.join(box.outside, '.git')));
  assert.deepStrictEqual(code(await app.post('/projects/add', { path: box.outside }), 409, 'project.exists').params, { name: 'Colibri' });
  code(await app.post('/projects/init', { path: P.join(box.outside, 'site') }), 400, 'project.notRoot');
  assert.ok(!fs.existsSync(P.join(box.outside, 'site', '.git')));
  code(await app.post('/workspaces/create', { projectId: project.id, name: 'first' }), 400, 'workspace.noCommits');

  box.git(box.root, 'init', '-q', '--bare', 'bare.git');
  code(await app.post('/projects/add', { path: 'bare.git' }), 400, 'project.bare');
  code(await app.post('/projects/init', { path: 'bare.git' }), 400, 'project.bare');
  const theirs = await box.boot({ GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state2') });
  box.repo('theirs');
  code(await theirs.post('/projects/add', { path: 'theirs' }), 409, 'project.otherOwner');
  const readOnly = await box.boot({ GHOSTDEV_FILES_READONLY: 'true', GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state3') });
  fs.mkdirSync(P.join(box.root, 'plain'));
  code(await readOnly.post('/projects/init', { path: 'plain' }), 403, 'files.readOnly');
});

test('each refusal of a typed path says what it is', async (t) => {
  const { box, app } = await start(t);
  const add = (path) => app.post('/projects/add', { path });
  code(await add(''), 400, 'fs.pathRequired');
  assert.strictEqual(code(await add('nope/deep'), 404, 'folder.notFound').params.path, P.join(box.root, 'nope', 'deep'));
  fs.writeFileSync(P.join(box.root, 'file'), 'x');
  code(await add('file'), 400, 'folder.notDirectory');
  if (process.getuid && process.getuid() !== 0) {
    fs.mkdirSync(P.join(box.root, 'closed', 'in'), { recursive: true });
    fs.chmodSync(P.join(box.root, 'closed'), 0);
    code(await add('closed'), 403, 'folder.denied');
    code(await add('closed/in'), 403, 'folder.denied');
    fs.chmodSync(P.join(box.root, 'closed'), 0o700);
  }
  // "~" is the home of the user the server runs as.
  assert.strictEqual(code(await add('~/'), 403, 'folder.outside').params.path, box.home);
});

test('only what was shown is allowed: links, system folders, state and covered folders are refused', { skip: needsSymlinks() }, async (t) => {
  const { box, app } = await start(t);
  const link = P.join(box.root, 'link');
  fs.symlinkSync(box.outside, link);
  assert.strictEqual(ok(await app.post('/roots/check', { path: link })).path, box.outside);
  assert.strictEqual(code(await app.post('/roots/add', { path: link }), 409, 'root.moved').params.path, box.outside);
  // The real ones of this machine, spelled as the system does (a check answers with that).
  const env = (name) => fs.realpathSync.native(process.env[name]);
  const system = WIN ? [env('SystemRoot'), P.join(env('SystemRoot'), 'System32'), env('ProgramFiles'), env('ProgramData'), `${process.env.SystemDrive}\\`] : ['/etc', '/'];
  const toSystem = P.join(box.root, 'innocent');
  fs.symlinkSync(system[0], toSystem);
  assert.strictEqual(ok(await app.post('/roots/check', { path: toSystem })).refused.code, 'root.system');
  for (const path of system) code(await app.post('/roots/add', { path }), 403, 'root.system');
  if (WIN) {
    for (const path of [`${system[0].toLowerCase()}/`, process.env.SystemDrive.toLowerCase()]) assert.strictEqual(ok(await app.post('/roots/check', { path })).refused.code, 'root.system', path);
    code(await app.post('/roots/add', { path: env('PUBLIC') }), 403, 'root.otherHome');
  }
  code(await app.post('/roots/add', { path: box.env.GHOSTDEV_STATE_DIR }), 403, 'root.state');
  code(await app.post('/roots/add', { path: box.tmp }), 403, 'root.state');
  code(await app.post('/roots/add', { path: P.join(box.outside, 'missing') }), 404, 'folder.notFound');
  await allow(app, box.outside);
  code(await app.post('/roots/add', { path: P.join(box.outside, 'site') }), 409, 'root.covered');
  code(await app.post('/roots/add', { path: box.root }), 409, 'root.covered');
  assert.strictEqual((await app.get('/roots')).roots.length, 1);
});

test('files in another root: every operation, links out refused, protected folders out of reach', { skip: needsSymlinks() }, async (t) => {
  const { box, app } = await start(t);
  const { id } = await allow(app, box.outside);
  const at = (path = '') => `//${id}${path && `/${path}`}`;
  const list = async (path) => ok(await app.api('GET', `/fs/list?path=${query(path)}`));
  const top = await list(at());
  assert.deepStrictEqual([top.path, top.atRoot, top.root, top.roots], [at(), true, box.root, [{ id, path: box.outside }]]);
  assert.deepStrictEqual(top.entries.map((e) => e.name), ['site', 'CLAUDE.md']);
  assert.strictEqual((await app.api('GET', `/fs/read?path=${query(at('CLAUDE.md'))}`)).text, '# Colibri\n');
  ok(await app.post('/fs/mkdir', { path: at(), name: 'new' }));
  ok(await app.post('/fs/create', { path: at('new'), name: 'a.txt' }));
  ok(await app.post('/fs/save', { path: at('new/a.txt'), content: 'hello' }));
  ok(await app.post('/fs/rename', { path: at('new/a.txt'), to: 'b.txt' }));
  ok(await app.api('PUT', `/fs/upload?path=${query(at('new'))}&name=up.txt`, { body: 'up' }));
  assert.deepStrictEqual(fs.readdirSync(P.join(box.outside, 'new')).sort(), ['b.txt', 'up.txt']);
  // Between roots, both ways.
  ok(await app.post('/fs/move', { path: at('new/b.txt'), toDir: '' }));
  assert.strictEqual(fs.readFileSync(P.join(box.root, 'b.txt'), 'utf8'), 'hello');
  ok(await app.post('/fs/move', { path: 'b.txt', toDir: at('site') }));
  ok(await app.post('/fs/delete', { path: at('new') }));
  assert.ok(!fs.existsSync(P.join(box.outside, 'new')));
  code(await app.post('/fs/delete', { path: at() }), 400, 'fs.isRoot');

  // Up and out does not leave the root; a link does not either, unless it leads to an allowed place.
  assert.strictEqual((await list(at('../../..'))).path, at());
  fs.symlinkSync(box.home, P.join(box.outside, 'away'));
  code(await app.api('GET', `/fs/list?path=${query(at('away'))}`), 403, 'fs.outsideRoot');
  fs.symlinkSync(box.outside, P.join(box.root, 'colibri'));
  assert.strictEqual((await list('colibri')).entries.find((e) => e.name === 'site').type, 'dir');
  // The link itself goes, never what it leads to.
  ok(await app.post('/fs/delete', { path: 'colibri' }));
  assert.ok(fs.existsSync(P.join(box.outside, 'CLAUDE.md')));
});

test('protected folders and the list itself stay out of reach; a root inside a root is not moved', { skip: needsSymlinks() }, async (t) => {
  const box = createHarness('gdroots-');
  const state = P.join(box.root, 'state');
  const { app } = await start(t, { GHOSTDEV_STATE_DIR: state }, { box });
  await allow(app, box.outside);
  // A link in the allowed folder that leads back into the files root, to the keys.
  fs.mkdirSync(P.join(state, 'accounts'), { recursive: true });
  for (const name of ['accounts', 'roots']) {
    fs.symlinkSync(P.join(state, name), P.join(box.outside, name));
    const { id } = (await app.get('/roots')).roots[0];
    code(await app.api('GET', `/fs/list?path=${query(`//${id}/${name}`)}`), 403, 'fs.private');
    code(await app.api('GET', `/fs/list?path=state/${name}`), 403, 'fs.private');
  }
  code(await app.post('/fs/save', { path: 'state/roots/roots.json', content: '{}' }), 403, 'fs.private');
  code(await app.post('/workspaces/create', { projectId: null, name: 'x', path: P.join(state, 'roots') }), 403, 'fs.private');
  assert.ok(!(await app.get(`/projects/folders?path=${query(P.join(state, ''))}/`)).folders.some((f) => /accounts|roots/.test(f.path)));

  const inner = P.join(box.tmp, 'wide', 'root');
  fs.mkdirSync(P.join(inner, 'sub'), { recursive: true });
  const nested = await box.boot({ GHOSTDEV_FILES_ROOT: inner, GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state4') });
  const wide = await allow(nested, P.dirname(inner));
  code(await nested.post('/fs/delete', { path: `//${wide.id}/root` }), 400, 'fs.isRoot');
  ok(await nested.post('/fs/delete', { path: `//${wide.id}/root/sub` }));
});

test('a project outside the main root: found, worktrees in the one place for them, git, search and harness', async (t) => {
  const { box, app } = await start(t);
  box.git(box.outside, 'init', '-q');
  box.git(box.outside, 'add', '-A');
  box.git(box.outside, 'commit', '-q', '-m', 'first');
  assert.deepStrictEqual(await app.get('/projects/discover'), []);
  await allow(app, box.outside);
  assert.deepStrictEqual((await app.get('/projects/discover')).map((r) => r.path), [box.outside], 'the list is fresh after a change');
  const project = ok(await app.post('/projects/add', { path: box.outside, name: 'Colibri' }));
  const ws = await app.status(ok(await app.post('/workspaces/create', { projectId: project.id, name: 'Fix it', agent: 'fake' })).id, 'ready');
  assert.strictEqual(ws.path, P.join(app.server.config.worktreesDir, 'colibri', 'fix-it'));
  assert.ok(ws.path.startsWith(box.root + P.sep), 'inside the main root, so the explorer shows it as ever');
  assert.strictEqual((await box.fakeReport(ws.sessions[0])).cwd, ws.path);
  const main = await app.status(ok(await app.post('/workspaces/create', { projectId: project.id, kind: 'main', agent: 'fake' })).id, 'ready');
  assert.strictEqual(main.path, box.outside);

  fs.appendFileSync(P.join(box.outside, 'CLAUDE.md'), 'needle here\n');
  const status = await app.get(`/git/status?ws=${main.id}`);
  assert.match(JSON.stringify(status), /CLAUDE\.md/);
  const found = await app.api('POST', '/git/search', { body: { ws: main.id, query: 'needle' } });
  assert.match(found.status === 200 ? found.text : (await app.api('GET', `/git/search?ws=${main.id}&q=needle`)).text, /CLAUDE\.md/);
  const harness = await app.api('GET', `/harness?project=${project.id}`);
  assert.strictEqual(harness.status, 200, harness.text);
  assert.match(harness.text, /CLAUDE\.md/);
  assert.deepStrictEqual(code(await app.post('/roots/remove', { id: (await app.get('/roots')).roots[0].id }), 409, 'root.inUse').params.names.sort(), ['Colibri', 'Colibri']);
  ok(await app.post('/workspaces/delete', { id: ws.id, deleteBranch: true }));
  assert.ok(!fs.existsSync(ws.path));
});

test('worktrees may live in a configured root; elsewhere they are refused', async (t) => {
  const box = createHarness('gdroots-');
  const trees = P.join(box.outside, 'trees');
  const { app } = await start(t, { GHOSTDEV_EXTRA_ROOTS: box.outside, GHOSTDEV_WORKTREES_DIR: trees }, { box });
  box.repo('demo');
  const project = ok(await app.post('/projects/add', { path: 'demo' }));
  const ws = await app.status(ok(await app.post('/workspaces/create', { projectId: project.id, name: 'one', agent: 'fake' })).id, 'ready');
  assert.strictEqual(ws.path, P.join(trees, 'demo', 'one'));
  const { createAgentTrust } = require('../lib/agent-trust');
  assert.strictEqual(await createAgentTrust({ cfg: app.server.config }).resolveWorktree(ws.path), ws.path);
  const [root] = (await app.get('/roots')).roots;
  assert.deepStrictEqual([root.source, root.missing], ['config', false]);
  code(await app.post('/roots/remove', { id: root.id }), 409, 'root.holdsWorktrees');

  const elsewhere = await box.boot({ GHOSTDEV_WORKTREES_DIR: trees, GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state5') });
  const other = ok(await elsewhere.post('/projects/add', { path: 'demo' }));
  code(await elsewhere.post('/workspaces/create', { projectId: other.id, name: 'two' }), 400, 'workspace.worktreesOutside');
});

test('the list survives a restart; a folder replaced by a link is no longer in it', { skip: needsSymlinks() }, async (t) => {
  const { box, app } = await start(t);
  await allow(app, box.outside);
  await app.close();
  const second = await box.boot();
  assert.deepStrictEqual((await second.get('/roots')).roots.map((r) => [r.path, r.source, r.missing]), [[box.outside, 'user', false]]);
  assert.deepStrictEqual((await findRepos(second.server.config)), []);
  fs.renameSync(box.outside, `${box.outside}-was`);
  assert.strictEqual((await second.get('/roots')).roots[0].missing, true);
  fs.symlinkSync(box.home, box.outside);
  code(await second.api('GET', `/fs/list?path=${query(`//${(await second.get('/roots')).roots[0].id}`)}`), 403, 'fs.outsideRoot');
  await second.close();
  const third = await box.boot();
  assert.deepStrictEqual((await third.get('/roots')).roots, []);
});

test('suggestions for a path field stay in the allowed folders', async (t) => {
  const { box, app } = await start(t);
  box.repo('demo');
  fs.mkdirSync(P.join(box.root, '.hidden'));
  const of = async (typed) => (await app.get(`/projects/folders?path=${query(typed)}`)).folders;
  assert.deepStrictEqual(await of(''), [{ path: box.root, repo: false }]);
  assert.deepStrictEqual(await of(`${box.root}/`), [{ path: `${box.root}/demo`, repo: true }]);
  assert.deepStrictEqual(await of(`${box.root}/.h`), [{ path: `${box.root}/.hidden`, repo: false }]);
  assert.deepStrictEqual(await of(`${box.tmp}/`), [{ path: `${box.tmp}/root`, repo: false }], 'the way to a root, not its neighbours');
  if (WIN) {
    assert.deepStrictEqual(await of(`${box.tmp}\\`), [{ path: box.root, repo: false }]);
    assert.deepStrictEqual(await of(`${box.root}\\`), [{ path: `${box.root}\\demo`, repo: true }]);
    const typed = box.root.toLowerCase().replace(/\\/g, '/');
    assert.deepStrictEqual(await of(`${typed}/d`), [{ path: `${typed}/demo`, repo: true }]);
    assert.strictEqual(ok(await app.post('/projects/add', { path: `${typed}/demo/` })).path, P.join(box.root, 'demo'));
  }
  assert.deepStrictEqual(await of('/etc/'), []);
  assert.deepStrictEqual(await of('~/'), [], 'the home is outside here');
  await allow(app, box.outside);
  assert.deepStrictEqual((await of(`${box.outside}/s`)).map((f) => f.path), [`${box.outside}/site`]);
});

test('who may allow a folder: not a phone, not an agent, and with the sign-in on only a session', async (t) => {
  const { box, app } = await start(t);
  for (const path of ['/roots/check', '/roots/add', '/roots/remove']) {
    code(await app.api('POST', path, { body: { path: box.outside }, headers: { 'X-Ghostdev-Relay': 'phone' } }), 403, 'root.fromPhone');
    code(await app.api('POST', path, { body: { path: box.outside }, headers: { 'X-Ghostdev-Agent': 'x' } }), 403, 'root.fromAgent');
  }
  const fromPhone = (await app.api('GET', '/roots', { headers: { 'X-Ghostdev-Relay': 'phone' } })).json;
  assert.deepStrictEqual([fromPhone.canChange, fromPhone.reason.code], [false, 'root.fromPhone']);
  await app.close();

  const state = P.join(box.tmp, 'state6');
  await auth.setPassword(state, { user: 'ghost', password: 'correct horse', scrypt: { N: 1 << 14 } });
  const closed = await box.boot({ GHOSTDEV_AUTH: 'password', GHOSTDEV_STATE_DIR: state });
  code(await closed.post('/roots/add', { path: box.outside }), 401, 'auth.required');
  const local = { [auth.LOCAL_HEADER]: fs.readFileSync(P.join(state, auth.LOCAL_FILE), 'utf8').trim() };
  code(await closed.api('POST', '/roots/add', { body: { path: box.outside }, headers: local }), 403, 'root.needsSession');
  const cookie = String((await closed.post('/auth/login', { user: 'ghost', password: 'correct horse' })).headers['set-cookie'][0]).split(';')[0];
  ok(await closed.api('POST', '/roots/add', { body: { path: box.outside }, headers: { cookie } }));
});

test('another ghostdev cannot see or change the list, only be told that a folder is outside', async (t) => {
  const a = await createMachine('home'), b = await createMachine('away');
  t.after(async () => { await a.close(); await b.close(); });
  const { id } = await pairMachines(a, b);
  for (const path of ['/roots', '/roots/add']) code(await a.on(id, path === '/roots' ? 'GET' : 'POST', path, path === '/roots' ? undefined : { path: b.box.outside }), 501, 'machine.unsupported');
  code(await a.on(id, 'POST', '/projects/add', { path: b.box.outside }), 403, 'folder.outside');
  assert.deepStrictEqual((await b.get('/roots')).roots, []);
});

test('files dropped on the explorer in another root, and named to an agent from there', async (t) => {
  const { box, app } = await start(t);
  const { id } = await allow(app, box.outside);
  const drop = ok(await app.post('/drops/begin', { dir: `//${id}/site`, items: [{ path: 'a.txt', size: 2 }] }));
  ok(await app.api('PUT', `/drops/chunk?id=${drop.id}&n=0&at=0`, { body: 'hi' }));
  ok(await app.post('/drops/finish', { id: drop.id }));
  assert.strictEqual(fs.readFileSync(P.join(box.outside, 'site', 'a.txt'), 'utf8'), 'hi');
  const ws = await app.status(ok(await app.post('/workspaces/create', { projectId: null, name: 'c', path: box.outside, agent: 'fake' })).id, 'ready');
  const named = ok(await app.post('/drops/insert', { s: ws.sessions[0], paths: [`//${id}/site/a.txt`], draft: true }));
  assert.ok(named.text.includes(P.join(box.outside, 'site', 'a.txt')), named.text);
  code(await app.post('/drops/begin', { dir: '//rffffffffff', items: [{ path: 'a.txt', size: 2 }] }), 404, 'fs.rootGone');
});
