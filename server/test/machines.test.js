'use strict';
// Several machines, end to end: real servers, each with a home, state and terminals of its own.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const P = require('path');
const { spawn } = require('child_process');
const auth = require('../lib/auth');
const ws = require('../modules/relay/ws');
const { whichSync } = require('../lib/exec');
const { waitFor } = require('./helpers/server-harness');
const { needsTmux, assertMode, HOST_BACKEND } = require('./helpers/platform');
const { listen } = require('./helpers/ports');
const { createPlug, createNginx, createMachine, pairMachines } = require('./helpers/machines-stack');

const open = [];
const later = (thing) => { open.push(thing); return thing; };
test.afterEach(async () => { for (const thing of open.splice(0).reverse()) await thing.close(); });
const machine = async (name, options) => later(await createMachine(name, options));
const raw = (m, method, path, options) => m.app.api(method, path, options);
const vaultOf = (m) => P.join(m.box.env.GHOSTDEV_STATE_DIR, 'machines', 'machines.json');

test('off until somebody is let in: nothing below /peer answers, no upgrade listener, nothing written', async () => {
  const a = await machine('laptop');
  const unknown = await a.api('GET', '/no-such-route');
  for (const [method, path] of [['GET', '/peer/hello'], ['GET', '/peer/call?call=/sessions'], ['POST', '/peer/pair'], ['POST', '/peer/leave'], ['GET', '/machines/call?machine=m00000000&call=/sessions'], ['POST', '/machines/ticket']]) {
    const res = await a.api(method, path, method === 'POST' ? { body: {} } : {});
    assert.deepStrictEqual([res.status, res.json], [404, unknown.json], path);
    assert.strictEqual(res.headers['x-ghostdev-peer'], undefined, path);
  }
  assert.strictEqual(a.app.server.listenerCount('upgrade'), 0);
  const view = await a.get('/machines');
  assert.deepStrictEqual([view.name, view.machines, view.allowed, view.pairing], ['laptop', [], [], null]);
  assert.ok(!fs.existsSync(vaultOf(a)));
});

test('pairing: one code, once; both sides list it; tokens stay in private files', async () => {
  const a = await machine('laptop'), b = await machine('server'), c = await machine('other');
  const { code } = (await b.post('/machines/allow')).json;
  assert.match(code, /^gd(-[0-9a-hjkmnp-tv-z]{5}){4}$/);
  const wrong = await a.post('/machines/add', { address: b.url, code: 'gd-00000-00000-00000-00000' });
  assert.deepStrictEqual([wrong.status, wrong.json.code], [409, 'machine.badCode']);
  const stream = later(a.subscribe());
  // As pasted from the other machine's screen, in capitals.
  const added = await a.post('/machines/add', { address: `${b.url}/#${code.toUpperCase()}` });
  assert.strictEqual(added.status, 200, added.text);
  assert.strictEqual(added.json.name, 'server');
  const seen = await a.state(added.json.id, 'online');
  assert.strictEqual(seen.version, (await b.get('/healthz')).version);
  assert.deepStrictEqual((await b.get('/machines')).allowed.map((g) => [g.name, g.connected]), [['laptop', true]]);
  assert.strictEqual((await b.get('/notices')).pop().code, 'machine.paired');

  const again = await c.post('/machines/add', { address: b.url, code });
  assert.deepStrictEqual([again.status, again.json.code], [409, 'machine.badCode'].map((x, i) => (i ? 'machine.noCode' : x)));

  // The tokens: in A's private file, hashed in B's, and nowhere anybody is told anything.
  const { token } = JSON.parse(fs.readFileSync(vaultOf(a), 'utf8')).machines[0];
  assert.ok(token.length >= 40);
  for (const m of [a, b]) { assertMode(vaultOf(m), 0o600); assertMode(P.dirname(vaultOf(m)), 0o700); }
  assert.ok(!fs.readFileSync(vaultOf(b), 'utf8').includes(token));
  await stream.wait('machines');
  const told = [JSON.stringify(await a.get('/machines')), JSON.stringify(await b.get('/machines')), stream.raw(), JSON.stringify(await a.get('/notices')), JSON.stringify(await b.get('/notices')),
    fs.existsSync(P.join(a.box.env.GHOSTDEV_STATE_DIR, 'state.json')) ? fs.readFileSync(P.join(a.box.env.GHOSTDEV_STATE_DIR, 'state.json'), 'utf8') : ''].join('\n');
  assert.ok(!told.includes(token) && !told.includes(JSON.parse(fs.readFileSync(vaultOf(b), 'utf8')).grants[0].hash));

  const renamed = await a.post('/machines/update', { id: added.json.id, name: '  Big\u0007 server ' });
  assert.strictEqual(renamed.json.name, 'Big server');
  assert.strictEqual((await a.post('/machines/update', { id: added.json.id, name: ' ' })).json.code, 'machine.badName');
  // The same machine again keeps its place instead of being there twice.
  const second = await pairMachines(a, b);
  assert.deepStrictEqual([second.id, second.name], [added.json.id, 'Big server']);
  assert.strictEqual((await a.get('/machines')).machines.length, 1);
  assert.strictEqual((await b.get('/machines')).allowed.length, 1);
});

test('a code runs out, dies after ten wrong ones, and leads to oneself never', async () => {
  const a = await machine('laptop'), b = await machine('server');
  const { code } = (await b.post('/machines/allow')).json;
  assert.strictEqual((await b.post('/machines/add', { address: b.url, code })).json.code, 'machine.self');
  for (let i = 0; i < 10; i++) assert.strictEqual((await a.post('/machines/add', { address: b.url, code: 'gd-00000-00000-00000-00000' })).json.code, 'machine.badCode');
  assert.strictEqual((await a.post('/machines/add', { address: b.url, code })).json.code, 'machine.noCode');
  const next = (await b.post('/machines/allow')).json;
  await b.post('/machines/allow/cancel');
  assert.strictEqual((await a.post('/machines/add', { address: b.url, code: next.code })).json.code, 'machine.noCode');
});

test('what answers instead of a ghostdev is named: nothing, a sign-in page, a plain address', async () => {
  const a = await machine('laptop');
  const page = http.createServer((req, res) => { res.writeHead(302, { location: 'https://login.example/' }); res.end(); });
  const port = await listen(page);
  later({ close: () => new Promise((r) => { page.close(r); page.closeAllConnections(); }) });
  const add = async (address, extra) => (await a.post('/machines/add', Object.assign({ address, code: 'gd-00000-00000-00000-00000' }, extra))).json;
  assert.strictEqual((await add(`http://127.0.0.1:${port}`)).code, 'machine.blocked');
  const dead = await createPlug(1);
  await dead.close();
  assert.deepStrictEqual(((e) => [e.code, e.params.reason])(await add(dead.url)), ['machine.unreachable', 'unreachable']);
  assert.strictEqual((await add('http://192.168.7.7:7680')).code, 'machine.insecure');
  for (const bad of ['', 'ftp://x', 'http://user:pw@host', 'http://']) assert.strictEqual((await add(bad)).code, 'machine.badAddress', bad);
  const { parseAddress } = require('../modules/machines');
  assert.deepStrictEqual(parseAddress('192.168.1.9:7680/#gd-1'), { address: 'http://192.168.1.9:7680', code: 'gd-1', plain: true });
  assert.deepStrictEqual(parseAddress('dev.example.com/ghost/'), { address: 'https://dev.example.com/ghost', code: '', plain: false });
});

test('the API of the other machine, and its live events', async () => {
  const a = await machine('laptop'), b = await machine('server');
  b.box.repo('shop');
  const { id } = await pairMachines(a, b);
  const stream = later(a.subscribe());
  const project = (await a.on(id, 'POST', '/projects/add', { path: 'shop' })).json;
  assert.strictEqual(project.name, 'shop');
  const ws1 = (await a.on(id, 'POST', '/workspaces/create', { projectId: project.id, name: 'Fix the till', agent: 'fake', prompt: 'exit:3' })).json;
  await waitFor(async () => (await b.get('/workspaces')).find((w) => w.id === ws1.id && w.status === 'ready'), { what: 'the workspace on the server' });
  assert.deepStrictEqual(await a.get('/workspaces'), []); // nothing of it is local
  // What needs the user there is heard here.
  const news = (type, match) => stream.wait('machine-event', (e) => e.machine === id && e.type === type && match(e.data), { timeout: 30000 });
  await news('workspace', (w) => w.id === ws1.id);
  await news('sessions', (list) => list.some((s) => s.workspaceId === ws1.id));
  await news('notice', (n) => n.workspaceId === ws1.id && n.level === 'error');
  assert.ok(stream.events.filter((e) => e.type === 'machine-event').every((e) => ['sessions', 'workspace', 'project', 'notice', 'git', 'timeline', 'chat', 'checkpoint', 'check-run', 'checks', 'harness'].includes(e.data.type)));

  const listed = await a.on(id, 'GET', '/workspaces');
  assert.deepStrictEqual(listed.json.map((w) => w.name), ['Fix the till']);
  assert.match(listed.headers['content-security-policy'], /sandbox/);
  assert.strictEqual(listed.headers['set-cookie'], undefined);
  const git = await a.on(id, 'GET', `/git/status?ws=${ws1.id}`);
  assert.strictEqual(git.status, 200, git.text);
  // Its own refusals arrive as they are.
  const bad = await a.on(id, 'POST', '/workspaces/create', { projectId: 'nope', name: 'x' });
  assert.strictEqual(bad.status, 404);
  assert.notStrictEqual(bad.json.code, 'machine.unsupported');
  // A page of another site cannot make this server ask.
  assert.strictEqual((await a.on(id, 'POST', '/workspaces/archive', { id: ws1.id }, { 'X-Ghostdev': '0' })).status, 403);
});

test('a machine leads to no other: not by any spelling, not in its events, not in its lists', async () => {
  const a = await machine('laptop'), b = await machine('server'), c = await machine('vault');
  const toC = await pairMachines(b, c);
  const toB = await pairMachines(a, b);
  const { token } = JSON.parse(fs.readFileSync(vaultOf(a), 'utf8')).machines[0];
  const inner = `machine=${toC.id}`;
  const headers = { 'x-ghostdev-machine': token };
  for (const path of ['/machines', '/machines/call', '/machines/add', '/machines/allow', '/machines/ticket', '//machines', '/./machines', '/sessions/../machines', '/Machines', '/%6dachines', '/machines/', '/sessions/%2e%2e/machines', '/peer/hello', '/peer/call',
    '/relay', '/relay/pair', '/auth/status', '/auth/logout-all', '/accounts', '/agents/save', '/agents/setup', '/agent/tasks', '/hooks/claude', '/push/key', '/fs/list', '/fs/read', '/automations', '/assistant', '/browser/status', 'machines', '', '/sessions?x', '/sessions#', '/sessions\\..\\machines']) {
    for (const method of ['GET', 'POST']) {
      const direct = await b.api(method, `/peer/call?call=${encodeURIComponent(path)}&${inner}`, { headers, body: method === 'POST' ? {} : undefined });
      assert.deepStrictEqual([direct.status, direct.json.code], [403, 'peer.notShared'], `${method} ${path}`);
    }
    if (!path.includes('?')) assert.strictEqual((await a.on(toB.id, 'GET', path)).json.code, 'machine.unsupported', path);
  }
  // C has news; B hears it, A does not.
  const atB = later(b.subscribe()), atA = later(a.subscribe());
  await atA.wait('sessions');
  await atB.wait('sessions');
  c.box.repo('hidden-in-c');
  await c.post('/projects/add', { path: 'hidden-in-c' });
  await atB.wait('machine-event', (e) => e.machine === toC.id && e.type === 'project');
  b.box.repo('seen-in-b');
  await b.post('/projects/add', { path: 'seen-in-b' });
  await atA.wait('machine-event', (e) => e.type === 'project' && e.data.name === 'seen-in-b');
  assert.ok(!atA.raw().includes('hidden-in-c') && !atA.raw().includes(toC.id));
  // The token opens only /peer: it is no sign-in, and no other machine takes it.
  assert.strictEqual((await c.api('GET', '/peer/hello', { headers })).status, 401);
  assert.strictEqual((await b.api('GET', '/peer/hello', { headers: { 'x-ghostdev-machine': 'x'.repeat(43) } })).status, 401);
  assert.strictEqual((await b.api('GET', '/peer/call?call=/sessions')).status, 401);
});

test('taking the access away ends it at once, from either side', async () => {
  const a = await machine('laptop'), b = await machine('server');
  const first = await pairMachines(a, b);
  const { token } = JSON.parse(fs.readFileSync(vaultOf(a), 'utf8')).machines[0];
  const headers = { 'x-ghostdev-machine': token };
  const held = later(b.app.subscribe('/api/peer/call?call=/events'));
  await waitFor(() => held.status(), { what: 'an answer' });
  assert.strictEqual(held.status(), 401); // no token, no stream
  const direct = http.get({ host: '127.0.0.1', port: b.port, path: '/api/peer/call?call=/events', headers, agent: false });
  const res = await new Promise((r) => { direct.on('response', r); });
  let ended = false;
  res.on('error', () => {}).on('close', () => { ended = true; }).resume();
  direct.on('error', () => {});
  // B takes it back.
  const [grant] = (await b.get('/machines')).allowed;
  assert.strictEqual((await b.post('/machines/revoke', { id: grant.id })).status, 200);
  await waitFor(() => ended, { what: 'the open stream to end', timeout: 2000 });
  assert.strictEqual((await b.api('GET', '/peer/hello', { headers })).status, 404); // nobody is left: off again
  assert.strictEqual(b.app.server.listenerCount('upgrade'), 0);
  const refused = await a.state(first.id, 'refused');
  assert.strictEqual(refused.reason, 'closed');
  assert.strictEqual((await a.on(first.id, 'GET', '/sessions')).json.code, 'machine.offline');
  // Paired again, and A lets go: B hears it.
  await pairMachines(a, b);
  const removed = await a.post('/machines/remove', { id: first.id });
  assert.deepStrictEqual(removed.json, { ok: true, told: true });
  await waitFor(async () => (await b.get('/machines')).allowed.length === 0, { what: 'the grant to go' });
  assert.deepStrictEqual((await a.get('/machines')).machines, []);
  assert.strictEqual((await a.on(first.id, 'GET', '/sessions')).status, 404);
  assert.strictEqual(a.app.server.listenerCount('upgrade'), 0);
  assert.ok(!fs.readFileSync(vaultOf(a), 'utf8').includes(token));
});

test('a machine that is cut off or hangs is said to be so, costs nothing, and comes back', async () => {
  const a = await machine('laptop'), b = await machine('server');
  const plug = later(await createPlug(b.port));
  // Behind the plug the gateway of B is asked under another port than its own.
  const front = later(await createNginxLike(b, plug));
  const { id } = await pairMachines(a, b, { address: front.url });
  front.cut();
  const off = await a.state(id, 'offline');
  assert.strictEqual(off.reason, 'unreachable');
  const began = Date.now();
  for (let i = 0; i < 20; i++) assert.strictEqual((await a.on(id, 'GET', '/sessions')).json.code, 'machine.offline');
  assert.strictEqual((await a.api('GET', '/sessions')).status, 200);
  assert.ok(Date.now() - began < 1500, `took ${Date.now() - began} ms`);
  front.mend();
  await a.state(id, 'online', { timeout: 30000 });
  // It hangs: connections stay, nothing comes.
  front.freeze();
  const stuck = Array.from({ length: 10 }, () => a.on(id, 'GET', '/sessions'));
  const t0 = Date.now();
  await a.get('/sessions');
  await a.get('/workspaces');
  assert.ok(Date.now() - t0 < 1500, 'this machine answers while the other hangs');
  front.cut();
  for (const res of await Promise.all(stuck)) assert.strictEqual(res.json.code, 'machine.offline');
});
// The network of B as A sees it. The gateway only answers to its own port, so a proxy that
// rewrites Host stands before it, as scripts/ui-tty-proxy.mjs does.
async function createNginxLike(b, plug) {
  const proxy = http.createServer((req, res) => {
    const out = http.request({ host: '127.0.0.1', port: b.port, method: req.method, path: req.url, headers: Object.assign({}, req.headers, { host: `127.0.0.1:${b.port}` }) }, (answer) => { res.writeHead(answer.statusCode, answer.rawHeaders); answer.pipe(res); });
    out.on('error', () => res.destroy());
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  const port = await listen(proxy);
  plug.mend(port);
  return { url: plug.url, cut: plug.cut, freeze: plug.freeze, mend: () => plug.mend(port), close: () => new Promise((r) => { proxy.close(r); proxy.closeAllConnections(); }) };
}

test('a silent machine: the link notices by itself', async () => {
  const { createLink } = require('../modules/machines/link');
  const S = require('../modules/machines/shared');
  const uid = 'u'.repeat(22);
  let hello = { protocol: 1, oldest: 1, uid, name: 'x', version: '9.9.9' };
  const fake = http.createServer((req, res) => {
    res.setHeader(S.MARK, '1');
    if (req.url.startsWith('/api/peer/hello')) { res.end(JSON.stringify(hello)); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (req.url.includes('events')) res.write('event: sessions\ndata: []\n\nevent: machine-event\ndata: {"no":1}\n\nevent: git\nda'); // and then nothing
  });
  const port = await listen(fake);
  later({ close: () => new Promise((r) => { fake.close(r); fake.closeAllConnections(); }) });
  const states = [], events = [];
  const link = createLink({
    machine: () => ({ id: 'mfake0000', name: 'x', address: `http://127.0.0.1:${port}`, token: 't', uid }), fail: (s, m, code) => Object.assign(new Error(m), { status: s, code }),
    onState: () => states.push(`${link.status().state}:${link.status().reason}`), onEvent: (type) => events.push(type), timing: { silent: 300, first: 100, longest: 200, slow: 100 }
  });
  later({ close: () => link.stop() });
  link.start();
  await waitFor(() => states.length >= 3, { what: 'online, silent, online' });
  assert.deepStrictEqual(states.slice(0, 3), ['online:', 'offline:silent', 'online:']);
  assert.ok(events.length && events.every((t) => t === 'sessions')); // what is not shared is dropped here too
  hello = Object.assign({}, hello, { protocol: 7, oldest: 5 });
  await waitFor(() => states.includes('incompatible:newer'), { what: 'a protocol from the future' });
  hello = Object.assign({}, hello, { protocol: 0, oldest: 0 });
  await waitFor(() => states.includes('incompatible:older'), { what: 'a protocol from the past' });
  hello = { protocol: 1, oldest: 1, uid: 'somebody-else-entirely' };
  await waitFor(() => states.includes('refused:other'), { what: 'another machine at the address' });
});

test('another version: what both have works, the rest says that it does not', async () => {
  // An older server: the same core with only the modules it had.
  const old = fs.mkdtempSync(P.join(require('os').tmpdir(), 'gdm-old-'));
  later({ close: async () => fs.rmSync(old, { recursive: true, force: true }) });
  const real = JSON.stringify(P.join(__dirname, '..', 'modules', 'machines.js'));
  fs.writeFileSync(P.join(old, 'machines.js'), `exports.register = (app) => require(${real}).register(app, { version: '2.9.0' });\n`);
  const a = await machine('laptop'), b = await machine('attic', { options: { modulesDir: old } });
  const { id } = await pairMachines(a, b);
  assert.strictEqual((await a.state(id, 'online')).version, '2.9.0');
  assert.strictEqual((await a.on(id, 'GET', '/sessions')).status, 200);
  assert.strictEqual((await a.on(id, 'GET', '/workspaces')).status, 200);
  for (const path of ['/git/status?ws=x', '/chat/steps?s=x', '/checks?project=x']) {
    const res = await a.on(id, 'GET', path);
    assert.deepStrictEqual([res.status, res.json.code, res.json.params], [501, 'machine.unsupported', { name: 'attic', version: '2.9.0' }], path);
  }
  assert.strictEqual((await a.state(id, 'online')).state, 'online');
});

test('with the built-in sign-in on both: the token is no session, and a new password lets nobody in', async () => {
  const cookieOf = async (m) => {
    const res = await m.api('POST', '/auth/login', { body: { user: 'dani', password: 'correct horse' } });
    assert.strictEqual(res.status, 200, res.text);
    m.cookie = res.headers['set-cookie'][0].split(';')[0];
  };
  const signedIn = async (name) => {
    const box = require('./helpers/server-harness').createHarness(`gdm-${name}-`);
    fs.mkdirSync(box.env.GHOSTDEV_STATE_DIR, { recursive: true });
    await auth.setPassword(box.env.GHOSTDEV_STATE_DIR, { user: 'dani', password: 'correct horse', scrypt: { N: 1 << 14 } });
    const m = await machine(name, { box, env: { GHOSTDEV_AUTH: 'password' } });
    await cookieOf(m);
    return m;
  };
  const a = await signedIn('laptop'), b = await signedIn('server');
  const { id } = await pairMachines(a, b);
  assert.strictEqual((await a.on(id, 'GET', '/sessions')).status, 200);
  const { token } = JSON.parse(fs.readFileSync(vaultOf(a), 'utf8')).machines[0];
  // Not signed in here: neither the list, nor the machine, nor a ticket.
  const { cookie } = a;
  a.cookie = '';
  for (const res of [await a.api('GET', '/machines'), await a.on(id, 'GET', '/sessions'), await a.post('/machines/ticket', { machine: id })]) assert.deepStrictEqual([res.status, res.json.code], [401, 'auth.required']);
  a.cookie = cookie;
  for (const headers of [{ 'x-ghostdev-machine': token }, { cookie: `gd_session=${token}` }]) assert.strictEqual((await raw(b, 'GET', '/api/sessions', { headers })).status, 401);
  // "Sign out everywhere" on B: whoever was let in is out, and says so.
  assert.strictEqual((await b.post('/auth/logout-all')).status, 200);
  await a.state(id, 'refused');
  await cookieOf(b);
  assert.deepStrictEqual((await b.get('/machines')).allowed, []);
});

test('the file explorer does not show or move the folder with the tokens', async () => {
  const box = require('./helpers/server-harness').createHarness('gdm-files-');
  const state = P.join(box.root, 'state');
  const a = await machine('laptop', { box, env: { GHOSTDEV_STATE_DIR: state } }), b = await machine('server');
  await pairMachines(a, b);
  assert.ok(fs.existsSync(P.join(state, 'machines', 'machines.json')));
  for (const path of ['/fs/list?path=state/machines', '/fs/read?path=state/machines/machines.json']) assert.strictEqual((await a.api('GET', path)).json.code, 'fs.private', path);
  assert.strictEqual((await a.post('/fs/rename', { path: 'state', to: 'elsewhere' })).json.code, 'fs.private');
});

// ---- terminals ----
async function useTerminal(a, b, id, session, extra = async () => {}) {
  const t = await a.terminal(id, session);
  const shell = (text) => t.type(`${text}\r`);
  await waitFor(() => t.text().length > 0, { what: 'a screen' });
  shell('echo remote-$((40+2))');
  await waitFor(() => t.text().includes('remote-42'), { what: 'the answer of the shell' });
  t.resize(101, 33);
  await waitFor(() => { shell('stty size'); return t.text().includes('33 101') || t.text().includes('32 101'); }, { interval: 300, what: 'the new size' });
  // The page's question whether the connection lives: answered by this server.
  const before = t.text().length;
  t.conn.send('?');
  await waitFor(() => t.text().slice(before).includes('?'), { what: 'the echo' });
  await extra(t, shell);
  return t;
}
const badTickets = async (a, id, session) => {
  const { ticket } = (await a.post('/machines/ticket', { machine: id })).json;
  const t = await a.terminal(id, session, { ticket });
  t.conn.destroy();
  for (const bad of [ticket, '', 'x']) await assert.rejects(a.terminal(id, session, { ticket: bad || ' ' }), { status: 403 });
};

test('a terminal of the other machine (ttyd): typing, size, a cut, and the end when it is removed', { skip: needsTmux || (!whichSync('ttyd', process.env.PATH) && 'ttyd is not installed') }, async () => {
  const a = await machine('laptop');
  const box = require('./helpers/server-harness').createHarness('gdm-server-');
  // ttyd as the installer starts it, with its password, on a port of its own.
  const child = spawn(P.join(__dirname, '..', '..', 'config', 'ghostdev-ttyd'), [], { env: Object.assign({}, box.env, { GHOSTDEV_TTYD_PORT: '0' }), stdio: ['ignore', 'ignore', 'pipe'] });
  later({ close: () => { child.kill('SIGKILL'); } });
  let said = '';
  child.stderr.on('data', (d) => { said += d; });
  const port = await waitFor(() => (/Listening on port: (\d+)/.exec(said) || [])[1], { what: 'ttyd' });
  const b = await machine('server', { box, gateway: false, env: { GHOSTDEV_TTYD_PORT: port } });
  const nginx = later(await createNginx(b.port));
  const { id } = await pairMachines(a, b, { address: nginx.url });
  await b.box.terminal.start('plain');
  const t = await useTerminal(a, b, id, 'plain');
  await badTickets(a, id, 'plain');
  // Only what exists: ttyd by itself would start a shell under any name.
  const none = await a.terminal(id, 'not-there');
  await waitFor(() => none.closed, { what: 'a refusal' });
  assert.strictEqual(none.closed, 4004);
  assert.strictEqual(await b.box.terminal.has('not-there'), false);
  // The page reconnects and finds the same shell.
  t.type('KEPT=here\r');
  t.conn.destroy();
  const back = await a.terminal(id, 'plain');
  await waitFor(() => back.text().length > 0, { what: 'the screen again' });
  back.type('echo still-$KEPT\r');
  await waitFor(() => back.text().includes('still-here'), { what: 'the same shell' });
  const [grant] = (await b.get('/machines')).allowed;
  await b.post('/machines/revoke', { id: grant.id });
  await waitFor(() => back.closed, { what: 'the terminal to close', timeout: 2000 });
});

test('a terminal of the other machine (session host), closed when this side removes it', { skip: !process.env.GHOSTDEV_HOST_BIN && 'needs GHOSTDEV_HOST_BIN' }, async () => {
  const a = await machine('laptop');
  const box = require('./helpers/server-harness').createHarness('gdm-host-');
  const state = box.env.GHOSTDEV_STATE_DIR;
  let env = {};
  if (!HOST_BACKEND) {
    fs.mkdirSync(state, { recursive: true });
    const child = spawn(process.env.GHOSTDEV_HOST_BIN, ['--state-dir', state, '--idle-exit', '0'], { env: box.env, stdio: 'ignore' });
    later({ close: () => { child.kill('SIGKILL'); } });
    await waitFor(() => fs.existsSync(P.join(state, 'host.json')), { what: 'host.json' });
    env = { GHOSTDEV_TERMINAL: 'host' };
  }
  const b = await machine('server', { box, env });
  const { id } = await pairMachines(a, b);
  const made = (await a.on(id, 'POST', '/workspaces/create', { kind: 'dir', path: '.', name: 'here', agent: 'shell' })).json;
  const [session] = await waitFor(async () => { const list = (await a.on(id, 'GET', '/sessions')).json.filter((s) => s.workspaceId === made.id); return list.length && list; }, { what: 'the session' });
  const t = await useTerminal(a, b, id, session.name);
  await badTickets(a, id, session.name);
  await a.post('/machines/remove', { id });
  await waitFor(() => t.closed, { what: 'the terminal to close', timeout: 2000 });
});

test('the websocket of terminals: not without a ticket, not from another site, not the other end\'s', async () => {
  const a = await machine('laptop'), b = await machine('server');
  const { id } = await pairMachines(a, b);
  const at = (m, path, headers) => ws.connect(`ws://127.0.0.1:${m.port}${path}`, { headers });
  await assert.rejects(at(a, `/api/machines/tty?arg=x@${id}`), { status: 403 });
  await assert.rejects(at(a, '/api/other'), { status: 404 });
  await assert.rejects(at(a, `/api/machines/tty?arg=x@${id}`, { origin: 'http://evil.example' }), { status: 403 });
  await assert.rejects(at(a, `/api/machines/tty?arg=x@${id}`, { 'sec-fetch-site': 'cross-site' }), { status: 403 });
  await assert.rejects(at(b, '/api/peer/tty?s=x'), { status: 401 });
  await assert.rejects(at(b, '/api/machines/tty?s=x'), { status: 404 });
});
