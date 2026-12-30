'use strict';
// Machines added by their SSH address (modules/machines/ssh*.js), end to end, with a stand-in
// for ssh (helpers/fake-ssh.js): the other machine is a folder of this computer. The servers,
// the copy that is sent, tmux and the terminals are real. Real SSH is not covered here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const P = require('path');
const { execFileSync } = require('child_process');
const { parseTarget, showTarget, sshArgs, explainSsh } = require('../modules/machines/ssh');
const { startCommand, INSTALL, newer } = require('../modules/machines/ssh-tunnel');
const { bundle } = require('../modules/machines/ssh-bundle');
const { MARK } = require('../modules/relay/upstream');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { posixOnly, needsTmux, assertMode } = require('./helpers/platform');
const { createMachine } = require('./helpers/machines-stack');
const fakeSsh = require('./helpers/fake-ssh');

const skip = posixOnly('the stand-in for ssh is a script for "#!", and the other machine needs sh') || needsTmux;
const TIMING = { first: 60, longest: 300, heal: 400 };
const open = [];
test.afterEach(async () => { for (const close of open.splice(0).reverse()) await close(); });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

// A home with ssh, and the machine it leads to.
async function stack(mode = {}) {
  const box = createHarness('gdssh-');
  const dir = P.join(box.tmp, 'closet'), bin = P.join(box.tmp, 'bin');
  fakeSsh.setup(dir, bin);
  const env = { FAKE_SSH_DIR: dir, PATH: `${bin}:${process.env.PATH}` };
  const s = {
    box, dir, remote: P.join(dir, 'home', '.ghostdev', 'remote'),
    set: (next) => fs.writeFileSync(P.join(dir, 'mode.json'), JSON.stringify(next)),
    calls: () => (fs.existsSync(P.join(dir, 'log')) ? fs.readFileSync(P.join(dir, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    known: () => { try { return fs.readFileSync(P.join(dir, 'known_hosts'), 'utf8'); } catch (e) { return ''; } },
    record: () => JSON.parse(fs.readFileSync(P.join(s.remote, 'server.json'), 'utf8')),
    // The ssh that carries the tunnel, now.
    tunnel: () => s.calls().filter((c) => c.args.includes('-L') && alive(c.pid)).pop(),
    boot: () => createMachine('laptop', { box, env, options: { timing: TIMING, modulesDir: P.join(__dirname, '..', 'modules') } }),
    async job(id, state) { return waitFor(async () => { const j = await s.home.get(`/machines/ssh/job?id=${id}`); return j.state !== 'running' && (!state || j.state === state) && j; }, { what: `the attempt to be ${state || 'over'}`, timeout: 30000 }); },
    async try(address = 'ada@closet') { const res = await s.home.post('/machines/ssh/add', { address }); assert.strictEqual(res.status, 200, res.text); return s.job(res.json.id); },
    async add(address = 'ada@closet') {
      const asked = await s.try(address);
      assert.strictEqual(asked.state, 'hostkey', JSON.stringify(asked));
      assert.strictEqual((await s.home.post('/machines/ssh/accept', { id: asked.id, fingerprint: asked.hostKey.fingerprint })).status, 200);
      const done = await s.job(asked.id);
      assert.strictEqual(done.state, 'done', JSON.stringify(done));
      await s.home.state(done.machine.id, 'online');
      return done.machine.id;
    },
    // A shell in a workspace there; its session.
    async shell(id) {
      const made = await s.home.on(id, 'POST', '/workspaces/create', { kind: 'dir', path: '.', name: 'Tidy', agent: 'shell' });
      assert.strictEqual(made.status, 200, made.text);
      return waitFor(async () => { const found = (await s.home.on(id, 'GET', '/sessions')).json.find((x) => x.workspaceId === made.json.id); return found && found.name; }, { what: 'the session there' });
    },
    async says(terminal, text, options) { return waitFor(() => terminal.text().includes(text), { what: `"${text}" in ${JSON.stringify(terminal.text().slice(-300))}`, ...options }); }
  };
  s.set(mode);
  s.home = await s.boot();
  open.push(async () => { await s.home.app.close(); fakeSsh.cleanup(dir); await box.cleanup(); });
  return s;
}

test('an address is checked by its shape, and nothing of it reaches a shell', () => {
  assert.deepStrictEqual(parseTarget(' ada@dev.example.com:2222 '), { user: 'ada', host: 'dev.example.com', port: 2222 });
  assert.deepStrictEqual(parseTarget('closet'), { user: '', host: 'closet', port: 0 });
  assert.deepStrictEqual(parseTarget('ssh://ada@[::1]:22'), { user: 'ada', host: '::1', port: 22 });
  for (const bad of ['', '-oProxyCommand=x', 'ada@-oProxyCommand=x', '-l@host', 'a b@host', 'host;id', '$(id)', '`id`', 'ada@ho st', 'ada@host:0', 'ada@host:70000', 'ada@host:22x', 'a@b@c', "x'y", 'host\nid', 'ada@host/path', 'host%x', '[::1%eth0]', '[nope]', '::1', 'x'.repeat(300), null, 7, {}]) assert.strictEqual(parseTarget(bad), null, String(bad));
  for (const good of ['ada@closet', 'closet:22', 'ada@[::1]:2200']) assert.strictEqual(showTarget(parseTarget(good)), good);

  const args = sshArgs(parseTarget('ada@closet:2222'), 'echo hi', { forward: { local: 4001, remote: 4002 } });
  assert.deepStrictEqual(args.slice(-3), ['--', 'closet', "sh -c 'echo hi'"]);
  for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ExitOnForwardFailure=yes']) assert.ok(args.includes(o), o);
  assert.ok(args.includes('-a'), 'the agent is not forwarded');
  assert.strictEqual(args[args.indexOf('-L') + 1], '127.0.0.1:4001:127.0.0.1:4002');
  assert.throws(() => sshArgs(parseTarget('closet'), "echo 'x'"));
  // What runs there is valid for sh, and passes any login shell in single quotes.
  for (const command of [startCommand(bundle().id, 'u'.repeat(22), false), startCommand(bundle().id, 'u'.repeat(22), true), INSTALL]) {
    sshArgs(parseTarget('closet'), command);
    if (!skip) execFileSync('sh', ['-n', '-c', command]);
  }
});

test('what OpenSSH says is turned into a reason', () => {
  // As OpenSSH 10.0 printed them here, against this computer's own sshd and a closed port.
  assert.deepStrictEqual(explainSsh('No ED25519 host key is known for 127.0.0.1 and you have requested strict checking.\r\nHost key verification failed.\r\n', 255), ['attention', 'hostkey']);
  assert.deepStrictEqual(explainSsh('@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key for 127.0.0.1 has changed and you have requested strict checking.\nHost key verification failed.', 255), ['attention', 'hostkeyChanged']);
  assert.deepStrictEqual(explainSsh('dev@127.0.0.1: Permission denied (publickey,password).', 255), ['attention', 'auth']);
  assert.deepStrictEqual(explainSsh('ssh: connect to host 127.0.0.1 port 1: Connection refused', 255), ['offline', 'unreachable']);
  assert.deepStrictEqual(explainSsh('ssh: Could not resolve hostname nohost.invalid: Name or service not known', 255), ['offline', 'name']);
  // From its source.
  assert.deepStrictEqual(explainSsh('ssh: connect to host x port 22: Connection timed out', 255), ['offline', 'timeout']);
  assert.deepStrictEqual(explainSsh('bind [127.0.0.1]:4: Address already in use\nCould not request local forwarding.', 255), ['offline', 'forward']);
  assert.deepStrictEqual(explainSsh('', 127), ['attention', 'shell']);
  assert.ok(newer('3.1.0', '3.0.9') && newer('10.0.0', '9.9.9') && !newer('3.0.0', '3.0.0') && !newer('2.9.9', '3.0.0'));
});

test('added by its address: the key is shown first, then the machine works like a paired one', { skip }, async () => {
  const s = await stack();
  const bad = await s.home.post('/machines/ssh/add', { address: '-oProxyCommand=touch /tmp/x' });
  assert.deepStrictEqual([bad.status, bad.json.code], [400, 'machine.badTarget']);
  const phone = await s.home.api('POST', '/machines/ssh/add', { body: { address: 'ada@closet' }, headers: { [MARK]: '1' } });
  assert.deepStrictEqual([phone.status, phone.json.code], [403, 'machine.fromPhone']);
  assert.strictEqual(s.calls().length, 0);

  const asked = await s.try('ada@closet:2222');
  assert.strictEqual(asked.state, 'hostkey');
  assert.match(asked.hostKey.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.strictEqual(s.known(), '', 'nothing is trusted before the user says so');
  assert.ok(!fs.existsSync(P.join(s.remote, 'app')), 'and nothing was sent');
  const other = await s.home.post('/machines/ssh/accept', { id: asked.id, fingerprint: 'SHA256:other' });
  assert.deepStrictEqual([other.status, other.json.code], [409, 'machine.otherKey']);
  assert.strictEqual(s.known(), '');
  await s.home.post('/machines/ssh/accept', { id: asked.id, fingerprint: asked.hostKey.fingerprint });
  assert.match(s.known(), /^\[closet\]:2222 ssh-ed25519 \S+\n$/);
  const done = await s.job(asked.id, 'done');
  assert.deepStrictEqual(done.steps.map((x) => x.state), Array(7).fill('done'));
  const id = done.machine.id;
  const shown = await s.home.state(id, 'online');
  assert.deepStrictEqual([shown.name, shown.address, shown.via], ['closet', 'ssh://ada@closet:2222', 'ssh']);

  // Its terminal, without ttyd: typing, size.
  const session = await s.shell(id);
  const t = await s.home.terminal(id, session);
  await waitFor(() => t.text().includes('$'), { what: 'a prompt' });
  t.type('echo there-$((40+2)); stty size; echo $HOME\r');
  await s.says(t, 'there-42');
  await s.says(t, '27 90');
  await s.says(t, P.join(s.dir, 'home'));
  t.resize(70, 20);
  await waitFor(() => { t.type('stty size\r'); return t.text().includes('19 70'); }, { what: 'the new size', interval: 300 });

  // The secret of the pair: in one private file here, as a hash there, in no argument.
  const vault = P.join(s.box.env.GHOSTDEV_STATE_DIR, 'machines', 'machines.json');
  const { token } = JSON.parse(fs.readFileSync(vault, 'utf8')).machines[0];
  assertMode(vault, 0o600);
  for (const f of [P.join(s.remote, 'server.log'), P.join(s.dir, 'log'), P.join(s.remote, 'state', 'machines', 'machines.json')]) assert.ok(!fs.readFileSync(f, 'utf8').includes(token), f);
  assert.ok(!JSON.stringify(await s.home.get('/machines')).includes(token));
  assertMode(s.remote, 0o700);

  // Somebody else on that machine who finds the port.
  const { port, pid } = s.record();
  const get = (path, headers = {}) => new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject); });
  assert.deepStrictEqual([await get('/api/sessions'), await get('/'), await get('/api/peer/hello'), await get('/api/peer/hello', { 'x-ghostdev-machine': 'x'.repeat(43) })], [401, 401, 401, 401]);
  assert.match(fs.readFileSync(P.join(s.remote, 'server.log'), 'utf8'), / on 127\.0\.0\.1:/);

  // The network goes: the machine says so, its server and session stay, and it comes back.
  const first = s.tunnel();
  s.set({ down: true });
  process.kill(first.pid, 'SIGKILL');
  await s.home.state(id, 'offline');
  await waitFor(() => t.closed, { what: 'the terminal to end' });
  assert.ok(alive(pid));
  s.set({});
  await s.home.state(id, 'online');
  assert.strictEqual(s.record().pid, pid, 'the same server');
  const again = await s.home.terminal(id, session);
  await s.says(again, 'there-42');

  // The server there dies under a standing tunnel: it is started again.
  process.kill(pid, 'SIGKILL');
  await waitFor(() => s.record().pid !== pid, { what: 'another server' });
  await s.home.state(id, 'online');
  assert.ok((await s.home.on(id, 'GET', '/sessions')).json.some((x) => x.name === session), 'tmux kept the session');

  // A session that ends closes its terminal.
  const made = await s.home.on(id, 'POST', '/workspaces/terminal', { id: session.split('-')[1], agent: 'shell' });
  assert.strictEqual(made.status, 200, made.text);
  const short = await s.home.terminal(id, made.json.session);
  await waitFor(() => short.text().includes('$'), { what: 'a prompt' });
  short.type('exit\r');
  await waitFor(() => short.closed, { what: 'the terminal to end with its shell' });

  // Removed: told, no tunnel, no server; what runs there runs on.
  const last = s.tunnel(), server = s.record().pid;
  assert.deepStrictEqual((await s.home.post('/machines/remove', { id })).json, { ok: true, told: true });
  await waitFor(() => !alive(last.pid) && !alive(server), { what: 'tunnel and server to end' });
  assert.deepStrictEqual(fs.readdirSync(P.join(s.remote, 'state', 'machines', 'ssh')), []);
  const socket = P.join(s.dir, 'tmux', `tmux-${process.getuid()}`);
  assert.ok(execFileSync('tmux', ['-S', P.join(socket, fs.readdirSync(socket)[0]), 'list-sessions'], { encoding: 'utf8' }).includes(session));
});

test('what is missing is named at its step, and nothing is left behind', { skip }, async () => {
  const s = await stack({ hash: true });
  const id = await s.add();
  assert.match(s.known(), /^\|1\|\S+\|\S+ ssh-ed25519 /, 'hashed, as the user has it configured');
  await s.home.post('/machines/remove', { id });
  for (const [mode, reason, step, address] of [[{ down: true }, 'unreachable', 'reach'], [{}, 'name', 'reach', 'ada@nowhere'], [{ noAuth: true }, 'auth', 'signin'], [{ noNode: true }, 'node', 'node'], [{ noTmux: true }, 'tmux', 'tmux'],
    [{ denyForward: true }, 'tunnel', 'tunnel'], [{ key: 2 }, 'hostkeyChanged', 'hostkey']]) {
    s.set(mode);
    const failed = await s.try(address);
    assert.deepStrictEqual([failed.state, failed.reason, failed.steps.find((x) => x.state === 'failed').name, failed.hostKey], ['failed', reason, step, null], JSON.stringify(failed));
    await waitFor(() => !s.tunnel(), { what: `no ssh to be left after ${reason}` });
  }
  s.set({ jump: true });
  assert.strictEqual((await s.try('ada@behind')).reason, 'hostkeyJump');
  assert.strictEqual(s.known().split('\n').length, 2, 'only the accepted key');
  assert.strictEqual((await s.home.get('/machines')).machines.length, 0);
});

test('a machine that needs its user says why, and a changed key is never replaced', { skip }, async () => {
  const s = await stack();
  const id = await s.add();
  for (const [mode, reason] of [[{ noAuth: true }, 'auth'], [{ key: 2 }, 'hostkeyChanged']]) {
    s.set(mode);
    process.kill(s.tunnel().pid, 'SIGKILL');
    await s.home.state(id, `attention:${reason}`);
    const known = s.known();
    s.set({});
    await s.home.post('/machines/retry', { id });
    await s.home.state(id, 'online');
    assert.strictEqual(s.known(), known);
  }
});

test('one ssh after a restart; the copy there is kept, replaced when older, left when newer', { skip }, async () => {
  const s = await stack();
  const id = await s.add();
  const session = await s.shell(id);
  const server = s.record();
  const restart = async () => {
    const old = s.tunnel(), before = s.calls().length;
    await s.home.app.close();
    await waitFor(() => !alive(old.pid), { what: 'the tunnel to end with the server' });
    s.home = await s.boot();
    await s.home.state(id, 'online');
    return s.calls().length - before;
  };
  assert.strictEqual(await restart(), 1);
  assert.deepStrictEqual(s.record(), server, 'found, not started again');

  const ready = P.join(s.remote, 'app', 'ready'), mark = (id2, version) => fs.writeFileSync(ready, `${id2} ${version}\n`);
  mark('0'.repeat(32), '1.0.0');
  await restart();
  assert.strictEqual(fs.readFileSync(ready, 'utf8').split(' ')[0], bundle().id, 'updated');
  assert.ok((await s.home.on(id, 'GET', '/sessions')).json.some((x) => x.name === session));
  mark('f'.repeat(32), '99.0.0');
  await restart();
  assert.strictEqual(fs.readFileSync(ready, 'utf8'), `${'f'.repeat(32)} 99.0.0\n`, 'a newer one is not taken back');
  // Same version, another build, and somebody else uses it: they do not take turns.
  mark('e'.repeat(32), bundle().version);
  fs.writeFileSync(P.join(s.remote, 'state', 'machines', 'ssh', `${'z'.repeat(22)}.json`), JSON.stringify({ uid: 'z'.repeat(22), name: 'other', hash: 'a'.repeat(64) }));
  await restart();
  assert.strictEqual(fs.readFileSync(ready, 'utf8').split(' ')[0], 'e'.repeat(32));
  // Two homes use it: one that leaves does not stop it for the other.
  const { pid } = s.record();
  assert.strictEqual((await s.home.post('/machines/remove', { id })).json.told, true);
  await new Promise((r) => { setTimeout(r, 500); });
  assert.ok(alive(pid));
});

test('added again it is the same machine; an attempt can be cancelled', { skip }, async () => {
  const s = await stack();
  const id = await s.add();
  const again = await s.try();
  assert.deepStrictEqual([again.state, again.machine.id], ['done', id]);
  await s.home.state(id, 'online');
  assert.strictEqual((await s.home.get('/machines')).machines.length, 1);
  const { json } = await s.home.post('/machines/ssh/add', { address: 'ada@closet' });
  await s.home.post('/machines/ssh/cancel', { id: json.id });
  assert.strictEqual((await s.home.api('GET', `/machines/ssh/job?id=${json.id}`)).status, 404);
  await s.home.state(id, 'online');
});
