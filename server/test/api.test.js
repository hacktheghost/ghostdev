'use strict';
// Boots the server on a random port against a temp FILES_ROOT. tmux tests run on a private
// tmux server (own TMUX_TMPDIR), so they never see or touch real sessions.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { createServer, classifyPane, isClaudeArgv, isBlockedAddress, VERSION } = require('../index.js');
const { tmuxSocketArgs } = require('../lib/config');
const { WIN, assertMode, needsSymlinks, rmTree } = require('./helpers/platform');

const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdtest-'));
const root = P.join(tmp, 'root');
const outside = P.join(tmp, 'outside');
const tmuxDir = P.join(tmp, 't');
for (const d of [root, outside, tmuxDir]) fs.mkdirSync(d);
fs.writeFileSync(P.join(outside, 'secret'), 'TOP SECRET');

const env = Object.assign({}, process.env, {
  GHOSTDEV_FILES_ROOT: root, GHOSTDEV_MAX_UPLOAD_MB: '1', GHOSTDEV_SHOW_PUBLIC_IP: 'false',
  GHOSTDEV_NODE_LABEL: 'testnode', TMUX_TMPDIR: tmuxDir, GHOSTDEV_LOGIN_PATH: 'false'
});
delete env.TMUX;
delete env.GHOSTDEV_TMUX_SOCKET;
delete env.GHOSTDEV_TMUX_USER;
delete env.GHOSTDEV_HOST_STATS_MODULE;
delete env.GHOSTDEV_PROXMOX_ENABLED;

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const servers = [];
async function boot(extraEnv = {}, options = {}) {
  const stateDir = P.join(tmp, `state-${servers.length}`); // one per server
  const server = createServer(Object.assign({ env: Object.assign({}, env, { GHOSTDEV_STATE_DIR: stateDir }, extraEnv) }, options));
  servers.push(server);
  return listen(server);
}

// A browser keeps its connection: the server then reads a body it has refused to the end and
// the answer arrives. The requests of these tests ask for the connection to be closed after
// the answer (agent: false), and a server that closes on a body it has not read resets the
// connection; on Windows the client then loses the answer too (ECONNRESET). `keep` is for
// the requests whose body the server refuses before reading it.
const browser = new http.Agent({ keepAlive: true, maxSockets: 1 });

function request(port, method, path, { body, headers = {}, raw, keep = false } = {}) {
  return new Promise((resolve, reject) => {
    const h = Object.assign(method === 'GET' || method === 'HEAD' ? {} : { 'X-Ghostdev': '1' }, headers);
    const payload = raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : null;
    if (payload !== null && !h['Transfer-Encoding']) h['Content-Length'] = Buffer.byteLength(payload);
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h, agent: keep ? browser : false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString(), json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

let port;
const api = (method, path, opts) => request(port, method, path, opts);
const post = (path, body) => api('POST', path, { body });
const at = (...p) => P.join(root, ...p);
const q = encodeURIComponent;
const parts = () => fs.readdirSync(root).filter((n) => n.includes('ghostdev-part'));

test.before(async () => { port = await boot(); });
test.after(async () => {
  browser.destroy();
  for (const s of servers) {
    s.close();
    s.closeAllConnections();
    if (s.app) await s.app.stop(); // its last writes, before the folder they go to is removed
    if (s.config && s.config.tmuxSocket) {
      try { execFileSync('tmux', [...tmuxSocketArgs(s.config.tmuxSocket), 'kill-server'], { env, stdio: 'ignore' }); } catch (e) { /* none */ }
    }
  }
  try { execFileSync('tmux', ['kill-server'], { env, stdio: 'ignore' }); } catch (e) { /* none */ }
  await rmTree(tmp);
});

test('healthz and stats', async () => {
  const expectedSocket = servers[0].config.tmuxSocketName;
  assert.match(expectedSocket, /^gd-[0-9a-f]{12}$/);
  assert.deepStrictEqual((await api('GET', '/healthz')).json, { ok: true, version: VERSION, tmuxSocket: expectedSocket });
  const s = (await api('GET', '/stats')).json;
  assert.strictEqual(s.label, 'testnode');
  assert.strictEqual(s.version, VERSION);
  assert.strictEqual(s.tmuxSocket, expectedSocket);
  assert.strictEqual(s.touchScroll, false); // this HOME has no tmux.conf
  assert.strictEqual(s.filesRw, true);
  // Windows has no load average: the field is left out there (lib/stats.js).
  if (WIN) assert.strictEqual(s.ct.load, undefined);
  else assert.strictEqual(s.ct.load.length, 3);
  assert.ok(s.ct.uptime > 0 && s.ct.disk.total > 0 && s.ct.mem.total > 0);
  assert.ok(!('host' in s) && !('public' in s.ips) && 'claudeVersion' in s && 'antigravityVersion' in s);
});

test('shells lists ids and names, never paths', async () => {
  const r = (await api('GET', '/shells')).json;
  assert.ok(r.shells.length > 0 && r.shells.some((s) => s.id === r.default));
  for (const s of r.shells) assert.deepStrictEqual(Object.keys(s), ['id', 'name']);
});

test('CSRF header, cross-site and method checks', async () => {
  for (const path of ['/fs/mkdir', '/sessions/kill', '/fs/delete']) {
    const r = await api('POST', path, { body: {}, headers: { 'X-Ghostdev': '0' } });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.json.error, 'missing X-Ghostdev header');
  }
  assert.strictEqual((await api('PUT', '/fs/upload?name=x', { raw: 'x', headers: { 'X-Ghostdev': '' } })).status, 403);
  assert.strictEqual((await api('GET', '/sessions', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.strictEqual((await api('GET', '/healthz', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  assert.strictEqual((await api('GET', '/fs/delete')).status, 405);
  assert.strictEqual((await api('GET', '/sessions/kill?s=x')).status, 405);
  assert.strictEqual((await post('/sessions', {})).status, 405);
  assert.strictEqual((await api('GET', '/kill?s=x')).status, 404);
  assert.strictEqual((await api('GET', '/__proto__')).status, 404);
  assert.strictEqual(fs.existsSync(at('x')), false);
});

test('JSON body limits and errors', async () => {
  assert.strictEqual((await api('POST', '/fs/mkdir', { raw: '{nope' })).status, 400);
  assert.strictEqual((await api('POST', '/fs/mkdir', { raw: 'null' })).status, 400);
  assert.strictEqual((await api('POST', '/fs/mkdir', { body: { path: '', name: 'x'.repeat(70000) }, keep: true })).status, 413);
  const chunked = await api('POST', '/fs/mkdir', { raw: 'x'.repeat(70000), headers: { 'Transfer-Encoding': 'chunked' }, keep: true });
  assert.strictEqual(chunked.status, 413);
  assert.strictEqual((await api('POST', '/fs/save', { body: { path: 'big', content: 'a'.repeat(9 << 20) }, keep: true })).status, 413);
});

test('create, save, mkdir, rename, move, delete and 409s', async () => {
  assert.strictEqual((await post('/fs/mkdir', { path: '', name: 'd1' })).status, 200);
  assert.strictEqual((await post('/fs/mkdir', { path: '', name: 'd1' })).status, 409);
  assert.strictEqual((await post('/fs/create', { path: 'd1', name: 'a.txt' })).status, 200);
  assert.strictEqual((await post('/fs/create', { path: 'd1', name: 'a.txt' })).status, 409);
  const text = 'ñandú 👻 '.repeat(20000); // multibyte across chunk boundaries
  assert.strictEqual((await post('/fs/save', { path: 'd1/a.txt', content: text })).status, 200);
  assert.strictEqual(fs.readFileSync(at('d1/a.txt'), 'utf8'), text);
  fs.chmodSync(at('d1/a.txt'), 0o755);
  await post('/fs/save', { path: 'd1/a.txt', content: 'v2' });
  assertMode(at('d1/a.txt'), 0o755);
  await post('/fs/create', { path: 'd1', name: 'b.txt' });
  assert.strictEqual((await post('/fs/rename', { path: 'd1/a.txt', to: 'b.txt' })).status, 409);
  assert.strictEqual((await post('/fs/rename', { path: 'd1/a.txt', to: 'c.txt' })).status, 200);
  assert.strictEqual((await post('/fs/rename', { path: 'd1/c.txt', to: '../up' })).status, 400);
  await post('/fs/mkdir', { path: '', name: 'd2' });
  assert.strictEqual((await post('/fs/move', { path: 'd1/c.txt', toDir: 'd2' })).status, 200);
  await post('/fs/create', { path: 'd1', name: 'c.txt' });
  assert.strictEqual((await post('/fs/move', { path: 'd1/c.txt', toDir: 'd2' })).status, 409);
  assert.strictEqual((await post('/fs/move', { path: 'd2', toDir: 'd2' })).status, 400);
  const list = (await api('GET', '/fs/list?path=')).json;
  assert.ok(list.atRoot && list.rw && list.root === fs.realpathSync(root));
  assert.strictEqual(list.entries[0].type, 'dir');
  assert.strictEqual((await post('/fs/delete', { path: 'd2' })).status, 200);
  assert.strictEqual(fs.existsSync(at('d2')), false);
  assert.strictEqual((await post('/fs/delete', { path: 'd2' })).status, 404);
  for (const path of ['', '/', '.', '..', 'd1/..']) assert.strictEqual((await post('/fs/delete', { path })).status, 400);
  assert.ok(fs.existsSync(root));
  assert.deepStrictEqual(parts(), []);
});

test('traversal stays inside the root', async () => {
  for (const p of ['../outside/secret', '..%2Foutside%2Fsecret', '%2e%2e/outside/secret', q(P.join(outside, 'secret')), '....//outside/secret']) {
    const r = await api('GET', '/fs/read?path=' + p);
    assert.notStrictEqual(r.status, 200, p);
    assert.ok(!r.text.includes('TOP SECRET'));
  }
  assert.strictEqual((await api('GET', '/fs/read?path=a%00b')).status, 400);
  const up = await api('PUT', `/fs/upload?path=${q('../outside')}&name=x`, { raw: 'x' });
  assert.notStrictEqual(up.status, 200);
  assert.strictEqual((await api('PUT', '/fs/upload?path=&name=' + q('../x'), { raw: 'x' })).status, 400);
  await post('/fs/save', { path: '../../escaped', content: 'x' }); // clamps to the root
  assert.ok(fs.existsSync(at('escaped')) && !fs.existsSync(P.join(tmp, 'escaped')));
});

test('symlinks pointing outside cannot be followed', { skip: needsSymlinks() }, async () => {
  fs.symlinkSync(outside, at('out'));
  fs.symlinkSync(P.join(outside, 'secret'), at('outfile'));
  fs.symlinkSync(P.join(outside, 'nope'), at('dangling'));
  const list = (await api('GET', '/fs/list?path=')).json.entries;
  for (const name of ['out', 'outfile', 'dangling']) assert.strictEqual(list.find((e) => e.name === name).link, true);
  assert.strictEqual(list.find((e) => e.name === 'out').type, 'file');
  assert.strictEqual((await api('GET', '/fs/list?path=out')).status, 403);
  for (const p of ['out/secret', 'outfile', 'dangling']) assert.strictEqual((await api('GET', '/fs/read?path=' + p)).status, 403, p);
  for (const path of ['outfile', 'dangling', 'out/secret', 'out/new', 'out/a/b']) {
    assert.strictEqual((await post('/fs/save', { path, content: 'pwned' })).status, 403, path);
  }
  assert.strictEqual((await api('PUT', '/fs/upload?path=out&name=n', { raw: 'x' })).status, 403);
  assert.strictEqual((await post('/fs/create', { path: 'out', name: 'n' })).status, 403);
  assert.strictEqual((await post('/fs/delete', { path: 'out/secret' })).status, 403);
  assert.strictEqual((await post('/fs/rename', { path: 'out/secret', to: 'z' })).status, 403);
  assert.strictEqual((await post('/fs/move', { path: 'out/secret', toDir: '' })).status, 403);
  await post('/fs/create', { path: '', name: 'm' });
  assert.strictEqual((await post('/fs/move', { path: 'm', toDir: 'out' })).status, 403);
  assert.strictEqual((await post('/fs/fetch-url', { path: 'out', url: 'http://example.invalid/' })).status, 403);
  // create over a dangling link must not create the target
  assert.strictEqual((await post('/fs/create', { path: '', name: 'dangling' })).status, 409);
  // upload over a link: suffix without overwrite, replace the link itself with overwrite
  assert.strictEqual((await api('PUT', '/fs/upload?path=&name=dangling', { raw: 'x' })).json.name, 'dangling-1');
  assert.strictEqual((await api('PUT', '/fs/upload?path=&name=outfile&overwrite=1', { raw: 'mine' })).status, 200);
  assert.strictEqual(fs.lstatSync(at('outfile')).isSymbolicLink(), false);
  // recursive delete removes links without traversing them
  fs.mkdirSync(at('holder'));
  fs.symlinkSync(outside, at('holder/inner'));
  assert.strictEqual((await post('/fs/delete', { path: 'holder' })).status, 200);
  assert.strictEqual((await post('/fs/delete', { path: 'out' })).status, 200);
  assert.strictEqual(fs.readFileSync(P.join(outside, 'secret'), 'utf8'), 'TOP SECRET');
  assert.deepStrictEqual(fs.readdirSync(outside), ['secret']);
});

test('streaming upload: collisions, overwrite, size limit, abort', async () => {
  const put = (name, raw, extra = '', headers) => api('PUT', `/fs/upload?path=&name=${q(name)}${extra}`, { raw, headers });
  const data = Buffer.alloc(700 * 1024, 7);
  assert.deepStrictEqual((await put('u.bin', data)).json, { ok: true, name: 'u.bin', size: data.length });
  assert.ok(fs.readFileSync(at('u.bin')).equals(data));
  assert.strictEqual((await put('u.bin', 'two')).json.name, 'u-1.bin');
  assert.strictEqual((await put('u.bin', 'three')).json.name, 'u-2.bin');
  assert.strictEqual((await put('u.bin', 'new', '&overwrite=1')).json.name, 'u.bin');
  assert.strictEqual(fs.readFileSync(at('u.bin'), 'utf8'), 'new');
  const big = Buffer.alloc(1024 * 1024 + 1);
  const refused = (name, raw, headers) => api('PUT', `/fs/upload?path=&name=${q(name)}`, { raw, headers, keep: true });
  assert.strictEqual((await refused('big', big)).status, 413);
  assert.strictEqual((await refused('big', big, { 'Transfer-Encoding': 'chunked' })).status, 413);
  await new Promise((done) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: '/fs/upload?path=&name=cut', headers: { 'X-Ghostdev': '1', 'Content-Length': 5000 }, agent: false });
    req.on('error', () => {});
    req.write('partial');
    setTimeout(() => { req.destroy(); setTimeout(done, 200); }, 100);
  });
  assert.ok(!fs.existsSync(at('big')) && !fs.existsSync(at('cut')));
  assert.deepStrictEqual(parts(), []);
});

test('read: content-type hardening, download name, Range', async () => {
  // A name that needs both forms of the download header. Windows allows no quote in a name.
  const odd = WIN ? "ñ 'q'.txt" : 'ñ "q".txt';
  for (const n of ['x.html', 'x.svg', 'x.png', 'x.bin', 'x.js', odd]) fs.writeFileSync(at(n), '0123456789');
  const get = (n, extra = '', headers) => api('GET', `/fs/read?path=${q(n)}${extra}`, { headers });
  const type = async (n) => (await get(n)).headers['content-type'];
  assert.strictEqual(await type('x.html'), 'text/plain; charset=utf-8');
  assert.strictEqual(await type('x.js'), 'text/plain; charset=utf-8');
  assert.strictEqual(await type('x.png'), 'image/png');
  assert.strictEqual(await type('x.bin'), 'application/octet-stream');
  const svg = await get('x.svg');
  assert.strictEqual(svg.headers['content-type'], 'image/svg+xml');
  assert.match(svg.headers['content-security-policy'], /^sandbox; default-src 'none'/);
  assert.strictEqual(svg.headers['x-content-type-options'], 'nosniff');
  const dl = await get(odd, '&dl=1');
  assert.match(dl.headers['content-disposition'], WIN ? /filename="_ 'q'\.txt"; filename\*=UTF-8''%C3%B1%20%27q%27\.txt/
    : /filename="_ _q_\.txt"; filename\*=UTF-8''%C3%B1%20%22q%22\.txt/);
  const range = async (v) => get('x.bin', '', { Range: v });
  let r = await range('bytes=2-4');
  assert.deepStrictEqual([r.status, r.text, r.headers['content-range']], [206, '234', 'bytes 2-4/10']);
  assert.strictEqual((await range('bytes=7-')).text, '789');
  assert.strictEqual((await range('bytes=-3')).text, '789');
  assert.strictEqual((await range('bytes=5-999')).text, '56789');
  r = await range('bytes=10-');
  assert.deepStrictEqual([r.status, r.headers['content-range']], [416, 'bytes */10']);
  assert.strictEqual((await range('bytes=0-1,3-4')).status, 200);
  assert.strictEqual((await api('HEAD', '/fs/read?path=x.bin')).headers['content-length'], '10');
  assert.strictEqual((await get('d1')).status, 400);
  assert.strictEqual((await get('missing')).status, 404);
  if (!WIN) { // no named pipes in a folder there
    execFileSync('mkfifo', [at('fifo')]);
    assert.strictEqual((await get('fifo')).status, 400);
  }
});

test('read-only and disabled modes', async () => {
  const ro = await boot({ GHOSTDEV_FILES_READONLY: 'true' });
  assert.strictEqual((await request(ro, 'POST', '/fs/mkdir', { body: { path: '', name: 'no' } })).status, 403);
  assert.strictEqual((await request(ro, 'PUT', '/fs/upload?path=&name=no', { raw: 'x' })).status, 403);
  assert.strictEqual((await request(ro, 'GET', '/fs/list')).json.rw, false);
  const off = await boot({ GHOSTDEV_FILES_ENABLED: 'false' });
  assert.strictEqual((await request(off, 'GET', '/fs/list')).status, 403);
  const nofetch = await boot({ GHOSTDEV_FETCH_URL: 'false' });
  assert.strictEqual((await request(nofetch, 'POST', '/fs/fetch-url', { body: { path: '', url: 'http://192.0.2.1/' } })).status, 403);
});

test('fetch-url: SSRF refusal', async () => {
  for (const a of ['127.0.0.1', '127.9.9.9', '0.0.0.0', '169.254.169.254', '::1', '::', 'fe80::1', '::ffff:127.0.0.1']) assert.ok(isBlockedAddress(a), a);
  // SEC-22: metadata services outside the link-local range.
  for (const a of ['fd00:ec2::254', 'fd00:ec2:0:0:0:0:0:254', '100.100.100.200', '::ffff:100.100.100.200', '192.0.0.192']) assert.ok(isBlockedAddress(a), a);
  for (const a of ['10.1.2.3', '192.168.1.1', '172.16.0.9', '1.1.1.1', '2606:4700::1111', 'fd00:ec2::253', '100.100.100.201']) assert.ok(!isBlockedAddress(a), a);
  const urls = ['http://127.0.0.1:1/', 'http://localhost:1/', 'http://2130706433/', 'http://[::1]:1/', 'http://[::ffff:127.0.0.1]/', 'http://0/', 'http://169.254.169.254/'];
  for (const url of urls) {
    const r = await post('/fs/fetch-url', { path: '', url });
    assert.strictEqual(r.status, 400, url);
    assert.match(r.json.error, /address not allowed/, url);
  }
  assert.strictEqual((await post('/fs/fetch-url', { path: '', url: 'file:///etc/passwd' })).status, 400);
});

test('fetch-url: download, redirect re-check, truncated transfer', async () => {
  const remote = http.createServer((req, res) => {
    if (req.url === '/redir') return res.writeHead(302, { Location: '/f.txt' }).end();
    if (req.url === '/evil') return res.writeHead(302, { Location: 'http://169.254.169.254/' }).end();
    if (req.url === '/cut') { res.writeHead(200, { 'Content-Length': 100 }); res.write('abc'); return setTimeout(() => res.destroy(), 50); }
    if (req.url === '/cd') return res.writeHead(200, { 'Content-Disposition': 'attachment; filename="../../evil name"' }).end('cd');
    res.end('remote body');
  });
  servers.push(remote);
  const rp = await listen(remote);
  // test policy: allow the local test server, keep everything else blocked
  const p = await boot({}, { isBlockedAddress: (a) => a !== '127.0.0.1' && isBlockedAddress(a) });
  const fetchUrl = (path) => request(p, 'POST', '/fs/fetch-url', { body: { path: '', url: `http://127.0.0.1:${rp}${path}` } });
  assert.deepStrictEqual((await fetchUrl('/redir')).json, { ok: true, name: 'f.txt', size: 11 });
  assert.strictEqual((await fetchUrl('/f.txt')).json.name, 'f-1.txt');
  assert.strictEqual((await fetchUrl('/cd')).json.name, 'evil name');
  assert.match((await fetchUrl('/evil')).json.error, /address not allowed/);
  assert.strictEqual((await fetchUrl('/cut')).status, 400);
  assert.ok(!fs.existsSync(at('cut')));
  assert.deepStrictEqual(parts(), []);
});

test('host stats provider module', async () => {
  const good = P.join(tmp, 'good.js'), bad = P.join(tmp, 'bad.js');
  fs.writeFileSync(good, "let n=0; exports.hostStats = async () => ({cpu:++n, mem:{used:1,total:2}, disk:{used:3,total:4}, node:'h', ip:'10.0.0.9'});");
  fs.writeFileSync(bad, "exports.hostStats = async () => { throw new Error('boom'); };");
  const g = await boot({ GHOSTDEV_HOST_STATS_MODULE: good });
  const s = (await request(g, 'GET', '/stats')).json;
  assert.deepStrictEqual(s.host, { cpu: 1, mem: { used: 1, total: 2 }, disk: { used: 3, total: 4 }, node: 'h' });
  assert.strictEqual(s.ips.host, '10.0.0.9');
  assert.strictEqual((await request(g, 'GET', '/stats')).json.host.cpu, 1); // cached
  for (const mod of [bad, P.join(tmp, 'missing.js')]) {
    const b = await boot({ GHOSTDEV_HOST_STATS_MODULE: mod });
    const r = (await request(b, 'GET', '/stats')).json;
    assert.deepStrictEqual(r.host, { error: true });
    assert.ok(!('host' in r.ips));
  }
});

test('Claude process and screen detection', () => {
  assert.ok(isClaudeArgv(['claude', '--resume']));
  assert.ok(isClaudeArgv(['/usr/bin/node', '--no-warnings', '/x/node_modules/@anthropic-ai/claude-code/cli.js']));
  assert.ok(isClaudeArgv(['node', '/usr/local/bin/claude']));
  assert.ok(!isClaudeArgv(['node', 'server.js']));
  assert.ok(!isClaudeArgv(['vim', 'claude']));
  const rule = '─'.repeat(60);
  const box = (above, prompt, footer) => [above, rule, prompt, rule, '  [Model] │ dir', footer].join('\n');
  const idle = '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents';
  const working = '  ⏸ manual mode on · esc to interrupt · ← for agents';
  assert.strictEqual(classifyPane(box('', '❯ Try "refactor <filepath>"', idle)), 'input');
  assert.strictEqual(classifyPane(box('● said "esc to interrupt" and Do you want to proceed?', '❯ ', idle)), 'input');
  assert.strictEqual(classifyPane(box('✶ Crystallizing…', '❯ ', working)), 'busy');
  assert.strictEqual(classifyPane(box('* Burrowing… (4m 8s · ↓ 21.6k tokens)      Jump to bottom (ctrl+end) ↓', '❯ ', idle)), 'busy');
  assert.strictEqual(classifyPane(box('✢ Metamorphosing… (2m 59s · ↓ 8.3k tokens)\n  ⎿  Tip: Use /btw', '❯ ', idle)), 'busy');
  assert.strictEqual(classifyPane(box('✻ Waiting for 3 background agents to finish', '❯ ', idle)), 'busy');
  assert.strictEqual(classifyPane(box('✻ Cooked for 1m 2s', '❯ ', idle)), 'input');
  assert.strictEqual(classifyPane(box('', '❯ ', working) + '\n  ◯ agent\n'.repeat(12)), 'busy');
  const perms = [rule, ' Bash command', ' touch probe.txt', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' tab to amend · esc to cancel'].join('\n');
  assert.strictEqual(classifyPane(perms + '\n\n\n'), 'perms');
  assert.strictEqual(classifyPane([rule, ' Trust this folder?', '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' enter to confirm · esc to cancel'].join('\n')), 'perms');
  assert.strictEqual(classifyPane('  Select model\n  ❯ 5.  Haiku\n  ↑/↓ to navigate · enter to save · esc to cancel'), 'input');
});

let hasTmux = true;
try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch (e) { hasTmux = false; }

test('tmux sessions: list, peek, send, rename, kill', { skip: !hasTmux && 'tmux not available' }, async (t) => {
  const sockArgs = tmuxSocketArgs(servers[0].config.tmuxSocket);
  const tm = (...args) => execFileSync('tmux', [...sockArgs, ...args], { env, encoding: 'utf8' });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Sessions made with tmux itself, behind the server's back, show up once its caches expire:
  // the tmux listing is kept for 1 s and the annotated snapshot built from it for another 0.3 s,
  // so a fixed 1.1 s wait was sometimes too short (docs/qa/flaky-tests.md). Ask until it is there.
  const seen = async (accept) => {
    for (let waited = 0; ; waited += 100) {
      const sessions = (await api('GET', '/sessions')).json;
      if (accept(sessions) || waited >= 10000) return sessions;
      await sleep(100);
    }
  };
  const find = async (name, accept = () => true) => {
    const wanted = (sessions) => sessions.find((s) => s.name === name && accept(s));
    return wanted(await seen(wanted)) || (await seen(() => true)).find((s) => s.name === name);
  };

  await t.test('no tmux server means an empty list', async () => {
    assert.deepStrictEqual((await api('GET', '/sessions')).json, []);
    assert.strictEqual((await api('GET', '/sessions/peek?s=nothing')).status, 404);
    assert.strictEqual((await post('/sessions/send', { s: 'nothing', text: 'x' })).status, 404);
  });

  const sh = 'bash --norc --noprofile';
  tm('new-session', '-d', '-s', 'gdtest-be-a-1', '-c', root, sh);
  tm('new-session', '-d', '-s', 'gdtest-be-b', '-c', root, 'cat');

  await t.test('list and exact-match targets', async () => {
    const s = await find('gdtest-be-a-1');
    assert.strictEqual(s.claude, 'shell');
    assert.strictEqual(s.cwd, fs.realpathSync(root));
    assert.strictEqual(s.cmd, 'bash');
    assert.strictEqual(s.windows, 1);
    assert.strictEqual(s.attached, false);
    assert.ok(s.created > 1e9 && s.activity > 1e9 && s.since > 1e12);
    // "gdtest-be-a" must not prefix-match "gdtest-be-a-1"
    for (const [path, body] of [['/sessions/kill', {}], ['/sessions/send', { text: 'x' }], ['/sessions/rename', { to: 'zz' }]]) {
      assert.strictEqual((await post(path, Object.assign({ s: 'gdtest-be-a' }, body))).status, 404, path);
    }
    assert.strictEqual((await api('GET', '/sessions/peek?s=gdtest-be-a')).status, 404);
  });

  await t.test('send and peek', async () => {
    // `cat` answers each line some time after the terminal echoed it: wait for the answer before
    // typing the next line, or the next line's echo lands in front of it.
    const shown = async (accept, query = '&lines=10') => {
      for (let waited = 0; ; waited += 50) {
        const peek = (await api('GET', `/sessions/peek?s=gdtest-be-b${query}`)).json;
        if (accept(peek.text) || waited >= 10000) return peek;
        await sleep(50);
      }
    };
    const typed = [];
    for (const text of ['-l ; $(x) ñ ❯;', 'tail\\;']) {
      assert.strictEqual((await post('/sessions/send', { s: 'gdtest-be-b', text, enter: true })).status, 200);
      typed.push(text, text);
      await shown((screen) => screen === typed.join('\n'));
    }
    const peek = await shown(() => true);
    assert.strictEqual(peek.name, 'gdtest-be-b');
    assert.strictEqual(peek.text, ['-l ; $(x) ñ ❯;', '-l ; $(x) ñ ❯;', 'tail\\;', 'tail\\;'].join('\n'));
    assert.strictEqual((await api('GET', '/sessions/peek?s=gdtest-be-b&lines=1')).json.text, 'tail\\;');
    tm('copy-mode', '-t', '=gdtest-be-b:');
    await post('/sessions/send', { s: 'gdtest-be-b', text: 'after', keys: ['Enter'] });
    assert.match((await shown((screen) => /after\nafter$/.test(screen), '')).text, /after\nafter$/);
  });

  await t.test('rejects keys outside the allowlist and bad input', async () => {
    for (const body of [{ keys: ['F1'] }, { keys: ['C-x'] }, { keys: ['Enter', 'kill-server'] }, { keys: 'Enter' }, { text: 5 }, { text: 'x'.repeat(4097) }]) {
      assert.strictEqual((await post('/sessions/send', Object.assign({ s: 'gdtest-be-b' }, body))).status, 400, JSON.stringify(body).slice(0, 60));
    }
    for (const s of ['-x', 'a:b', '=a', '', 'a b', 'x'.repeat(42)]) assert.strictEqual((await post('/sessions/kill', { s })).status, 400, s);
  });

  await t.test('a process named claude is detected below a shell', async () => {
    const bin = P.join(tmp, 'claude');
    fs.symlinkSync(execFileSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).trim(), bin);
    tm('new-session', '-d', '-s', 'gdtest-be-c', `bash -c '${bin} 30; true'`);
    assert.notStrictEqual((await find('gdtest-be-c', (s) => s.claude !== 'shell')).claude, 'shell');
  });

  await t.test('rename and kill', async () => {
    const before = await find('gdtest-be-a-1');
    assert.strictEqual((await post('/sessions/rename', { s: 'gdtest-be-a-1', to: 'gdtest-be-b' })).status, 409);
    assert.deepStrictEqual((await post('/sessions/rename', { s: 'gdtest-be-a-1', to: 'gdtest-be-d.1' })).json, { ok: true, name: 'gdtest-be-d_1' });
    assert.strictEqual((await find('gdtest-be-d_1')).since, before.since);
    assert.deepStrictEqual((await post('/sessions/kill', { s: 'gdtest-be-d_1' })).json, { ok: true });
    assert.ok(!(await api('GET', '/sessions')).json.some((s) => s.name === 'gdtest-be-d_1'));
    for (const s of ['gdtest-be-b', 'gdtest-be-c']) assert.strictEqual((await post('/sessions/kill', { s })).status, 200);
    assert.deepStrictEqual(await seen((sessions) => !sessions.length), []);
  });
});
