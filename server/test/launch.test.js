'use strict';
// Unit tests for createLauncher: uses terminal.launch when available, falls back to newSession
// with the wrapper otherwise, and retries on duplicate session names.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createLauncher } = require('../lib/launch');
const { HttpError } = require('../lib/http');

function makeFixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdlaunch-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfg = { canLaunch: true, stateDir: tmp, env: {} };
  let n = 0;
  const records = new Map();
  const launches = {
    runDir: (session) => P.join(tmp, 'run', session),
    reserve: (wsId, taken) => {
      let name;
      do { name = `gw-${wsId}-${++n}`; } while (taken.includes(name));
      return name;
    },
    put: (record) => { records.set(record.session, record); return record; },
    patch: (session, fields) => { Object.assign(records.get(session), fields); },
    remove: async (session) => { records.delete(session); fs.rmSync(P.join(tmp, 'run', session), { recursive: true, force: true }); }
  };
  const hookSettings = { write: async () => null };
  const resolvePath = async () => process.env.PATH || '';
  const baseUrl = () => 'http://127.0.0.1:9090';
  return { tmp, cfg, launches, records, hookSettings, resolvePath, baseUrl };
}

test('launcher uses terminal.launch when the backend provides it', async (t) => {
  const f = makeFixture(t);
  const calls = { launch: [], newSession: [] };
  let startedCount = 0;
  const backend = {
    list: async () => [],
    launch: async (session, opts) => { calls.launch.push({ session, opts }); return '%7'; },
    newSession: async (...args) => { calls.newSession.push(args); return '%99'; }
  };
  // What goes into the launch directory, a prompt on standard input included: the launcher of a
  // POSIX machine, wherever this runs (on Windows such a prompt is refused; platform.test.js).
  const launcher = createLauncher({
    cfg: f.cfg, tmux: backend, launches: f.launches, hookSettings: f.hookSettings,
    resolvePath: f.resolvePath, baseUrl: f.baseUrl, started: () => { startedCount++; }, platform: 'linux'
  });

  const record = await launcher.start({
    workspaceId: 'abcd1234',
    agent: { id: 'fake', name: 'Fake', detect: 'screen' },
    cwd: f.tmp,
    command: async () => ({ argv: ['/usr/bin/env', 'true'], stdin: 'hello\n' }),
    setup: 'echo hi'
  });

  assert.strictEqual(calls.newSession.length, 0);
  assert.strictEqual(calls.launch.length, 1);
  assert.strictEqual(record.paneId, '%7');
  assert.strictEqual(startedCount, 1);
  const { session, opts } = calls.launch[0];
  assert.strictEqual(session, 'gw-abcd1234-1');
  assert.strictEqual(opts.cwd, f.tmp);
  assert.strictEqual(opts.dir, P.join(f.tmp, 'run', session));
  assert.strictEqual(opts.env.GHOSTDEV_SESSION, session);
  assert.strictEqual(opts.env.GHOSTDEV_WORKSPACE, 'abcd1234');
  assert.strictEqual(opts.env.GHOSTDEV_API, 'http://127.0.0.1:9090');
  assert.strictEqual(fs.readFileSync(P.join(opts.dir, 'argv', '0'), 'utf8'), '/usr/bin/env');
  assert.strictEqual(fs.readFileSync(P.join(opts.dir, 'stdin'), 'utf8'), 'hello\n');
  assert.strictEqual(fs.readFileSync(P.join(opts.dir, 'setup'), 'utf8'), 'echo hi');
});

test('launcher retries on session.exists from terminal.launch', async (t) => {
  const f = makeFixture(t);
  const tried = [];
  const backend = {
    list: async () => [],
    launch: async (session) => {
      tried.push(session);
      if (tried.length === 1) throw new HttpError(409, 'session already exists', { code: 'session.exists', params: {} });
      return '%8';
    }
  };
  const launcher = createLauncher({
    cfg: f.cfg, tmux: backend, launches: f.launches, hookSettings: f.hookSettings,
    resolvePath: f.resolvePath, baseUrl: f.baseUrl
  });

  const record = await launcher.start({
    workspaceId: 'abcd1234',
    agent: { id: 'fake', name: 'Fake', detect: 'screen' },
    cwd: f.tmp,
    command: async () => ({ argv: ['/usr/bin/env', 'true'], stdin: null })
  });

  assert.deepStrictEqual(tried, ['gw-abcd1234-1', 'gw-abcd1234-2']);
  assert.strictEqual(record.session, 'gw-abcd1234-2');
  assert.strictEqual(record.paneId, '%8');
  assert.strictEqual(f.records.has('gw-abcd1234-1'), false);
});

test('launcher falls back to newSession with the wrapper when terminal.launch is absent', async (t) => {
  const f = makeFixture(t);
  const calls = [];
  const backend = {
    list: async () => [],
    newSession: async (session, argv, opts) => { calls.push({ session, argv, opts }); return '%3'; }
  };
  const launcher = createLauncher({
    cfg: f.cfg, tmux: backend, launches: f.launches, hookSettings: f.hookSettings,
    resolvePath: f.resolvePath, baseUrl: f.baseUrl
  });

  const record = await launcher.start({
    workspaceId: 'abcd1234',
    agent: { id: 'fake', name: 'Fake', detect: 'screen' },
    cwd: f.tmp,
    command: async () => ({ argv: ['/usr/bin/env', 'true'], stdin: null })
  });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(record.paneId, '%3');
  assert.strictEqual(calls[0].argv[0], 'bash');
  assert.strictEqual(calls[0].argv[1], '-l');
  assert.ok(calls[0].argv[2].endsWith('run-agent.sh'));
  assert.strictEqual(calls[0].argv[3], P.join(f.tmp, 'run', 'gw-abcd1234-1'));
});
