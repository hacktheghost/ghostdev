'use strict';
// bin/ghostdev-statusline and the usage numbers taken from what it sends.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { WIN } = require('./helpers/platform');
const { createUsage } = require('../lib/usage');

const BIN = P.join(__dirname, '..', '..', 'bin', 'ghostdev-statusline');
const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdsl-'));
const received = [];
let server, meta, config;

test.before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ url: req.url, token: req.headers['x-ghostdev-hook'], body });
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  meta = P.join(tmp, 'meta.json');
  fs.writeFileSync(meta, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/hooks/statusline?s=x`, token: 'tok' }));
  config = P.join(tmp, 'config');
  fs.mkdirSync(config);
});
test.after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const userStatusLine = (command) => fs.writeFileSync(P.join(config, 'settings.json'),
  JSON.stringify(command === null ? {} : { statusLine: { type: 'command', command } }));

function runOnce(input, { metaFile = meta, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, metaFile], {
      env: Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: config }, env)
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(input);
  });
}

// The wrapper gives the user's command 10 seconds. On a Windows runner a start of Git Bash was seen
// to hang (once, ci run 53003978093), and then the wrapper rightly prints nothing: that outcome,
// and no other failure, is tried once more.
async function run(input, options) {
  const from = Date.now();
  const result = await runOnce(input, options);
  if (!WIN || Date.now() - from < 10000 || result.code !== 1 || result.out) return result;
  console.log('[statusline.test] Git Bash did not start in 10 seconds; tried once more');
  return runOnce(input, options);
}

const INPUT = JSON.stringify({ model: { display_name: 'M' }, cost: { total_cost_usd: 1 } });

test('the input is forwarded with the token and the user\'s own status line is printed', async () => {
  userStatusLine('read -r line; echo "user: ${#line}"; echo second line');
  received.length = 0;
  const result = await run(INPUT);
  assert.deepStrictEqual(result, { code: 0, out: `user: ${INPUT.length}\nsecond line\n` });
  assert.strictEqual(received.length, 1);
  assert.deepStrictEqual([received[0].token, received[0].body], ['tok', INPUT]);
});

test('without a server, a settings file or a command it stays quiet and does not fail', async () => {
  userStatusLine('echo still here');
  const down = P.join(tmp, 'down.json');
  fs.writeFileSync(down, JSON.stringify({ url: 'http://127.0.0.1:1/hooks', token: 't' }));
  assert.deepStrictEqual(await run(INPUT, { metaFile: down }), { code: 0, out: 'still here\n' });
  assert.deepStrictEqual(await run(INPUT, { metaFile: P.join(tmp, 'absent') }), { code: 0, out: 'still here\n' });
  userStatusLine(null);
  assert.deepStrictEqual(await run(INPUT), { code: 0, out: '' });
  fs.rmSync(P.join(config, 'settings.json'));
  assert.deepStrictEqual(await run(INPUT), { code: 0, out: '' });
});

test('a failing user command keeps its status, and the wrapper never calls itself', async () => {
  userStatusLine('echo partial; exit 4');
  assert.deepStrictEqual(await run(INPUT), { code: 4, out: 'partial\n' });
  userStatusLine(`'${process.execPath}' '${BIN}' '${meta}'`);
  received.length = 0;
  assert.deepStrictEqual(await run(INPUT), { code: 0, out: '' });
  assert.strictEqual(received.length, 2, 'the inner copy reports but does not recurse');
});

test('a project status line wins over the user\'s, local settings first', async () => {
  userStatusLine('echo user');
  const local = P.join(tmp, 'settings.local.json');
  const shared = P.join(tmp, 'settings.json');
  const listed = P.join(tmp, 'project.json');
  fs.writeFileSync(listed, JSON.stringify({ url: 'http://127.0.0.1:1/', token: 't', projectSettings: [local, shared] }));
  const line = (file, text) => fs.writeFileSync(file, JSON.stringify(text ? { statusLine: { type: 'command', command: `echo ${text}` } } : { model: 'x' }));
  const printed = async () => (await run(INPUT, { metaFile: listed })).out;
  assert.strictEqual(await printed(), 'user\n', 'no project settings');
  line(shared, 'shared');
  assert.strictEqual(await printed(), 'shared\n');
  line(local, 'local');
  assert.strictEqual(await printed(), 'local\n');
  line(local, null);
  assert.strictEqual(await printed(), 'shared\n', 'a file without a status line is passed over');
  fs.writeFileSync(shared, '{ broken');
  assert.strictEqual(await printed(), 'user\n');
});

test('usage keeps per-session numbers and the latest account limits', () => {
  const state = {};
  const emitted = [];
  const patched = [];
  const usage = createUsage({
    store: { get: (k) => state[k], set: (k, v) => { state[k] = v; } },
    events: { emit: (type, payload) => emitted.push([type, payload]) },
    launches: { patch: (session, fields) => patched.push([session, fields.usage]) }
  });
  const later = Math.floor(Date.now() / 1000) + 3600;
  const launch = { session: 's', usage: null };
  usage.record(launch, {
    model: { id: 'x' }, cost: { total_cost_usd: 0.5 }, context_window: { used_percentage: null },
    rate_limits: { five_hour: { used_percentage: 10, resets_at: later } }
  });
  assert.deepStrictEqual(patched, [['s', { contextPct: null, costUsd: 0.5, model: 'x' }]]);
  const { services, ...plain } = usage.get();
  assert.deepStrictEqual(plain, { fiveHour: { pct: 10, resetsAt: later }, sevenDay: null, antigravity: null, qwen: null });
  assert.deepStrictEqual(services.map((s) => [s.id, s.limits.map((l) => [l.id, l.pct, l.state])]), [['claude', [['five_hour', 10, 'ok']]]]);
  usage.record(launch, { rate_limits: { seven_day: { used_percentage: 3, resets_at: later } } });
  assert.strictEqual(usage.get().fiveHour.pct, 10, 'a window that is not reported is kept');
  usage.record(launch, {});
  assert.strictEqual(emitted.filter(([type]) => type === 'usage').length, 2);
  usage.record(launch, { rate_limits: { five_hour: { used_percentage: 99, resets_at: 1000 } } });
  assert.strictEqual(usage.get().fiveHour, null, 'an already reset window is not shown');
});
