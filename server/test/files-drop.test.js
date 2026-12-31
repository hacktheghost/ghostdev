'use strict';
// Files handed to agents, against a real server: dropping them, and agents asking for them with
// the real `ghostdev` command.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const P = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');
const { createMachine, pairMachines } = require('./helpers/machines-stack');
const { WIN, assertMode } = require('./helpers/platform');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
// Asks for bracketed paste, as agent TUIs do, and logs every byte it is given.
const RAW = `
const fs = require('fs');
process.stdin.setRawMode(true);
process.stdin.on('data', (d) => fs.appendFileSync(process.env.GHOSTDEV_FAKE_LOG_DIR + '/' + process.env.GHOSTDEV_SESSION + '.bytes', d));
process.stdout.write('\\x1b[?2004hraw> ');
`;
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const LIMITS = { GHOSTDEV_DROP_MAX_MB: '2', GHOSTDEV_DROP_TOTAL_MB: '3', GHOSTDEV_DROP_MAX_FILES: '6', GHOSTDEV_FILES_REQUEST_PENDING: '3' };

let ctx, app, one, two;
test.before(async () => {
  ctx = await createProjectBox('gddrop-', LIMITS);
  app = ctx.app();
  const script = P.join(ctx.box.tmp, 'raw-agent.js');
  fs.writeFileSync(script, RAW);
  await ctx.ok(app.post('/agents/save', { id: 'raw', name: 'Raw', command: process.execPath, args: [script], detect: 'activity', promptArg: 'none' }));
  [one, two] = [await ctx.make('one'), await ctx.make('two')];
  for (const w of [one, two]) w.dir = (await app.workspace(w.id)).path;
});
test.after(() => ctx.cleanup());

const chunk = (id, n, at, data, headers = {}) => app.api('PUT', `/drops/chunk?id=${id}&n=${n}&at=${at}`, { body: data.toString('latin1'), headers });
// Bytes as they are (the harness sends text), optionally cut off after `cut` of them.
function put(id, n, at, data, { cut } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: app.port, method: 'PUT', path: `/drops/chunk?id=${id}&n=${n}&at=${at}`, agent: false, headers: { 'X-Ghostdev': '1', 'Content-Length': data.length } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', (e) => (cut === undefined ? reject(e) : resolve(null)));
    if (cut === undefined) req.end(data);
    else req.write(data.subarray(0, cut), () => setTimeout(() => req.destroy(), 150));
  });
}
const begin = (target, files) => app.post('/drops/begin', Object.assign({ items: files.map(([path, data]) => ({ path, size: data.length })) }, target));
async function drop(target, files, finish = {}) {
  const { id } = await ctx.ok(begin(target, files));
  for (const [n, [, data]] of files.entries()) if (data.length) assert.strictEqual((await put(id, n, 0, data)).status, 200);
  return Object.assign(await app.post('/drops/finish', Object.assign({ id }, finish)), { id });
}
const dropped = async (...args) => { const res = await drop(...args); assert.strictEqual(res.status, 200, res.text); return res.json; };
const refused = (res, status, code) => assert.deepStrictEqual([res.status, res.json.code], [status, code], res.text);
const inbox = (w, ...rest) => P.join(w.dir, '.ghostdev', 'inbox', ...rest);
const listed = (w) => fs.readdirSync(inbox(w)).sort();
const bytes = (session) => { try { return fs.readFileSync(P.join(ctx.box.fakeDir, `${session}.bytes`), 'utf8'); } catch (e) { return ''; } };
const buf = (text) => Buffer.from(text);

function cli(who, args, { kill } = {}) {
  const child = spawn(process.execPath, [CLI, 'files', ...args], { cwd: who.dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GHOSTDEV_URL: `http://127.0.0.1:${app.port}`, GHOSTDEV_WS: who.id, GHOSTDEV_TOKEN: who.token } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr, json: (() => { try { return JSON.parse(stdout || stderr); } catch (e) { return null; } })() })));
  if (kill) setTimeout(() => child.kill('SIGKILL'), kill);
  return done;
}
const pending = async (what) => waitFor(async () => (await app.get('/drops')).requests.find((r) => r.what === what), { what: `the request "${what}"` });

test('files land in the inbox of the workspace: whole, private, never over another', async () => {
  const data = crypto.randomBytes(300000);
  const first = await dropped({ ws: one.id }, [['report.bin', data], ['empty.txt', buf('')]]);
  assert.deepStrictEqual(first.files.map((f) => [f.name, f.rel, f.size, f.type, f.sha256]), [
    ['report.bin', '.ghostdev/inbox/report.bin', 300000, 'application/octet-stream', sha(data)], ['empty.txt', '.ghostdev/inbox/empty.txt', 0, 'text/plain', sha('')]]);
  assert.ok(fs.readFileSync(first.files[0].path).equals(data));
  assertMode(first.files[0].path, 0o600);
  const second = await dropped({ ws: one.id }, [['report.bin', buf('b')], ['report.bin', buf('c')]]);
  assert.deepStrictEqual(second.files.map((f) => f.name), ['report-1.bin', 'report-2.bin']);
  assert.ok(fs.readFileSync(first.files[0].path).equals(data), 'the first one is as it was');
  assert.deepStrictEqual(listed(one), ['.gitignore', 'empty.txt', 'report-1.bin', 'report-2.bin', 'report.bin'], 'and nothing unfinished is left');
});

test('a folder keeps its shape; the same folder again is another one', async () => {
  const files = [['site/index.html', buf('<p>')], ['site/img/a.png', buf('x')], ['site/img/deep/b c.txt', buf('y')], ['loose.txt', buf('z')]];
  const a = await dropped({ ws: one.id }, files), b = await dropped({ ws: one.id }, files);
  assert.deepStrictEqual(a.files.map((f) => f.rel), ['site/index.html', 'site/img/a.png', 'site/img/deep/b c.txt', 'loose.txt'].map((f) => `.ghostdev/inbox/${f}`));
  assert.deepStrictEqual(a.entries, [inbox(one, 'site'), inbox(one, 'loose.txt')], 'a folder is named once');
  assert.deepStrictEqual(b.files.map((f) => f.rel)[2], '.ghostdev/inbox/site-1/img/deep/b c.txt');
  await ctx.ok(app.post('/drops/remove', { id: b.id }));
  assert.ok(!fs.existsSync(inbox(one, 'site-1')) && !fs.existsSync(inbox(one, 'loose-1.txt')) && fs.existsSync(inbox(one, 'site', 'img', 'a.png')));
});

test('names: no way out, nothing that presses Enter', async () => {
  for (const path of ['../x', '/etc/x', 'a/../../x', '..', '']) refused(await begin({ ws: one.id }, [[path, buf('x')]]), 400, 'drops.badName');
  const { files: [file] } = await dropped({ ws: one.id }, [['a\nb\u202e.txt', buf('x')]]);
  assert.strictEqual(file.name, 'a_b_.txt');
  const outside = P.join(ctx.box.tmp, 'outside');
  // A repository that points the folder somewhere else gets nothing written there.
  const w = await ctx.make('linked');
  const dir = (await app.workspace(w.id)).path;
  fs.symlinkSync(outside, P.join(dir, '.ghostdev'), WIN ? 'junction' : 'dir');
  assert.strictEqual((await begin({ ws: w.id }, [['x', buf('x')]])).status, 403);
  assert.deepStrictEqual(fs.readdirSync(outside), []);
});

test('limits are said before anything is sent, and hold while it is', async () => {
  const limits = (await app.get('/drops')).limits;
  assert.deepStrictEqual([limits.file, limits.total, limits.files], [2 << 20, 3 << 20, 6]);
  const items = (...sizes) => ({ ws: one.id, items: sizes.map((size, i) => ({ path: `f${i}`, size })) });
  refused(await app.post('/drops/begin', items((2 << 20) + 1)), 413, 'drops.tooLarge');
  refused(await app.post('/drops/begin', items(2 << 20, 2 << 20)), 413, 'drops.totalTooLarge');
  refused(await app.post('/drops/begin', items(1, 1, 1, 1, 1, 1, 1)), 413, 'drops.tooMany');
  for (const size of [-1, 1.5, '1', null, 2 ** 60]) refused(await app.post('/drops/begin', items(size)), 400, 'drops.badSize');
  refused(await app.post('/drops/begin', items()), 400, 'drops.noFiles');
  const { id } = await ctx.ok(app.post('/drops/begin', items(4)));
  refused(await chunk(id, 0, 0, buf('12345')), 413, 'drops.tooMuch');
  refused(await chunk(id, 9, 0, buf('1')), 400, 'drops.badPiece');
  refused(await app.post('/drops/finish', { id }), 409, 'drops.incomplete');
  await ctx.ok(app.post('/drops/cancel', { id }));
  refused(await chunk(id, 0, 0, buf('1234')), 404, 'drops.gone');
  assert.ok(!listed(one).some((n) => n.startsWith('.ghostdev-drop')));
});

test('a cut connection goes on where it was', async () => {
  const data = crypto.randomBytes(1 << 20);
  const { id } = await ctx.ok(begin({ ws: one.id }, [['big.bin', data]]));
  assert.strictEqual((await put(id, 0, 0, data.subarray(0, 100000))).json.have, 100000);
  await put(id, 0, 100000, data.subarray(100000), { cut: 200000 });
  const { files: [{ have }] } = await waitFor(async () => { const s = await app.get(`/drops/state?id=${id}`); return s.files[0].have > 100000 && s; }, { what: 'the piece before the cut' });
  assert.ok(have <= 300000, String(have));
  const wrong = await put(id, 0, 0, data.subarray(0, 10));
  assert.deepStrictEqual([wrong.status, wrong.json.code, wrong.json.have], [409, 'drops.offset', have]);
  assert.strictEqual((await put(id, 0, have, data.subarray(have))).json.have, data.length);
  const { files: [file] } = await ctx.ok(app.post('/drops/finish', { id }));
  assert.strictEqual(file.sha256, sha(data));
  assert.ok(fs.readFileSync(file.path).equals(data));
});

test('git does not see the inbox, whatever is dropped in it', async () => {
  const git = (...args) => ctx.box.git(one.dir, ...args);
  await dropped({ ws: one.id }, [['proj/.gitignore', buf('!*\n')], ['proj/secret.pem', buf('k')], ['.gitignore', buf('!*\n')]]);
  assert.strictEqual(git('status', '--porcelain', '--untracked-files=all').trim(), '');
  // Emptied by somebody: put back before the next file is written.
  fs.writeFileSync(inbox(one, '.gitignore'), '');
  await dropped({ ws: one.id }, [['after.txt', buf('x')]]);
  git('add', '-A');
  assert.strictEqual(git('diff', '--cached', '--name-only').trim(), '');
  assert.throws(() => git('add', P.join('.ghostdev', 'inbox', 'after.txt')), /ignored/);
});

test('into a folder of the file explorer: there, without overwriting', async () => {
  const dir = P.join(ctx.box.root, 'docs');
  fs.mkdirSync(dir);
  fs.writeFileSync(P.join(dir, 'a.txt'), 'old');
  const res = await dropped({ dir: 'docs' }, [['a.txt', buf('new')], ['pics/b.txt', buf('b')]]);
  assert.deepStrictEqual(res.files.map((f) => f.name), ['a-1.txt', 'b.txt']);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['a-1.txt', 'a.txt', 'pics']);
  assert.strictEqual(fs.readFileSync(P.join(dir, 'a.txt'), 'utf8'), 'old');
  assert.strictEqual((await begin({ dir: '../..' }, [['x', buf('x')]])).status, 200, 'cleaned to the root, as every explorer path');
  assert.strictEqual((await begin({ dir: 'nope' }, [['x', buf('x')]])).status, 404);
});

test('the paths go in front of the cursor, in the form of the agent, without Enter', async () => {
  const session = (await ctx.ok(app.post('/workspaces/terminal', { id: one.id, agent: 'raw' }))).session;
  await app.session(session, (s) => s.agent === 'raw');
  await waitFor(async () => (await app.get(`/sessions/peek?s=${session}&lines=5`)).text.includes('raw>'), { what: 'the agent' });
  const files = await dropped({ s: session }, [['my data.csv', buf('a')], ['b.log', buf('b')]]);
  const answer = await ctx.ok(app.post('/drops/insert', { s: session, id: files.id }));
  const expected = WIN ? `"${files.files[0].path}" ${files.files[1].path} ` : `'${files.files[0].path}' ${files.files[1].path} `;
  assert.deepStrictEqual(answer, { inserted: true, text: expected });
  await waitFor(() => bytes(session).includes(expected), { what: 'the paste' });
  assert.ok(!/[\r\n]/.test(bytes(session)));
  // Claude Code mentions a file with @; the chat box gets the text instead of the terminal.
  const boxed = (await ctx.ok(app.post('/workspaces/terminal', { id: one.id, agent: 'boxed' }))).session;
  const draft = await ctx.ok(app.post('/drops/insert', { s: boxed, id: files.id, draft: true }));
  assert.strictEqual(draft.text, WIN ? `"${files.files[0].path}" @${files.files[1].path} ` : `'${files.files[0].path}' @${files.files[1].path} `);
  // From the file explorer: a path, no copy. From another page: its address.
  assert.match((await ctx.ok(app.post('/drops/insert', { s: boxed, paths: ['docs/a.txt'], draft: true }))).text, /^@.*a\.txt $/);
  assert.strictEqual((await ctx.ok(app.post('/drops/insert', { s: boxed, urls: ['https://example.com/a?b=1'], draft: true }))).text, 'https://example.com/a?b=1 ');
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'x']) refused(await app.post('/drops/insert', { s: boxed, urls: [url], draft: true }), 400, 'drops.badLink');
  refused(await app.post('/drops/insert', { s: two.session, id: files.id }), 404, 'drops.notFound');
  // A dialog is never answered with a paste.
  await waitFor(async () => (await app.get(`/sessions/peek?s=${boxed}&lines=9`)).text.includes('shortcuts'), { what: 'its box' });
  await ctx.box.terminal.type(boxed, 'dialog');
  await app.session(boxed, (s) => s.state === 'perms');
  assert.strictEqual((await ctx.ok(app.post('/drops/insert', { s: boxed, id: files.id }))).inserted, false);
});

test('an agent asks, the user gives, the command prints the paths', async () => {
  const asking = cli(one, ['request', 'The CSV <b>that fails</b>', '--accept', '.csv,image/*', '--max', '2', '--wait=30']);
  const r = await pending('The CSV <b>that fails</b>');
  assert.deepStrictEqual([r.workspaceId, r.session, r.accept, r.max, r.optional], [one.id, one.session, ['.csv', 'image/*'], 2, false]);
  await app.session(one.session, (s) => s.attention === 'needs-you' && s.waitingFor === 'files' && s.detail === r.what);
  const notice = (await app.get('/notices')).find((n) => n.code === 'files.request');
  assert.deepStrictEqual([notice.level, notice.session, notice.workspaceId, notice.params.id], ['attention', one.session, one.id, r.id]);

  // Not what was asked for: said, kept, and given all the same when the user insists.
  const other = await drop({ request: r.id }, [['notes.txt', buf('n')]]);
  refused(other, 409, 'drops.notAccepted');
  assert.deepStrictEqual(other.json.names, ['notes.txt']);
  await ctx.ok(app.post('/drops/cancel', { id: other.id }));
  refused(await drop({ request: r.id }, [['fake.png', buf('text')], ['a.csv', buf('a')]]), 409, 'drops.notAccepted');
  refused(await drop({ request: r.id }, [['1.csv', buf('a')], ['2.csv', buf('a')], ['3.csv', buf('a')]]), 409, 'drops.moreThanAsked');

  const given = await dropped({ request: r.id }, [['data.csv', buf('a,b\n')]], { note: 'the second column' });
  const result = await asking;
  assert.deepStrictEqual([result.code, result.stdout, result.stderr], [0, `${inbox(one, 'data.csv')}\n`, 'the user says: the second column\n']);
  assert.strictEqual(given.files[0].path, inbox(one, 'data.csv'));
  await app.session(one.session, (s) => s.waitingFor === null);
  refused(await begin({ request: r.id }, [['late.csv', buf('x')]]), 409, 'drops.decided');

  const again = await cli(one, ['wait', r.id, '--json']);
  assert.deepStrictEqual(again.json.files, [{ path: inbox(one, 'data.csv'), name: 'data.csv', size: 4, type: 'text/csv', sha256: sha('a,b\n') }]);
});

test('"send anyway" is the user\'s word', async () => {
  const asking = cli(one, ['request', 'a picture', '--accept', 'image/*']);
  const r = await pending('a picture');
  await dropped({ request: r.id }, [['sketch.fig', buf('f')]], { anyway: true });
  const { code, stderr } = await asking;
  assert.strictEqual(code, 0);
  assert.match(stderr, /other files, or more/);
});

test('declined, not answered, cancelled: three different ends', async () => {
  const asking = cli(one, ['request', 'a certificate', '--optional']);
  const r = await pending('a certificate');
  await ctx.ok(app.post('/drops/decline', { request: r.id, reason: 'not\x1b[31m mine' }));
  const no = await asking;
  assert.deepStrictEqual([no.code, no.stdout, no.stderr], [8, '', 'the user declined: not[31m mine (go on without them)\n']);

  const late = await cli(one, ['request', 'a log', '--wait=1']);
  assert.strictEqual(late.code, 9);
  assert.match(late.stderr, /stays open/);
  const { id } = await pending('a log');
  assert.strictEqual((await cli(one, ['request', 'a log', '--no-wait', '--json'])).json.id, id, 'asked again: the same request');
  assert.strictEqual((await cli(one, ['cancel', id])).code, 0);
  assert.strictEqual((await cli(one, ['wait', id])).code, 5);
  assert.ok(!(await app.get('/drops')).requests.length);

  for (const args of [['request', 'x', '--accept', '<img>'], ['request', 'x', '--max', '0'], ['request', 'x', '--max', '1000'], ['request', 'x'.repeat(1001)], ['wait'], ['nope']]) assert.strictEqual((await cli(one, args)).code, 2, args.join(' ').slice(0, 40));
});

test('an answer nobody waits for is told to the agent when it is at its prompt', async () => {
  const w = await ctx.make('boxed', { agent: 'boxed' });
  w.dir = (await app.workspace(w.id)).path;
  await app.session(w.session, (s) => s.state === 'input', { timeout: 40000 });
  assert.strictEqual((await cli(w, ['request', 'the design', '--no-wait'])).code, 9);
  const r = await pending('the design');
  await dropped({ request: r.id }, [['design.pdf', buf('%PDF-1')]]);
  const typed = await waitFor(() => ctx.typed(w.session).find((l) => l.startsWith('[ghostdev]')), { timeout: 40000, what: 'the line' });
  assert.strictEqual(typed, `[ghostdev] the user gave 1 file(s) for your request ${r.id}. Read it with: ghostdev files wait ${r.id}`);
});

test('one workspace cannot see or touch the requests and files of another', async () => {
  assert.strictEqual((await cli(one, ['request', 'mine alone', '--no-wait'])).code, 9);
  const r = await pending('mine alone');
  const as = (who, method, path, body) => ctx.agent(who, method, path, body);
  refused(await as(two, 'GET', `/agent/files/request?id=${r.id}&ws=${one.id}`), 404, 'drops.noRequest');
  refused(await as(two, 'POST', '/agent/files/cancel', { id: r.id, workspaceId: one.id }), 404, 'drops.noRequest');
  await dropped({ request: r.id }, [['private.txt', buf('p')]]);
  refused(await as(two, 'GET', `/agent/files/request?id=${r.id}`), 404, 'drops.noRequest');
  assert.deepStrictEqual((await as(two, 'GET', `/agent/files?ws=${one.id}`)).json, { requests: [], files: [] });
  assert.ok((await as(one, 'GET', '/agent/files')).json.files.some((f) => f.name === 'private.txt'));
  // An agent's token opens none of the user's routes, and no token none of the agent's.
  for (const [method, path] of [['GET', '/drops'], ['POST', '/drops/begin'], ['POST', '/drops/finish'], ['POST', '/drops/insert'], ['POST', '/drops/decline']]) {
    refused(await app.api(method, path, { body: method === 'GET' ? undefined : {}, headers: { 'X-Ghostdev-Agent': one.token } }), 403, 'drops.agent');
  }
  assert.strictEqual((await app.post('/agent/files/request', { what: 'x' })).status, 401);
  assert.strictEqual((await app.api('POST', '/drops/decline', { body: {}, headers: { 'X-Ghostdev': '0' } })).status, 403);
});

test('at most so many requests of one workspace wait at once', async () => {
  for (const what of ['r1', 'r2', 'r3']) assert.strictEqual((await cli(two, ['request', what, '--no-wait'])).code, 9);
  const full = await cli(two, ['request', 'r4', '--no-wait', '--json']);
  assert.deepStrictEqual([full.code, full.json.code], [6, 'drops.tooManyRequests']);
  assert.strictEqual((await cli(one, ['request', 'r1', '--no-wait'])).code, 9, 'another workspace has its own');
  for (const r of (await app.get('/drops')).requests) await ctx.ok(app.post('/drops/decline', { request: r.id }));
});

test('files offered to the user: of the workspace only, and still so when they are fetched', async () => {
  fs.writeFileSync(P.join(two.dir, 'result.html'), '<script>1</script>');
  fs.writeFileSync(P.join(ctx.box.tmp, 'outside.txt'), 'secret');
  const { code, stdout } = await cli(two, ['offer', 'result.html', '--title', 'The report']);
  assert.deepStrictEqual([code, stdout], [0, 'offered to the user: result.html\n']);
  const [offer] = (await app.get('/drops')).offers;
  assert.deepStrictEqual([offer.workspaceId, offer.note, offer.files], [two.id, 'The report', [{ name: 'result.html', size: 18 }]]);
  const got = await app.api('GET', `/drops/offer?id=${offer.id}&n=0`);
  assert.deepStrictEqual([got.status, got.text, got.headers['content-type'], got.headers['x-content-type-options']], [200, '<script>1</script>', 'text/plain; charset=utf-8', 'nosniff']);
  assert.match(got.headers['content-disposition'], /^attachment;/);
  for (const path of [P.join(ctx.box.tmp, 'outside.txt'), P.join(one.dir, 'README.md'), '../../..', '.']) assert.notStrictEqual((await cli(two, ['offer', path])).code, 0, path);
  // Only the desktop application has a shell to show it: the rest is in gateway.test.js.
  assert.strictEqual((await app.post('/drops/reveal', { offer: offer.id, n: 0 })).json.code, 'reveal.off');
  assert.strictEqual((await app.post('/drops/reveal', { offer: offer.id, n: 1 })).status, 404);
  if (!WIN) {
    fs.rmSync(P.join(two.dir, 'result.html'));
    fs.symlinkSync(P.join(ctx.box.tmp, 'outside.txt'), P.join(two.dir, 'result.html'));
    assert.strictEqual((await app.api('GET', `/drops/offer?id=${offer.id}&n=0`)).status, 403);
  }
  await ctx.ok(app.post('/drops/offer/dismiss', { id: offer.id }));
  assert.strictEqual((await app.api('GET', `/drops/offer?id=${offer.id}&n=0`)).status, 404);
});

test('a restart: the request is still there, what was half uploaded is not', async () => {
  assert.strictEqual((await cli(one, ['request', 'over a restart', '--no-wait'])).code, 9);
  const r = await pending('over a restart');
  const { id } = await ctx.ok(begin({ request: r.id }, [['half.bin', Buffer.alloc(1000)]]));
  await put(id, 0, 0, Buffer.alloc(500));
  assert.ok(listed(one).some((n) => n.startsWith('.ghostdev-drop')));
  app = await ctx.restart();
  await waitFor(() => !listed(one).some((n) => n.startsWith('.ghostdev-drop')), { what: 'the unfinished upload to go' });
  await pending('over a restart');
  await app.session(one.session, (s) => s.waitingFor === 'files');
  const waiting = cli(one, ['wait', r.id, '--wait=30']);
  await dropped({ request: r.id }, [['whole.bin', buf('w')]]);
  assert.deepStrictEqual(await waiting.then((x) => [x.code, x.stdout]), [0, `${inbox(one, 'whole.bin')}\n`]);
});

test('requests expire, abandoned uploads and old files go, and so do requests of ended sessions', async () => {
  const quick = Object.assign({ GHOSTDEV_FILES_REQUEST_HOURS: String(2.5 / 3600), GHOSTDEV_DROP_STALE_MS: '700', GHOSTDEV_DROP_GONE_MS: '300' });
  app = await ctx.restart(quick);
  const asking = cli(one, ['request', 'soon over', '--wait=30']);
  assert.strictEqual((await asking).code, 9);
  assert.match((await asking).stderr, /expired/);
  const { id } = await ctx.ok(begin({ ws: one.id }, [['x.bin', Buffer.alloc(10)]]));
  await waitFor(async () => !listed(one).some((n) => n.startsWith('.ghostdev-drop')), { what: 'the abandoned upload to go' });
  refused(await chunk(id, 0, 0, Buffer.alloc(10)), 404, 'drops.gone');

  app = await ctx.restart({ GHOSTDEV_DROP_GONE_MS: '300', GHOSTDEV_DROP_STALE_MS: '700', GHOSTDEV_DROP_KEEP_DAYS: String(1 / 86400) });
  await waitFor(() => listed(one).every((n) => n === '.gitignore' || n === 'proj' || !fs.statSync(inbox(one, n)).isFile()), { what: 'old files to go' });
  const w = await ctx.make('ending');
  w.dir = (await app.workspace(w.id)).path;
  assert.strictEqual((await cli(w, ['request', 'to nobody', '--no-wait'])).code, 9);
  const events = app.subscribe();
  await ctx.ok(app.post('/sessions/kill', { s: w.session }));
  await waitFor(async () => !(await app.get('/drops')).requests.some((r) => r.what === 'to nobody'), { timeout: 30000, what: 'its request to go' });
  events.close();
});

test('files off or read-only: the user cannot give any, and the agent is told', async () => {
  app = await ctx.restart({ GHOSTDEV_FILES_READONLY: 'true' });
  assert.strictEqual((await app.get('/drops')).enabled, false);
  refused(await begin({ ws: one.id }, [['x', buf('x')]]), 403, 'files.readOnly');
  assert.strictEqual((await cli(one, ['request', 'anything'])).code, 5);
});

test('a session on another machine: the file travels there', async () => {
  const home = await createMachine('laptop'), far = await createMachine('server');
  try {
    const { id: m } = await pairMachines(home, far);
    far.box.repo('demo');
    const project = (await far.post('/projects/add', { path: 'demo' })).json;
    const ws = (await far.post('/workspaces/create', { projectId: project.id, name: 'there', agent: 'fake' })).json;
    const ready = await waitFor(async () => (await far.get('/workspaces')).find((w) => w.id === ws.id && w.status === 'ready'), { what: 'the workspace' });
    const data = 'x'.repeat(700000);
    const { id } = (await home.on(m, 'POST', '/drops/begin', { s: ready.sessions[0], items: [{ path: 'far.txt', size: data.length }] })).json;
    assert.strictEqual((await home.on(m, 'PUT', `/drops/chunk?id=${id}&n=0&at=0`, data)).json.have, data.length);
    const done = await home.on(m, 'POST', '/drops/finish', { id });
    assert.strictEqual(done.status, 200, done.text);
    assert.strictEqual(done.json.files[0].path, P.join(fs.realpathSync(ready.path), '.ghostdev', 'inbox', 'far.txt'));
    assert.strictEqual(fs.readFileSync(done.json.files[0].path, 'utf8'), data);
    assert.ok(done.json.files[0].path.startsWith(far.box.tmp));
  } finally { await home.close(); await far.close(); }
});
