'use strict';
// Images pasted into a terminal: what is stored, where, what reaches the terminal, what goes away.
const test = require('node:test');
const assert = require('node:assert');
const { WIN, assertMode } = require('./helpers/platform');
const fs = require('fs');
const http = require('http');
const P = require('path');
const zlib = require('zlib');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');
const { sniff, escapePath } = require('../modules/pastes');

// Asks for bracketed paste, as agent TUIs do, and logs every byte it is given.
const RAW = `
const fs = require('fs');
const log = process.env.GHOSTDEV_FAKE_LOG_DIR + '/' + process.env.GHOSTDEV_SESSION + '.bytes';
process.stdin.setRawMode(true);
process.stdin.on('data', (d) => fs.appendFileSync(log, d));
process.stdout.write('\\x1b[?2004hraw> ');
`;

const crc = (buf) => {
  let c = ~0;
  for (const byte of buf) { c ^= byte; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
};
function png(width, height) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height, 0);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

let ctx, app;
test.before(async () => {
  ctx = await createProjectBox('gdpaste-', { GHOSTDEV_MAX_UPLOAD_MB: '1' });
  app = ctx.app();
  const script = P.join(ctx.box.tmp, 'raw-agent.js');
  fs.writeFileSync(script, RAW);
  await ctx.ok(app.post('/agents/save', { id: 'raw', name: 'Raw', command: process.execPath, args: [script], detect: 'activity', promptArg: 'none' }));
});
test.after(() => { browser.destroy(); return ctx.cleanup(); });

// Raw bytes, as the browser sends them. The connection is kept, as a browser does: closed with
// part of a refused body unread, Windows drops the answer too (see api.test.js).
const browser = new http.Agent({ keepAlive: true, maxSockets: 1 });
function upload(query, data, headers = { 'X-Ghostdev': '1' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: app.port, method: 'POST', path: `/pastes/upload?${query}`, agent: browser,
      headers: Object.assign({ 'Content-Type': 'application/octet-stream', 'Content-Length': data.length }, headers)
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, text, json: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}
const uploaded = async (query, data = png(4, 3)) => {
  const res = await upload(query, data);
  assert.strictEqual(res.status, 200, res.text);
  return res.json;
};
const refused = (res, status, code) => assert.deepStrictEqual([res.status, res.json.code], [status, code], res.text);
const bytes = (session) => { try { return fs.readFileSync(P.join(ctx.box.fakeDir, `${session}.bytes`), 'utf8'); } catch (e) { return ''; } };
const dirOf = async (ws) => (await app.workspace(ws.id)).path;
const raw = async (name, fields = {}) => {
  const ws = await ctx.make(name, Object.assign({ agent: 'raw' }, fields));
  await waitFor(async () => String((await app.get(`/sessions/peek?s=${ws.session}&lines=20`)).text).includes('raw>'), { what: 'raw agent', timeout: 30000 });
  ws.dir = await dirOf(ws);
  return ws;
};

test('images are told by their first bytes', () => {
  assert.deepStrictEqual(sniff(png(4, 3)), { type: 'image/png', ext: 'png', width: 4, height: 3 });
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([2, 0, 5, 0])]);
  assert.deepStrictEqual(sniff(gif), { type: 'image/gif', ext: 'gif', width: 2, height: 5 });
  // SOI, an APP0 segment, then a frame header of 7x9.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 9, 0, 7, 1, 1, 0x11, 0]);
  assert.deepStrictEqual(sniff(jpeg), { type: 'image/jpeg', ext: 'jpg', width: 7, height: 9 });
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0); webp.write('WEBPVP8X', 8); webp.writeUIntLE(99, 24, 3); webp.writeUIntLE(49, 27, 3);
  assert.deepStrictEqual(sniff(webp), { type: 'image/webp', ext: 'webp', width: 100, height: 50 });
  for (const other of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<?xml version="1.0"?><svg/>', '%PDF-1.7', 'BM\0\0\0\0', 'RIFF....WAVE', '', '\x89PN']) {
    assert.strictEqual(sniff(Buffer.from(other, 'latin1')), null, JSON.stringify(other));
  }
});

test('paths are escaped as a terminal does for a dropped file', () => {
  assert.strictEqual(escapePath('/a/b-c_d.png', 'linux'), '/a/b-c_d.png');
  assert.strictEqual(escapePath("/my files/it's (1) $x.png", 'linux'), "/my\\ files/it\\'s\\ \\(1\\)\\ \\$x.png");
  assert.strictEqual(escapePath('/año/é.png', 'linux'), '/año/é.png');
  // Windows: "\\" is the separator there, and quotes are what keeps a path in one piece.
  assert.strictEqual(escapePath('C:\\work\\b-c_d.png', 'win32'), 'C:\\work\\b-c_d.png');
  assert.strictEqual(escapePath("C:\\my files\\it's (1).png", 'win32'), '"C:\\my files\\it\'s (1).png"');
});

test('stored in the work tree, excluded from git, seen by no checkpoint, and refused otherwise', async () => {
  const ws = await raw('store');
  const first = await uploaded(`s=${ws.session}`);
  const second = await uploaded(`ws=${ws.id}`);
  assert.match(first.name, /^paste-\d{8}-\d{6}-1\.png$/);
  assert.strictEqual(first.path, P.join(ws.dir, '.ghostdev', 'pastes', first.name));
  assert.notStrictEqual(second.name, first.name);
  assert.deepStrictEqual([first.type, first.width, first.height, first.size], ['image/png', 4, 3, png(4, 3).length]);
  assert.deepStrictEqual(fs.readFileSync(first.path), png(4, 3));
  assertMode(first.path, 0o600);

  assert.strictEqual(ctx.box.git(ws.dir, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(!fs.existsSync(P.join(ws.dir, '.gitignore')));
  const exclude = fs.readFileSync(P.join(ctx.box.root, 'demo', '.git', 'info', 'exclude'), 'utf8');
  assert.strictEqual(exclude.split('\n').filter((l) => l === '**/.ghostdev/pastes/').length, 1);

  fs.writeFileSync(P.join(ws.dir, 'work.txt'), 'work\n');
  const made = await ctx.ok(app.post('/checkpoints/create', { ws: ws.id, label: 'with a paste' }));
  const ref = ctx.box.git(ws.dir, 'for-each-ref', '--format=%(refname)', `refs/ghostdev/checkpoints/${ws.id}/`).split('\n').filter(Boolean).pop();
  const files = ctx.box.git(ws.dir, 'ls-tree', '-r', '--name-only', ref);
  assert.ok(files.includes('work.txt') && !files.includes('.ghostdev'), files);
  await ctx.ok(app.post('/checkpoints/restore', { ws: ws.id, id: made.checkpoint.id, force: true }));
  assert.ok(fs.existsSync(first.path));

  refused(await upload(`s=${ws.session}`, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), 415, 'pastes.notImage');
  refused(await upload(`s=${ws.session}`, Buffer.concat([png(1, 1), Buffer.alloc(1 << 20)])), 413, 'pastes.tooLarge');
  refused(await upload(`s=${ws.session}`, png(1, 1), { 'X-Ghostdev': '1', 'X-Ghostdev-Agent': ws.token }), 403, 'pastes.agent');
  refused(await upload(`s=${ws.session}`, png(1, 1), {}), 403, 'request.header');
  refused(await upload('s=nope', png(1, 1)), 404, 'session.notFound');
  refused(await upload('s=..%2F..', png(1, 1)), 404, 'session.notFound');
  refused(await upload('ws=nope', png(1, 1)), 404, 'workspace.notFound');
  refused(await upload('', png(1, 1)), 400, 'pastes.noTarget');
  assert.strictEqual(fs.readdirSync(P.join(ws.dir, '.ghostdev', 'pastes')).length, 2);
});

test('the terminal gets the paths as one bracketed paste and no Enter', async () => {
  const ws = await raw('bytes');
  const one = await uploaded(`s=${ws.session}`);
  const two = await uploaded(`s=${ws.session}`);
  const answer = await ctx.ok(app.post('/pastes/insert', { s: ws.session, ids: [one.id, two.id] }));
  assert.strictEqual(answer.inserted, true);
  // Windows: the console between the session host and the program keeps the two marks of a paste
  // to itself (docs/qa/windows-server-tests.md, open points); the text and the missing Enter count.
  const paths = [one, two].map((image) => escapePath(image.path)).join(' ') + ' ';
  const want = WIN ? paths : `\x1b[200~${paths}\x1b[201~`;
  await waitFor(() => bytes(ws.session).length >= want.length, { what: 'pasted bytes' });
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(WIN ? bytes(ws.session).replace(/\x1b\[20[01]~/g, '') : bytes(ws.session), want);

  // Only into the sessions of the workspace that holds it.
  const other = await raw('elsewhere');
  refused(await app.post('/pastes/insert', { s: other.session, ids: [one.id] }), 404, 'pastes.notFound');
  refused(await app.post('/pastes/insert', { s: ws.session, ids: [] }), 400, 'pastes.notFound');
  refused(await app.api('POST', '/pastes/insert', { body: { s: ws.session, ids: [one.id] }, headers: { 'X-Ghostdev-Agent': ws.token } }), 403, 'pastes.agent');
  assert.strictEqual(bytes(other.session), '');
});

test('a space sets the path apart from what is already typed', async () => {
  const ws = await ctx.make('drafting', { agent: 'boxed' });
  await waitFor(async () => String((await app.get(`/sessions/peek?s=${ws.session}&lines=20`)).text).includes('shortcuts'), { what: 'boxed agent', timeout: 30000 });
  const image = await uploaded(`s=${ws.session}`);
  // One turn first, so that its hooks have said what kind of agent this is.
  await ctx.ok(app.post('/sessions/send', { s: ws.session, text: 'hello', enter: true }));
  await app.session(ws.session, (x) => x.state === 'input' && x.source === 'hooks', { timeout: 30000 });
  await ctx.ok(app.post('/sessions/send', { s: ws.session, text: 'look:' }));
  await waitFor(async () => String((await app.get(`/sessions/peek?s=${ws.session}&lines=20`)).text).includes('look:'), { what: 'draft' });
  assert.strictEqual((await ctx.ok(app.post('/pastes/insert', { s: ws.session, ids: [image.id] }))).inserted, true);
  await ctx.ok(app.post('/sessions/send', { s: ws.session, keys: ['Enter'] }));
  await waitFor(() => ctx.typed(ws.session).length > 1, { what: 'typed line' });
  assert.deepStrictEqual(ctx.typed(ws.session), ['hello', `look: ${escapePath(image.path)} `]);
});

test('nothing is pasted into an approval dialog', async () => {
  const ws = await ctx.make('asking', { agent: 'boxed' });
  await waitFor(async () => String((await app.get(`/sessions/peek?s=${ws.session}&lines=20`)).text).includes('shortcuts'), { what: 'boxed agent', timeout: 30000 });
  const image = await uploaded(`s=${ws.session}`);
  await ctx.ok(app.post('/sessions/send', { s: ws.session, text: 'dialog', enter: true }));
  await app.session(ws.session, (x) => x.state === 'perms', { timeout: 30000 });
  assert.deepStrictEqual(await ctx.ok(app.post('/pastes/insert', { s: ws.session, ids: [image.id] })), { inserted: false, reason: 'approval' });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(ctx.typed(ws.session), ['dialog']);
});

test('removed on request, after a week, and with the workspace', async () => {
  const ws = await raw('gone');
  const image = await uploaded(`s=${ws.session}`);
  assert.deepStrictEqual(await ctx.ok(app.post('/pastes/remove', { id: image.id })), { ok: true, path: image.path });
  assert.ok(!fs.existsSync(image.path));
  refused(await app.post('/pastes/remove', { id: image.id }), 404, 'pastes.notFound');

  const old = await uploaded(`s=${ws.session}`);
  const { store } = app.server.app.parts;
  store.set('mod:pastes:files', store.get('mod:pastes:files').map((r) => (r.id === old.id ? Object.assign(r, { at: Date.now() - 8 * 86400000 }) : r)));
  const fresh = await uploaded(`s=${ws.session}`);
  assert.ok(!fs.existsSync(old.path) && fs.existsSync(fresh.path));

  // A workspace on the project's own checkout: deleting it keeps the folder, not the images.
  const main = await ctx.ok(app.post('/workspaces/create', { projectId: ctx.project.id, name: 'own', agent: 'raw', kind: 'main' }));
  await app.status(main.id, 'ready');
  const kept = await uploaded(`ws=${main.id}`);
  assert.ok(kept.path.startsWith(P.join(ctx.box.root, 'demo', '.ghostdev', 'pastes') + P.sep));
  assert.strictEqual(ctx.box.git(P.join(ctx.box.root, 'demo'), 'status', '--porcelain', '--untracked-files=all'), '');
  await ctx.ok(app.post('/workspaces/delete', { id: main.id }));
  await waitFor(() => !fs.existsSync(kept.path), { what: 'paste removed with its workspace' });

  // Ignored files do not make a worktree unsaved: it is deleted without force.
  await ctx.ok(app.post('/workspaces/delete', { id: ws.id }));
  assert.ok(!fs.existsSync(fresh.path));
  await waitFor(() => !app.server.app.parts.store.get('mod:pastes:files').some((r) => r.ws === ws.id), { what: 'records dropped' });
});

test('a session without a workspace uses the state directory; a symlink cannot lead outside', async () => {
  await ctx.box.terminal.start('loose');
  await app.session('loose', () => true);
  const image = await uploaded('s=loose');
  assert.strictEqual(image.path, P.join(app.server.config.stateDir, 'pastes', 'loose', image.name));
  assert.strictEqual((await ctx.ok(app.post('/pastes/insert', { s: 'loose', ids: [image.id] }))).inserted, true);
  await waitFor(async () => String((await app.get('/sessions/peek?s=loose&lines=10')).text).replace(/\n/g, '').includes(image.name), { what: 'path on screen' });

  const ws = await raw('linked');
  fs.symlinkSync(ctx.box.outside, P.join(ws.dir, '.ghostdev'));
  refused(await upload(`s=${ws.session}`, png(2, 2)), 403, 'fs.outsideRoot');
  assert.deepStrictEqual(fs.readdirSync(ctx.box.outside), []);
});
