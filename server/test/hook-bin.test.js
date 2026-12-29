'use strict';
// bin/ghostdev-hook, the settings file that names it, and what happens to sessions started
// before it existed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createHookSettings } = require('../lib/hook-settings');
const { agentEnv } = require('../lib/agent-access');

const BIN = P.join(__dirname, '..', '..', 'bin');
const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-hookbin-'));
const received = [];
let server, url;

test.before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, token: req.headers['x-ghostdev-hook'], type: req.headers['content-type'], body: Buffer.concat(chunks).toString() });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/hooks/claude?s=gw-1`;
});
test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function run(script, args, input, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [P.join(BIN, script), ...args], { env: Object.assign({}, process.env, env), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

test('ghostdev-hook --meta FILE posts the event with the session token', async () => {
  const meta = P.join(tmp, 'a.hook.json');
  fs.writeFileSync(meta, JSON.stringify({ url, token: 'tok-a' }));
  const event = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', text: 'ñ "quoted" $HOME' });
  // Proxy variables must not send a loopback request anywhere else.
  const r = await run('ghostdev-hook', ['--meta', meta], event, { http_proxy: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' });
  assert.deepStrictEqual(r, { code: 0, out: '' });
  assert.deepStrictEqual(received.pop(), { url: '/hooks/claude?s=gw-1', token: 'tok-a', type: 'application/json', body: event });
});

test('ghostdev-hook SESSION finds the file in the state directory', async () => {
  const state = P.join(tmp, 'state');
  fs.mkdirSync(P.join(state, 'hooks'), { recursive: true });
  fs.writeFileSync(P.join(state, 'hooks', 'gw-1.hook.json'), JSON.stringify({ url, token: 'tok-b' }));
  assert.deepStrictEqual(await run('ghostdev-hook', ['gw-1'], '{"a":1}', { GHOSTDEV_STATE_DIR: state }), { code: 0, out: '' });
  assert.strictEqual(received.pop().token, 'tok-b');
  // Without the variable: ~/.ghostdev of the user.
  const home = P.join(tmp, 'home');
  fs.mkdirSync(P.join(home, '.ghostdev', 'hooks'), { recursive: true });
  fs.writeFileSync(P.join(home, '.ghostdev', 'hooks', 'gw-1.hook.json'), JSON.stringify({ url, token: 'tok-c' }));
  await run('ghostdev-hook', ['gw-1'], '{}', { GHOSTDEV_STATE_DIR: '', HOME: home, USERPROFILE: home });
  assert.strictEqual(received.pop().token, 'tok-c');
});

test('ghostdev-hook exits 0 in silence whatever is wrong', async () => {
  const state = P.join(tmp, 'state');
  const write = (name, value) => { const f = P.join(tmp, name); fs.writeFileSync(f, value); return f; };
  const before = received.length;
  const cases = [
    [[], '{}'],
    [['missing-session'], '{}'],
    [['../../etc/passwd'], '{}'],
    [['--meta'], '{}'],
    [['--meta', P.join(tmp, 'nope.json')], '{}'],
    [['--meta', write('bad.json', '{not json')], '{}'],
    [['--meta', write('nourl.json', '{"token":"t"}')], '{}'],
    [['--meta', write('https.json', '{"url":"file:///etc/passwd","token":"t"}')], '{}'],
    [['--meta', write('down.json', '{"url":"http://127.0.0.1:1/hooks/claude","token":"t"}')], '{}'],
    [['--meta', write('big.json', JSON.stringify({ url, token: 't' }))], Buffer.alloc((1 << 20) + 1, 'x')]
  ];
  for (const [args, input] of cases) {
    assert.deepStrictEqual(await run('ghostdev-hook', args, input, { GHOSTDEV_STATE_DIR: state }), { code: 0, out: '' }, JSON.stringify(args));
  }
  assert.strictEqual(received.length, before, 'nothing was posted, the event over 1 MiB included');
});

test('ghostdev-hook gives up on a server that does not answer', async () => {
  const stalled = http.createServer(() => { /* never answers */ });
  await new Promise((resolve) => stalled.listen(0, '127.0.0.1', resolve));
  const meta = P.join(tmp, 'stalled.json');
  fs.writeFileSync(meta, JSON.stringify({ url: `http://127.0.0.1:${stalled.address().port}/x`, token: 't' }));
  const began = Date.now();
  const r = await run('ghostdev-hook', ['--meta', meta], '{}');
  stalled.closeAllConnections();
  stalled.close();
  assert.deepStrictEqual(r, { code: 0, out: '' });
  const took = Date.now() - began;
  assert.ok(took >= 2500 && took < 4800, `took ${took} ms: inside the 5 s the hook is given`);
});

test('ghostdev-hook does not hang when stdin stays open', async () => {
  const openStdin = (args) => new Promise((resolve) => {
    const began = Date.now();
    const child = spawn(process.execPath, [P.join(BIN, 'ghostdev-hook'), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out, took: Date.now() - began }));
    child.stdin.on('error', () => {});
  });
  // Missing or invalid args exit at once without waiting for stdin.
  const noArgs = await openStdin([]);
  assert.deepStrictEqual({ code: noArgs.code, out: noArgs.out }, { code: 0, out: '' });
  assert.ok(noArgs.took < 1500, `expected immediate exit, took ${noArgs.took} ms`);

  // Valid meta with an unclosed stdin hits the overall deadline instead of hanging forever.
  const meta = P.join(tmp, 'open-stdin.json');
  fs.writeFileSync(meta, JSON.stringify({ url, token: 't' }));
  const stalled = await openStdin(['--meta', meta]);
  assert.deepStrictEqual({ code: stalled.code, out: stalled.out }, { code: 0, out: '' });
  assert.ok(stalled.took >= 3000 && stalled.took < 5000, `took ${stalled.took} ms: bounded by deadline`);
});

test('ghostdev-statusline SESSION reads the session\'s file from the state directory', async () => {
  const state = P.join(tmp, 'state');
  fs.writeFileSync(P.join(state, 'hooks', 'gw-1.statusline.json'), JSON.stringify({ url: url.replace('claude', 'statusline'), token: 'tok-s' }));
  const home = P.join(tmp, 'empty-home');
  fs.mkdirSync(home, { recursive: true });
  const r = await run('ghostdev-statusline', ['gw-1'], '{"model":{}}', { GHOSTDEV_STATE_DIR: state, HOME: home, CLAUDE_CONFIG_DIR: P.join(home, '.claude') });
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual([received.pop()].map((x) => [x.url, x.token, x.body]), [['/hooks/statusline?s=gw-1', 'tok-s', '{"model":{}}']]);
});

const settingsFor = async (platform, session, env = {}) => {
  const stateDir = P.join(tmp, `state-${platform}`);
  const hookSettings = createHookSettings({ cfg: { stateDir, env }, baseUrl: () => 'http://127.0.0.1:9090', platform });
  const file = await hookSettings.write({ session, token: 'tok', workspaceId: 'w1' }, null);
  return { hookSettings, stateDir, files: hookSettings.files(session), settings: JSON.parse(fs.readFileSync(file, 'utf8')) };
};

test('settings on win32 use the bare commands: no path, nothing to quote', async () => {
  const { settings, files } = await settingsFor('win32', 'gw-9');
  assert.strictEqual(settings.hooks.SessionStart[0].hooks[0].command, 'ghostdev-hook gw-9');
  assert.strictEqual(settings.statusLine.command, 'ghostdev-statusline gw-9');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(files.hook, 'utf8')), { url: 'http://127.0.0.1:9090/hooks/claude?s=gw-9', token: 'tok' });
  assert.ok(fs.existsSync(files.statusline));
  assert.strictEqual(settings.hooks.Stop[0].hooks[0].type, 'http');

  // Override env vars are honored and quoted on win32; unsafe characters are refused.
  const custom = await settingsFor('win32', 'gw-9', {
    GHOSTDEV_HOOK_BIN: 'C:\\custom\\my-hook.exe',
    GHOSTDEV_STATUSLINE_BIN: 'C:\\Program Files\\GhostDev\\my-sl.exe'
  });
  assert.strictEqual(custom.settings.hooks.SessionStart[0].hooks[0].command, '"C:\\custom\\my-hook.exe" gw-9');
  assert.strictEqual(custom.settings.statusLine.command, '"C:\\Program Files\\GhostDev\\my-sl.exe" gw-9');
  await assert.rejects(settingsFor('win32', 'gw-9', { GHOSTDEV_HOOK_BIN: 'C:\\%PATH%\\hook.exe' }), { code: 'EARGUNSAFE' });
});

test('ghostdev-hook and hook-settings reject DOS device names and invalid session names', async () => {
  const state = P.join(tmp, 'state-dev');
  fs.mkdirSync(P.join(state, 'hooks'), { recursive: true });
  const before = received.length;
  for (const dev of ['CON', 'NUL', 'AUX', 'PRN', 'COM1', 'LPT1']) {
    fs.writeFileSync(P.join(state, 'hooks', `${dev}.hook.json`), JSON.stringify({ url, token: 'tok-dev' }));
    assert.deepStrictEqual(await run('ghostdev-hook', [dev], '{}', { GHOSTDEV_STATE_DIR: state }), { code: 0, out: '' });
  }
  assert.strictEqual(received.length, before, 'DOS device session names are never opened or posted');

  await assert.rejects(settingsFor('win32', 'gw-1 & calc'), (e) => e.status === 400 && e.extra.code === 'session.badName');
  await assert.rejects(settingsFor('linux', 'gw-1 & calc'), (e) => e.status === 400 && e.extra.code === 'session.badName');
  await assert.rejects(settingsFor('win32', 'CON'), (e) => e.status === 400 && e.extra.code === 'session.badName');
  await assert.rejects(settingsFor('win32', 'COM1'), (e) => e.status === 400 && e.extra.code === 'session.badName');
});

test('settings on posix name node and the script by absolute path; GHOSTDEV_HOOK_BIN overrides it', async () => {
  const { settings, files } = await settingsFor('linux', 'gw-9');
  const quoted = (s) => `'${s}'`;
  assert.strictEqual(settings.hooks.SessionStart[0].hooks[0].command,
    [process.execPath, P.join(BIN, 'ghostdev-hook'), '--meta', files.hook].map((s) => (s === '--meta' ? s : quoted(s))).join(' '));
  assert.deepStrictEqual(Object.keys(settings.hooks)[0], 'SessionStart');

  const other = P.join(tmp, "my hook's");
  fs.writeFileSync(other, '');
  const custom = await settingsFor('linux', 'gw-8', { GHOSTDEV_HOOK_BIN: other });
  assert.ok(custom.settings.hooks.SessionStart[0].hooks[0].command.includes(`'${other.replace(/'/g, `'\\''`)}' --meta`));
});

test('a session started with the curl hook keeps working until it is removed', async () => {
  const { hookSettings, stateDir, files } = await settingsFor('linux', 'gw-new');
  // What an older server wrote for a session that is still running.
  const old = hookSettings.files('gw-old');
  const curlText = 'url = "http://127.0.0.1:9090/hooks/claude?s=gw-old"\nheader = "X-Ghostdev-Hook: t"\n';
  const oldSettings = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `curl -sS -m 3 -K '${old.curl}' --data-binary @- >/dev/null 2>&1 || true` }] }] } });
  fs.writeFileSync(old.curl, curlText);
  fs.writeFileSync(old.settings, oldSettings);

  await hookSettings.write({ session: 'gw-other', token: 'tok2', workspaceId: 'w1' }, null); // the new server at work
  assert.strictEqual(fs.readFileSync(old.curl, 'utf8'), curlText, 'its curl file is left alone');
  assert.strictEqual(fs.readFileSync(old.settings, 'utf8'), oldSettings, 'and so are its settings');
  assert.strictEqual(fs.existsSync(files.curl), false, 'new sessions get no curl file');

  await hookSettings.remove('gw-old');
  assert.deepStrictEqual(fs.readdirSync(P.join(stateDir, 'hooks')).filter((n) => n.startsWith('gw-old')), [], 'removing the session clears the old files too');
  await hookSettings.remove('gw-new');
  assert.deepStrictEqual(fs.readdirSync(P.join(stateDir, 'hooks')).filter((n) => n.startsWith('gw-new')), []);
});

test('agentEnv carries the state directory for the bare commands', () => {
  const base = { url: 'http://127.0.0.1:9090', workspaceId: 'w', token: 't', path: '/usr/bin', files: { cli: null, skillDir: null } };
  assert.strictEqual(agentEnv(Object.assign({ stateDir: '/var/lib/gd' }, base)).GHOSTDEV_STATE_DIR, '/var/lib/gd');
  assert.ok(!('GHOSTDEV_STATE_DIR' in agentEnv(base)));
});
