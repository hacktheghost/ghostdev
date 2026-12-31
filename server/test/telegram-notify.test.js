'use strict';
// Agent-to-human Telegram notifications: outbox writer, /agent/notify routes, CLI, and end-to-end
// delivery through telegram/bot.js against a local fake Telegram HTTP server.
const test = require('node:test');
const assert = require('node:assert');
const { assertMode } = require('./helpers/platform');
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');
const outbox = require('../modules/telegram-notify/outbox');
const B = require('../../telegram/bot.js');

const REPO = P.join(__dirname, '..', '..');
const CLI = P.join(REPO, 'bin', 'ghostdev');
const TOKEN = '888888:E2E-bot-token';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-notify-')); dirs.push(d); return d; };
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function writeHeartbeat(stateDir, overrides = {}) {
  const dir = outbox.outboxPath(stateDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hb = Object.assign({
    pid: process.pid,
    startedAt: Date.now() - 1000,
    updatedAt: Date.now(),
    bot: 'test_bot',
    privateChats: 1,
    agentNotify: true
  }, overrides);
  fs.writeFileSync(P.join(dir, outbox.HEARTBEAT_FILE), JSON.stringify(hb), { mode: 0o600 });
}

function clearHeartbeat(stateDir) {
  try { fs.unlinkSync(P.join(outbox.outboxPath(stateDir), outbox.HEARTBEAT_FILE)); } catch (e) {}
}

function runCli(env, args, { cwd, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout || stderr); } catch (e) {}
      resolve({ code, stdout, stderr, json });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function startFakeTelegram(onCall) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const ct = req.headers['content-type'] || '';
      const method = req.url.split('/').pop().split('?')[0];
      let body;
      if (ct.includes('application/json')) { try { body = JSON.parse(buf.toString('utf8')); } catch (e) { body = {}; } }
      else body = buf.toString('utf8');
      const rec = { method, contentType: ct, body, raw: buf };
      requests.push(rec);
      let reply = onCall ? onCall(rec) : null;
      if (!reply) {
        if (method === 'getMe') reply = { status: 200, body: { ok: true, result: { id: 1, is_bot: true, username: 'e2e_bot' } } };
        else if (method === 'getUpdates') {
          const timer = setTimeout(() => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: [] }));
          }, 250);
          req.on('close', () => clearTimeout(timer));
          return;
        } else reply = { status: 200, body: { ok: true, result: { message_id: requests.length } } };
      }
      res.writeHead(reply.status || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { apiBase: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => server.close(r)) };
}

// ---------------------------------------------------------------------------
// 1. Outbox writer unit tests
// ---------------------------------------------------------------------------
test('outbox writer writes atomically, checks bot heartbeat, refuses symlinks and prunes safely', async () => {
  const stateDir = tmp();
  const outside = tmp();
  const dir = outbox.outboxPath(stateDir);

  assert.strictEqual((await outbox.botStatus(stateDir)).running, false);

  const req = { id: 'a1b2c3d4e5f60708', workspaceId: 'ws1', text: 'hi', files: [] };
  const written = await outbox.writeRequest(stateDir, req);
  assertMode(dir, 0o700);
  assertMode(written.path, 0o600);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')), req);
  assert.deepStrictEqual(await outbox.readResult(stateDir, req.id), { id: req.id, status: 'pending' });

  // Heartbeat checks: fresh, stale, dead PID, disabled, symlink.
  writeHeartbeat(stateDir);
  assert.strictEqual((await outbox.botStatus(stateDir)).running, true);
  writeHeartbeat(stateDir, { updatedAt: Date.now() - 120000 });
  assert.deepStrictEqual(await outbox.botStatus(stateDir), { running: false, reason: 'stale' });
  writeHeartbeat(stateDir, { pid: 99999999 });
  assert.deepStrictEqual(await outbox.botStatus(stateDir), { running: false, reason: 'stale' });
  writeHeartbeat(stateDir, { agentNotify: false });
  assert.deepStrictEqual(await outbox.botStatus(stateDir), { running: false, reason: 'disabled' });

  // Symlink result file is ignored.
  const secret = P.join(outside, 'secret.json');
  fs.writeFileSync(secret, JSON.stringify({ status: 'sent', sentTo: 1 }));
  fs.symlinkSync(secret, P.join(dir, 'bbbbccccddddeeee.res.json'));
  assert.strictEqual(await outbox.readResult(stateDir, 'bbbbccccddddeeee'), null);

  // Pruning removes only old regular outbox entries, never symlinks or unrelated files.
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  const oldEntry = P.join(dir, '1111222233334444.res.json');
  const other = P.join(dir, 'keep.txt');
  fs.writeFileSync(oldEntry, '{}'); fs.utimesSync(oldEntry, old, old);
  fs.writeFileSync(other, 'keep'); fs.utimesSync(other, old, old);
  await outbox.pruneOutbox(dir);
  assert.ok(!fs.existsSync(oldEntry));
  assert.ok(fs.existsSync(other));
  assert.ok(fs.lstatSync(P.join(dir, 'bbbbccccddddeeee.res.json')).isSymbolicLink());
  assert.ok(fs.existsSync(secret));

  // Symlink outbox directory is refused.
  const badState = tmp();
  fs.symlinkSync(outside, outbox.outboxPath(badState));
  await assert.rejects(() => outbox.writeRequest(badState, req), { status: 500 });
});

// ---------------------------------------------------------------------------
// 2. Route tests (auth, validation, confinement, size limit, rate limits, disabled)
// ---------------------------------------------------------------------------
test('POST and GET /agent/notify enforce auth, validation, confinement, size and rate limits', async (ctx) => {
  const t = await createProjectBox('gdntf-', {
    GHOSTDEV_DELIVERY: 'off',
    GHOSTDEV_TELEGRAM_MAX_FILE_MB: '0.001', // ~1049 bytes for fast size limit testing
    GHOSTDEV_TELEGRAM_NOTIFY_PER_SESSION: '2',
    GHOSTDEV_TELEGRAM_NOTIFY_PER_HOUR: '3'
  });
  ctx.after(() => t.cleanup());

  const [a, b] = [await t.make('alpha'), await t.make('beta')];
  const stateDir = t.app().server.config.stateDir;
  const wsPath = (await t.app().workspace(a.id)).path;
  const filesRoot = t.box.root;
  const outside = tmp();

  const post = (who, body, headers = {}) => t.app().api('POST', '/agent/notify', {
    body,
    headers: Object.assign({ 'X-Ghostdev-Agent': who.token, 'X-Ghostdev': '0' }, headers)
  });
  const get = (who, id) => t.app().api('GET', `/agent/notify?id=${encodeURIComponent(id)}`, {
    headers: { 'X-Ghostdev-Agent': who.token }
  });

  // Auth checks: missing/bad token, browser header, proxy headers.
  assert.strictEqual((await t.app().post('/agent/notify', { text: 'hi' })).status, 401);
  assert.strictEqual((await t.app().api('POST', '/agent/notify', { body: { text: 'hi' }, headers: { 'X-Ghostdev-Agent': 'bad' } })).status, 401);
  assert.strictEqual((await post(a, { text: 'hi' }, { 'X-Forwarded-For': '10.0.0.1' })).status, 403);

  // Bot not running -> 503 immediately.
  let res = await post(a, { text: 'hello' });
  assert.deepStrictEqual([res.status, res.json.code], [503, 'notify.botDown']);

  // Bot running with 0 private chats -> 503.
  writeHeartbeat(stateDir, { privateChats: 0 });
  res = await post(a, { text: 'hello' });
  assert.deepStrictEqual([res.status, res.json.code], [503, 'notify.noPrivateChats']);

  // Bring bot heartbeat online with 1 private chat.
  writeHeartbeat(stateDir, { privateChats: 1 });

  // Validation errors (none of these consume rate limit).
  assert.deepStrictEqual([(await post(a, {})).status, (await post(a, {})).json.code], [400, 'notify.empty']);
  assert.strictEqual((await post(a, { text: '   ' })).status, 400);
  assert.strictEqual((await post(a, { text: 123 })).status, 400);
  assert.strictEqual((await post(a, { text: 'x'.repeat(4001) })).status, 400);
  assert.strictEqual((await post(a, { files: 'not-array' })).status, 400);
  assert.strictEqual((await post(a, { files: ['a', 'b', 'c', 'd', 'e', 'f'] })).status, 400);
  assert.strictEqual((await post(a, { files: [''] })).status, 400);
  assert.strictEqual((await post(a, { files: ['bad\0path'] })).status, 400);
  assert.deepStrictEqual([(await post(a, { files: ['missing.txt'] })).status, (await post(a, { files: ['missing.txt'] })).json.code], [404, 'notify.fileNotFound']);

  // Path confinement & file checks.
  const outsideFile = P.join(outside, 'secret.txt');
  fs.writeFileSync(outsideFile, 'nope');
  const escapeLink = P.join(wsPath, 'escape.txt');
  const brokenLink = P.join(wsPath, 'broken.txt');
  fs.symlinkSync(outsideFile, escapeLink);
  fs.symlinkSync(P.join(wsPath, 'nonexistent-target'), brokenLink);
  const emptyFile = P.join(wsPath, 'empty.txt');
  fs.writeFileSync(emptyFile, '');
  const bigFile = P.join(wsPath, 'big.bin');
  fs.writeFileSync(bigFile, Buffer.alloc(2048, 0x61));

  res = await post(a, { files: [outsideFile] });
  assert.deepStrictEqual([res.status, res.json.code], [403, 'fs.outsideRoot']);
  res = await post(a, { files: ['escape.txt'] });
  assert.deepStrictEqual([res.status, res.json.code], [403, 'fs.outsideRoot']);
  res = await post(a, { files: ['broken.txt'] });
  assert.deepStrictEqual([res.status, res.json.code], [403, 'fs.brokenLink']);
  res = await post(a, { files: [wsPath] });
  assert.deepStrictEqual([res.status, res.json.code], [400, 'notify.notFile']);
  res = await post(a, { files: ['empty.txt'] });
  assert.deepStrictEqual([res.status, res.json.code], [400, 'notify.emptyFile']);
  res = await post(a, { files: ['big.bin'] });
  assert.deepStrictEqual([res.status, res.json.code], [413, 'notify.fileTooLarge']);

  // Protected state files (even when stateDir is inside filesRoot) are refused.
  const tokenFile = P.join(stateDir, 'run', a.session, 'env', 'GHOSTDEV_TOKEN');
  res = await post(a, { files: [tokenFile] });
  assert.deepStrictEqual([res.status, res.json.code], [403, 'fs.outsideRoot']);
  res = await post(a, { files: [P.join(stateDir, 'state.json')] });
  assert.deepStrictEqual([res.status, res.json.code], [403, 'fs.outsideRoot']);

  // Valid regular file inside workspace (relative) + valid regular file inside filesRoot (absolute).
  const wsFile = P.join(wsPath, 'ok.txt');
  fs.writeFileSync(wsFile, 'hello from ws');
  const rootFile = P.join(filesRoot, 'shared.txt');
  fs.writeFileSync(rootFile, 'hello from root');

  const first = await post(a, { text: 'first note', files: ['ok.txt', rootFile] });
  assert.strictEqual(first.status, 200, first.text);
  assert.strictEqual(first.json.status, 'pending');
  assert.strictEqual(first.json.files.length, 2);

  // Workspace isolation on GET: beta cannot read alpha's notification.
  assert.strictEqual((await get(b, first.json.id)).status, 404);
  assert.strictEqual((await get(a, first.json.id)).json.status, 'pending');

  // If bot stops while pending, GET reports failed instead of pending forever.
  clearHeartbeat(stateDir);
  const stoppedView = await get(a, first.json.id);
  assert.deepStrictEqual([stoppedView.status, stoppedView.json.status, stoppedView.json.code], [200, 'failed', 'notify.botDown']);
  writeHeartbeat(stateDir, { privateChats: 1 });

  // Rate limits: per-session (max 2) and per-hour across all sessions (max 3).
  assert.strictEqual((await post(a, { text: 'second from a' })).status, 200);
  const aThird = await post(a, { text: 'third from a' });
  assert.deepStrictEqual([aThird.status, aThird.json.code, aThird.json.scope], [429, 'notify.rate', 'session']);
  assert.ok(aThird.json.retryAfter >= 1);

  // Session b can still send (global count becomes 3), then hits the hourly cap.
  assert.strictEqual((await post(b, { text: 'first from b' })).status, 200);
  const bSecond = await post(b, { text: 'second from b' });
  assert.deepStrictEqual([bSecond.status, bSecond.json.code, bSecond.json.scope], [429, 'notify.rate', 'hour']);

  // Disabled setting: GHOSTDEV_TELEGRAM_AGENT_NOTIFY=false -> 403 notify.disabled.
  await t.restart({ GHOSTDEV_DELIVERY: 'off', GHOSTDEV_TELEGRAM_AGENT_NOTIFY: 'false' });
  const c = await t.make('gamma');
  const disabledPost = await t.app().api('POST', '/agent/notify', {
    body: { text: 'hi' }, headers: { 'X-Ghostdev-Agent': c.token }
  });
  assert.deepStrictEqual([disabledPost.status, disabledPost.json.code], [403, 'notify.disabled']);
  const disabledGet = await t.app().api('GET', `/agent/notify?id=${first.json.id}`, {
    headers: { 'X-Ghostdev-Agent': c.token }
  });
  assert.deepStrictEqual([disabledGet.status, disabledGet.json.code], [403, 'notify.disabled']);
});

// ---------------------------------------------------------------------------
// 3. CLI + End-to-End tests (CLI -> server -> outbox -> bot -> fake Telegram HTTP server)
// ---------------------------------------------------------------------------
test('ghostdev notify CLI works end-to-end with bot and reports errors plainly', async (ctx) => {
  const t = await createProjectBox('gdntf-cli-', { GHOSTDEV_DELIVERY: 'off' });
  ctx.after(() => t.cleanup());

  const a = await t.make('alpha');
  const wsPath = (await t.app().workspace(a.id)).path;
  const stateDir = t.app().server.config.stateDir;
  const env = {
    PATH: process.env.PATH,
    GHOSTDEV_URL: `http://127.0.0.1:${t.app().port}`,
    GHOSTDEV_WS: t.envFile(a.session, 'GHOSTDEV_WS'),
    GHOSTDEV_TOKEN: t.envFile(a.session, 'GHOSTDEV_TOKEN')
  };

  // Usage errors (exit 2).
  assert.strictEqual((await runCli(env, ['notify'], { input: '' })).code, 2);
  assert.strictEqual((await runCli(env, ['notify', 'hi', '--timeout', 'abc'])).code, 2);
  assert.strictEqual((await runCli(env, ['notify', 'hi', '--file', ''])).code, 2);

  // Bot not running: fails immediately with plain error (does not wait forever).
  const start = Date.now();
  const down = await runCli(env, ['notify', 'are you there?']);
  assert.strictEqual(down.code, 1);
  assert.match(down.stderr, /Telegram service is not installed or not running/);
  assert.ok(Date.now() - start < 5000, 'returned promptly without hanging');

  // Start a real bot talking to a local fake Telegram HTTP server.
  let failNext = false;
  const tg = await startFakeTelegram((req) => {
    if (failNext && req.method === 'sendMessage') {
      failNext = false;
      return { status: 500, body: { ok: false, error_code: 500, description: 'Internal Server Error' } };
    }
    return null;
  });
  ctx.after(() => tg.close());

  const botCfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '777, -100555',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: t.box.root
  }, t.box.root);
  const bot = B.createBot(botCfg, { apiBase: tg.apiBase, log: () => {}, outboxPollMs: 40, heartbeatMs: 200 });
  const botRun = bot.run();
  ctx.after(async () => { await bot.stop(); await botRun; });

  await waitFor(() => fs.existsSync(P.join(outbox.outboxPath(stateDir), outbox.HEARTBEAT_FILE)));

  // 1. Text message via CLI -> sent only to private chat 777 (never group -100555).
  const r1 = await runCli(env, ['notify', 'Deploy finished']);
  assert.strictEqual(r1.code, 0, r1.stderr);
  assert.match(r1.stdout, /sent via Telegram \(1 private chat\(s\)\)/);
  const msgCalls = tg.requests.filter((r) => r.method === 'sendMessage');
  assert.strictEqual(msgCalls.length, 1);
  assert.strictEqual(msgCalls[0].body.chat_id, '777');
  assert.ok(msgCalls[0].body.text.includes('Deploy finished'));

  // 2. Relative --file from a subdirectory + second --file + --json.
  const sub = P.join(wsPath, 'artifacts');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(P.join(sub, 'preview.png'), Buffer.from('PNGDATA'));
  fs.writeFileSync(P.join(sub, 'summary.txt'), Buffer.from('all green'));

  tg.requests.length = 0;
  const r2 = await runCli(env, ['notify', 'Results ready', '--file', 'preview.png', '--file', 'summary.txt', '--json'], { cwd: sub });
  assert.strictEqual(r2.code, 0, r2.stderr);
  assert.strictEqual(r2.json.status, 'sent');
  assert.strictEqual(r2.json.sentTo, 1);
  assert.deepStrictEqual(r2.json.sent.map((f) => [f.name, f.kind]), [['preview.png', 'photo'], ['summary.txt', 'document']]);
  assert.deepStrictEqual(tg.requests.filter((r) => r.method.startsWith('send')).map((r) => r.method), ['sendMessage', 'sendPhoto', 'sendDocument']);

  // 3. Stdin text ("-") and file-only without text.
  tg.requests.length = 0;
  const r3 = await runCli(env, ['notify', '-'], { input: 'from stdin\n' });
  assert.strictEqual(r3.code, 0, r3.stderr);
  assert.ok(tg.requests.some((r) => r.method === 'sendMessage' && r.body.text.includes('from stdin')));

  tg.requests.length = 0;
  const r4 = await runCli(env, ['notify', '--file', 'preview.png'], { cwd: sub });
  assert.strictEqual(r4.code, 0, r4.stderr);
  assert.strictEqual(tg.requests.filter((r) => r.method === 'sendPhoto').length, 1);

  // 4. Missing file -> exit 4; outside root -> exit 3.
  assert.strictEqual((await runCli(env, ['notify', 'hi', '--file', 'nope.png'], { cwd: sub })).code, 4);
  const ext = P.join(tmp(), 'outside.txt');
  fs.writeFileSync(ext, 'no');
  assert.strictEqual((await runCli(env, ['notify', 'hi', '--file', ext])).code, 3);

  // 5. Telegram API failure -> exit 1 with error message.
  failNext = true;
  const r5 = await runCli(env, ['notify', 'will fail']);
  assert.strictEqual(r5.code, 1);
  assert.match(r5.stderr, /Internal Server Error/);

  // 6. Bot stops -> next CLI call reports plainly instead of waiting forever.
  await bot.stop();
  await botRun;
  const r6 = await runCli(env, ['notify', 'after stop']);
  assert.strictEqual(r6.code, 1);
  assert.match(r6.stderr, /Telegram service is not installed or not running/);

  // 7. Rate limit (exit 6) and disabled (exit 3) through the CLI.
  await t.restart({ GHOSTDEV_DELIVERY: 'off', GHOSTDEV_TELEGRAM_NOTIFY_PER_SESSION: '1' });
  const a2 = await t.make('rate-test');
  const env2 = {
    PATH: process.env.PATH,
    GHOSTDEV_URL: `http://127.0.0.1:${t.app().port}`,
    GHOSTDEV_WS: t.envFile(a2.session, 'GHOSTDEV_WS'),
    GHOSTDEV_TOKEN: t.envFile(a2.session, 'GHOSTDEV_TOKEN')
  };
  writeHeartbeat(t.app().server.config.stateDir, { privateChats: 1 });
  // Timeout 0s returns immediately after queueing (status pending -> timeout), consuming 1 slot.
  const firstPending = await runCli(env2, ['notify', 'one', '--timeout', '0']);
  assert.strictEqual(firstPending.code, 1);
  assert.match(firstPending.stderr, /timed out/);
  const limited = await runCli(env2, ['notify', 'two']);
  assert.strictEqual(limited.code, 6);
  assert.match(limited.stderr, /limit reached/);

  await t.restart({ GHOSTDEV_DELIVERY: 'off', GHOSTDEV_TELEGRAM_AGENT_NOTIFY: 'false' });
  const a3 = await t.make('off-test');
  const env3 = {
    PATH: process.env.PATH,
    GHOSTDEV_URL: `http://127.0.0.1:${t.app().port}`,
    GHOSTDEV_WS: t.envFile(a3.session, 'GHOSTDEV_WS'),
    GHOSTDEV_TOKEN: t.envFile(a3.session, 'GHOSTDEV_TOKEN')
  };
  const disabled = await runCli(env3, ['notify', 'nope']);
  assert.strictEqual(disabled.code, 3);
  assert.match(disabled.stderr, /turned off/);
});

test('a provider running out of money is told on Telegram; other notices are not, nor without the service', async () => {
  const { register } = require('../modules/telegram-notify');
  const stateDir = tmp();
  const { createEvents } = require('../lib/events');
  const events = createEvents();
  register({ HttpError: Error, cfg: { env: {}, stateDir, filesRoot: stateDir }, agentRoute() {}, route() {}, events, telegram: { provide() {} }, workspaces: { get: () => null } });
  const waiting = () => { try { return fs.readdirSync(outbox.outboxPath(stateDir)).filter((n) => n.endsWith('.req.json')); } catch (e) { return []; } };
  const low = { level: 'attention', title: 'DeepSeek', body: 'The balance of DeepSeek is 1.50 USD', code: 'provider.lowBalance' };
  events.emit('notice', low);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepStrictEqual(waiting(), []);
  writeHeartbeat(stateDir);
  events.emit('notice', { level: 'attention', title: 'x', body: 'y', code: 'session.approval' });
  events.emit('notice', low);
  const [name] = await waitFor(() => { const l = waiting(); return l.length && l; }, { what: 'the request' });
  assert.strictEqual(waiting().length, 1);
  const request = JSON.parse(fs.readFileSync(P.join(outbox.outboxPath(stateDir), name), 'utf8'));
  assert.deepStrictEqual([request.workspaceName, request.text], ['DeepSeek', low.body]);
});
