'use strict';
// The process inspector: /proc on this machine, the Windows stub, and the ports of the session
// host (over a real one: preview.test.js and preview-e2e.test.js with GHOSTDEV_TEST_TERMINAL=host).
const { test } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const { spawn } = require('child_process');
const { createInspector } = require('../lib/inspector');

const linux = process.platform === 'linux';

test('win32: Claude is told by the name of the pane program, and without the session host ports are not listed', async () => {
  const inspector = createInspector({ platform: 'win32' });
  assert.strictEqual(await inspector.hasClaude({ pid: '1', cmd: 'claude.exe' }), true);
  assert.strictEqual(await inspector.hasClaude({ pid: '1', cmd: 'claude' }), true);
  assert.strictEqual(await inspector.hasClaude({ pid: String(process.pid), cmd: 'node.exe' }), false);
  assert.strictEqual(await inspector.hasClaude({ pid: '1', cmd: 'pwsh.exe' }), false);
  inspector.prune(new Set());
  await assert.rejects(inspector.listeningPorts(new Map([['s', [process.pid]]]), { exclude: [] }), (e) => {
    assert.deepStrictEqual([e.status, e.extra.code], [501, 'preview.unsupported']);
    return true;
  });
});

test('the platform decides the implementation', async () => {
  for (const platform of ['linux', 'darwin', 'win32', undefined]) {
    const inspector = createInspector(platform ? { platform } : undefined);
    assert.deepStrictEqual(Object.keys(inspector).sort(), ['hasClaude', 'listeningPorts', 'prune', 'sameListener']);
  }
  // Not the stub: a pid without /proc answers by the program name, as before.
  assert.strictEqual(await createInspector({ platform: 'linux' }).hasClaude({ pid: '999999999', cmd: 'node' }), true);
  assert.strictEqual(await createInspector({ platform: 'win32' }).hasClaude({ pid: '999999999', cmd: 'node' }), false);
});

test('/proc: Claude is found in the process tree of a pane', { skip: !linux }, async (t) => {
  const inspector = createInspector();
  const me = String(process.pid);
  assert.strictEqual(await inspector.hasClaude({ pid: '999999999', cmd: 'claude' }), true);
  assert.strictEqual(await inspector.hasClaude({ pid: '999999999', cmd: 'bash' }), false);
  assert.strictEqual(await inspector.hasClaude({ pid: me, cmd: 'bash' }), false);

  const child = spawn(process.execPath, ['-e', 'console.log("up"); setTimeout(() => {}, 30000)'], { argv0: 'claude', stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  assert.strictEqual(await inspector.hasClaude({ pid: String(child.pid), cmd: 'node' }), true);
  // The answer for a pane is kept for a moment, until the pane is forgotten or its program changes.
  assert.strictEqual(await inspector.hasClaude({ pid: me, cmd: 'bash' }), false);
  assert.strictEqual(await inspector.hasClaude({ pid: me, cmd: 'zsh' }), true);
  inspector.prune(new Set([String(child.pid)]));
  assert.strictEqual(await inspector.hasClaude({ pid: me, cmd: 'bash' }), true);
});

test('/proc: the ports the processes below a pid listen on', { skip: !linux }, async (t) => {
  const inspector = createInspector();
  const server = net.createServer();
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  assert.deepStrictEqual(await inspector.listeningPorts(new Map(), { exclude: [] }), []);
  assert.ok(!(await inspector.listeningPorts(new Map([['s', [process.pid]]]), { exclude: [] })).some((p) => p.port === port), 'never the ports of the server itself');
  const found = (await inspector.listeningPorts(new Map([['s', [process.pid]]]), { exclude: [], ownPid: 0 })).find((p) => p.port === port);
  assert.deepStrictEqual([found.pid, found.address, found.host], [process.pid, '127.0.0.1', '127.0.0.1']);
  assert.ok(!(await inspector.listeningPorts(new Map([['s', [process.pid]]]), { exclude: [port], ownPid: 0 })).some((p) => p.port === port));

  // The entry names one socket of one process, and stops matching when either is another.
  assert.strictEqual(await inspector.sameListener(found), true);
  assert.strictEqual(await inspector.sameListener(Object.assign({}, found, { start: '1' })), false, 'another process with that pid');
  assert.strictEqual(await inspector.sameListener(Object.assign({}, found, { inode: '1' })), false, 'another socket');
  assert.strictEqual(await inspector.sameListener({ port }), false);
  await new Promise((resolve) => server.close(resolve));
  assert.strictEqual(await inspector.sameListener(found), false, 'the socket is closed');
  assert.strictEqual(await createInspector({ platform: 'win32' }).sameListener(found), false);
});

test('the session host: its ports by session, on every platform', async () => {
  const answers = {
    a: [{ port: 3000, address: '::', pid: 11 }, { port: 3000, address: '0.0.0.0', pid: 11 }, { port: 80, address: '0.0.0.0', pid: 11 }, { port: 3001, address: '192.0.2.1', pid: 11 }, { port: 3002, address: '::1', pid: 12 }],
    b: [{ port: 4000, address: '127.0.0.1', pid: 21 }, { port: 4001, address: '127.0.0.1', pid: 99 }]
  };
  let asked = 0;
  const terminal = {
    kind: 'pty',
    ports: async (name) => { asked++; if (!answers[name]) throw Object.assign(new Error('no such session'), { status: 404 }); return answers[name]; },
    tree: async () => ({ a: [{ pid: 11, ppid: 1, image: 'node.exe' }] })
  };
  const sessions = (...names) => new Map(names.map((name) => [name, [1]]));
  for (const platform of ['linux', 'win32']) {
    const inspector = createInspector({ platform, terminal });
    const list = await inspector.listeningPorts(sessions('a', 'b', 'gone'), { exclude: [4000], ownPid: 99 });
    assert.deepStrictEqual(list.map((p) => [p.port, p.pid, p.host, p.session]), [[3000, 11, '127.0.0.1', 'a'], [3002, 12, '::1', 'a']]);
    const [entry] = list;
    asked = 0;
    assert.deepStrictEqual(await Promise.all([1, 2, 3].map(() => inspector.sameListener(entry))), [true, true, true]);
    assert.strictEqual(asked, 1, 'the requests of a page share one question');
    assert.strictEqual(await inspector.sameListener(Object.assign({}, entry, { pid: 12 })), false, 'another process');
    assert.strictEqual(await inspector.sameListener(Object.assign({}, entry, { session: 'gone' })), false);
    assert.strictEqual(await inspector.sameListener({ port: 3000 }), false);
  }
  const broken = createInspector({ terminal: { kind: 'pty', ports: async () => { throw Object.assign(new Error('away'), { status: 500 }); } } });
  await assert.rejects(broken.listeningPorts(sessions('a')), /away/);
});
