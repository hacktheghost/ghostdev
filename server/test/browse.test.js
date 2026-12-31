'use strict';
// Looking for a folder on the whole machine (lib/browse.js, GET /roots/browse): what a listing
// says, who gets one, and that seeing a folder does not make it usable.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const auth = require('../lib/auth');
const { createBrowse, findDrives, isHidden, knownFolders } = require('../lib/browse');
const { createHarness } = require('./helpers/server-harness');
const { createMachine, pairMachines } = require('./helpers/machines-stack');
const { WIN, needsSymlinks, posixOnly } = require('./helpers/platform');

const code = (res, status, wanted) => {
  assert.deepStrictEqual([res.status, res.json && res.json.code], [status, wanted], res.text);
  return res.json;
};
const ok = (res) => { assert.strictEqual(res.status, 200, res.text); return res.json; };
const ask = (query) => `/roots/browse?${new URLSearchParams(query)}`;
const names = (listing) => listing.folders.map((f) => f.name);

async function start(t, env) {
  const box = createHarness('gdbrowse-');
  let app = null;
  t.after(async () => { if (app) await app.close().catch(() => {}); await box.cleanup(); });
  app = await box.boot(env);
  return { box, app, look: async (query) => app.api('GET', ask(query)) };
}
const box = (t) => { const b = createHarness('gdbrowse-'); t.after(() => b.cleanup()); return b; };

// ---- units ----

test('what is hidden, by system', () => {
  assert.deepStrictEqual(['.git', '$Recycle.Bin', 'AppData', 'work'].map((n) => isHidden(n, 'win32')), [true, true, true, false]);
  assert.deepStrictEqual(['.git', '$x', 'AppData', 'work'].map((n) => isHidden(n, 'linux')), [true, false, false, false]);
});

test('the drives of Windows: those in use, and those that do not answer in time', async () => {
  const never = new Promise(() => {});
  const exists = async (drive) => (drive === 'Z:\\' ? never : ['C:\\', 'D:\\'].includes(drive));
  assert.deepStrictEqual(await findDrives({ exists, ms: 100 }), ['C:\\', 'D:\\', 'Z:\\']);
});

test('the known folders of a home, where OneDrive may have moved them', () => {
  assert.deepStrictEqual(knownFolders('C:\\Users\\ana', 'win32')[0], { kind: 'desktop', paths: ['C:\\Users\\ana\\OneDrive\\Desktop', 'C:\\Users\\ana\\Desktop'] });
  assert.deepStrictEqual(knownFolders('/home/ana', 'linux')[1], { kind: 'documents', paths: ['/home/ana/Documents'] });
  // A desktop in Spanish says where they are; one that has none says "$HOME/".
  const xdg = 'XDG_DESKTOP_DIR="$HOME/Escritorio"\n# a comment\nXDG_DOCUMENTS_DIR="/srv/docs"\nXDG_DOWNLOAD_DIR="$HOME/"\nXDG_MUSIC_DIR="$HOME/Música"\n';
  assert.deepStrictEqual(knownFolders('/home/ana', 'linux', xdg), [
    { kind: 'desktop', paths: ['/home/ana/Escritorio', '/home/ana/Desktop'] },
    { kind: 'documents', paths: ['/srv/docs', '/home/ana/Documents'] },
    { kind: 'downloads', paths: ['/home/ana/Downloads'] }
  ]);
});

test('a folder that does not answer is given up, and does not take the others along', async (t) => {
  const b = box(t);
  for (const name of ['away', 'gone', 'here']) fs.mkdirSync(P.join(b.root, name, 'x'), { recursive: true });
  const waiting = [];
  let reads = 0;
  const read = (dir) => {
    if (P.basename(dir) === 'here') return fs.promises.readdir(dir, { withFileTypes: true });
    reads += 1;
    return new Promise((done) => waiting.push(() => done([])));
  };
  const browse = createBrowse({ cfg: { filesRoot: b.root, env: { HOME: b.home } }, readMs: 60, read });
  const slow = { extra: undefined };
  const isSlow = (e) => { slow.extra = e.extra; return e.status === 504 && e.extra.code === 'browse.slow'; };
  await assert.rejects(browse({ path: P.join(b.root, 'away') }), isSlow);
  assert.strictEqual(slow.extra.params.path, P.join(b.root, 'away'));
  await assert.rejects(browse({ path: P.join(b.root, 'away') }), isSlow);
  assert.strictEqual(reads, 1, 'not read a second time while the first one hangs');
  assert.deepStrictEqual(names(await browse({ path: P.join(b.root, 'here') })), ['x']);
  await assert.rejects(browse({ path: P.join(b.root, 'gone') }), isSlow);
  await assert.rejects(browse({ path: P.join(b.root, 'here') }), isSlow, 'two threads are lost: no more are risked');
  waiting.forEach((end) => end());
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(names(await browse({ path: P.join(b.root, 'here') })), ['x']);
});

test('a long listing is cut, says so, and can be searched past the cut', async (t) => {
  const b = box(t);
  for (let i = 1; i <= 12; i++) fs.mkdirSync(P.join(b.root, `p${i}`));
  const browse = createBrowse({ cfg: { filesRoot: b.root, env: { HOME: b.home } }, max: 5 });
  const cut = await browse({ path: b.root });
  assert.deepStrictEqual([names(cut), cut.total, cut.cut], [['p1', 'p2', 'p3', 'p4', 'p5'], 12, true]);
  const found = await browse({ path: b.root, find: 'P12' });
  assert.deepStrictEqual([names(found), found.total, found.cut], [['p12'], 1, false]);
});

// ---- the route ----

test('a listing outside the allowed folders: names, marks and what stands in the way of using it', async (t) => {
  const { box: b, app, look } = await start(t);
  for (const name of ['site', '.cache', 'app 10', 'app 9']) fs.mkdirSync(P.join(b.outside, name));
  fs.mkdirSync(P.join(b.outside, 'site', '.git'));
  fs.writeFileSync(P.join(b.outside, 'secret.txt'), 'not for a listing');
  const res = await look({ path: b.outside + P.sep });
  const seen = ok(res);
  assert.deepStrictEqual([seen.path, seen.parent, seen.allowed, seen.refused, seen.limited], [b.outside, b.tmp, false, null, null]);
  assert.deepStrictEqual(names(seen), ['app 9', 'app 10', 'site']);
  assert.deepStrictEqual(seen.folders[2], { name: 'site', path: P.join(b.outside, 'site'), repo: true, readable: true, link: false, hidden: false });
  assert.deepStrictEqual([seen.hidden, seen.files, seen.total, seen.cut, seen.places], [1, 1, 3, false, undefined]);
  assert.ok(!res.text.includes('secret'), 'files are counted, not named');
  assert.deepStrictEqual(names(ok(await look({ path: b.outside, hidden: '1' }))), ['.cache', 'app 9', 'app 10', 'site']);
  // Seen is not allowed.
  code(await app.post('/projects/add', { path: P.join(b.outside, 'site') }), 403, 'folder.outside');
  assert.deepStrictEqual((await app.get('/roots')).roots, []);
  ok(await app.post('/roots/add', { path: b.outside }));
  assert.strictEqual(ok(await look({ path: P.join(b.outside, 'site') })).allowed, true);
});

test('it starts in the home folder, with the places to go', async (t) => {
  const { box: b, app, look } = await start(t);
  fs.mkdirSync(P.join(b.home, 'Documents'));
  ok(await app.post('/roots/add', { path: b.outside }));
  const seen = ok(await look({ places: '1' }));
  assert.strictEqual(seen.path, b.home);
  const of = (kind) => seen.places.filter((p) => p.kind === kind).map((p) => p.path);
  assert.deepStrictEqual([of('home'), of('documents'), of('main'), of('allowed'), of('desktop')], [[b.home], [P.join(b.home, 'Documents')], [b.root], [b.outside], []]);
  if (WIN) assert.ok(of('drive').some((d) => d.toLowerCase() === P.parse(b.home).root.toLowerCase()), String(of('drive')));
  else assert.deepStrictEqual(of('system'), ['/']);
});

test('the top of the system can be looked at and never chosen', async (t) => {
  const { look } = await start(t);
  const top = ok(await look({ path: WIN ? `${process.env.SystemDrive}\\` : '/' }));
  assert.deepStrictEqual([top.parent, top.allowed, top.refused.code], [null, false, 'root.system']);
  assert.ok(top.folders.length > 0);
  assert.strictEqual(ok(await look({ path: WIN ? process.env.SystemRoot : '/etc' })).refused.code, 'root.system');
});

test('what is no folder, and what may not be read', async (t) => {
  const { box: b, look } = await start(t);
  fs.writeFileSync(P.join(b.outside, 'file'), '');
  code(await look({ path: P.join(b.outside, 'missing') }), 404, 'folder.notFound');
  code(await look({ path: P.join(b.outside, 'file') }), 400, 'folder.notDirectory');
  code(await look({ path: 'a\0b' }), 400, 'fs.pathRequired');
});

test('a folder without permission is marked, and refused when opened', { skip: posixOnly('permission bits') || (process.getuid() === 0 && 'root may read everything') }, async (t) => {
  const { box: b, look } = await start(t);
  const shut = P.join(b.outside, 'shut');
  fs.mkdirSync(shut, { mode: 0 });
  try {
    assert.strictEqual(ok(await look({ path: b.outside })).folders[0].readable, false);
    assert.strictEqual(code(await look({ path: shut }), 403, 'folder.denied').params.path, shut);
  } finally { fs.chmodSync(shut, 0o700); }
});

test('links are shown as such, and lead to the real path', { skip: needsSymlinks() }, async (t) => {
  const { box: b, look } = await start(t);
  const link = P.join(b.root, 'to-outside');
  fs.symlinkSync(b.outside, link, 'dir');
  fs.symlinkSync(P.join(b.tmp, 'nowhere'), P.join(b.root, 'broken'), 'dir');
  const seen = ok(await look({ path: b.root }));
  assert.deepStrictEqual(seen.folders.map((f) => [f.name, f.link]), [['to-outside', true]]);
  const there = ok(await look({ path: link }));
  assert.deepStrictEqual([there.path, there.allowed], [b.outside, false], 'a link in an allowed folder does not allow where it leads');
});

test('the folders with ghostdev\'s keys are neither listed nor opened', async (t) => {
  const { box: b, look } = await start(t);
  const state = b.env.GHOSTDEV_STATE_DIR;
  fs.mkdirSync(P.join(state, 'roots'), { recursive: true });
  assert.ok(!names(ok(await look({ path: state, hidden: '1' }))).includes('roots'));
  code(await look({ path: P.join(state, 'roots') }), 403, 'fs.private');
});

test('who may not allow a folder sees the allowed ones only', async (t) => {
  const { box: b, app, look } = await start(t);
  fs.mkdirSync(P.join(b.root, 'demo'));
  for (const [headers, why] of [[{ 'X-Ghostdev-Relay': 'phone' }, 'root.fromPhone'], [{ 'X-Ghostdev-Agent': 'x' }, 'root.fromAgent']]) {
    const seen = ok(await app.api('GET', ask({ places: '1' }), { headers }));
    assert.deepStrictEqual([seen.path, seen.parent, names(seen), seen.limited.code], [b.root, null, ['demo'], why]);
    assert.deepStrictEqual(seen.places, [{ kind: 'main', path: b.root }]);
    code(await app.api('GET', ask({ path: b.outside }), { headers }), 403, 'browse.limited');
  }
  assert.strictEqual(ok(await look({ path: b.outside })).limited, null);
});

test('with the sign-in on: nothing without it, and only the allowed folders without a session', async (t) => {
  const b = box(t);
  const state = P.join(b.tmp, 'state2');
  await auth.setPassword(state, { user: 'ghost', password: 'correct horse', scrypt: { N: 1 << 14 } });
  const app = await b.boot({ GHOSTDEV_AUTH: 'password', GHOSTDEV_STATE_DIR: state });
  t.after(() => app.close());
  code(await app.api('GET', ask({ path: b.outside })), 401, 'auth.required');
  const local = { [auth.LOCAL_HEADER]: fs.readFileSync(P.join(state, auth.LOCAL_FILE), 'utf8').trim() };
  code(await app.api('GET', ask({ path: b.outside }), { headers: local }), 403, 'browse.limited');
});

test('another ghostdev cannot browse this one', async (t) => {
  const a = await createMachine('home'), b = await createMachine('away');
  t.after(async () => { await a.close(); await b.close(); });
  const { id } = await pairMachines(a, b);
  code(await a.on(id, 'GET', '/roots/browse'), 501, 'machine.unsupported');
});
