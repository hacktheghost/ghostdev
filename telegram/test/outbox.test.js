'use strict';
// Tests for the Telegram bot's agent-to-human outbox watcher against a real local fake Telegram HTTP server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const B = require('../bot.js');
const O = require('../outbox.js');

const TOKEN = '999999:TEST-secret-token';
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-tg-outbox-')); dirs.push(d); return d; };
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// Minimal multipart/form-data parser for verifying real FormData uploads sent to the fake Telegram server.
function parseMultipart(contentType, bodyBuf) {
  const m = /boundary=([^\s;]+)/i.exec(contentType || '');
  if (!m) return {};
  const boundary = Buffer.from(`--${m[1].replace(/^"|"$/g, '')}`);
  const fields = {};
  let pos = bodyBuf.indexOf(boundary);
  while (pos !== -1) {
    pos += boundary.length;
    if (bodyBuf[pos] === 45 && bodyBuf[pos + 1] === 45) break; // "--" end
    if (bodyBuf[pos] === 13 && bodyBuf[pos + 1] === 10) pos += 2;
    const headerEnd = bodyBuf.indexOf(Buffer.from('\r\n\r\n'), pos);
    if (headerEnd === -1) break;
    const headers = bodyBuf.subarray(pos, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const next = bodyBuf.indexOf(boundary, dataStart);
    if (next === -1) break;
    let dataEnd = next;
    if (bodyBuf[dataEnd - 2] === 13 && bodyBuf[dataEnd - 1] === 10) dataEnd -= 2;
    const data = bodyBuf.subarray(dataStart, dataEnd);
    const nameMatch = /name="([^"]+)"/.exec(headers);
    const fileMatch = /filename="([^"]+)"/.exec(headers);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
    if (nameMatch) {
      fields[nameMatch[1]] = fileMatch
        ? { filename: fileMatch[1], contentType: typeMatch ? typeMatch[1].trim() : '', data: Buffer.from(data) }
        : data.toString('utf8');
    }
    pos = next;
  }
  return fields;
}

// Local fake Telegram Bot API HTTP server.
async function startFakeTelegram(onCall) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const ct = req.headers['content-type'] || '';
      const method = req.url.split('/').pop().split('?')[0];
      const tokenMatch = /^\/bot([^/]+)\//.exec(req.url);
      let body;
      if (ct.includes('multipart/form-data')) body = parseMultipart(ct, buf);
      else if (ct.includes('application/json')) { try { body = JSON.parse(buf.toString('utf8')); } catch (e) { body = {}; } }
      else body = buf.toString('utf8');

      const record = { method, token: tokenMatch ? tokenMatch[1] : null, contentType: ct, body };
      requests.push(record);

      let reply = onCall ? onCall(record) : null;
      if (!reply) {
        if (method === 'getMe') reply = { status: 200, body: { ok: true, result: { id: 1, is_bot: true, username: 'fake_ghost_bot' } } };
        else if (method === 'getUpdates') {
          // Simulate long-polling so bot.run() does not spin tightly in tests.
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
  return {
    apiBase: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function writeReq(outboxDir, req) {
  fs.mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(P.join(outboxDir, `${req.id}.req.json`), JSON.stringify(req), { mode: 0o600 });
}

function readRes(outboxDir, id) {
  const file = P.join(outboxDir, `${id}.res.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail('condition not reached');
};

test('privateChatIds filters out groups, supergroups and channels', () => {
  assert.deepStrictEqual(O.privateChatIds(['42', '-100123456', '-55', '0', '999', 'abc']), ['42', '999']);
});

test('sends text to allowed private chats only and skips group chats', async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());

  const root = tmp();
  const stateDir = P.join(root, '.ghostdev');
  const logs = [];
  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '111, -100999, 222, -55',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: root
  }, root);
  const bot = B.createBot(cfg, { apiBase: tg.apiBase, log: (m) => logs.push(m) });

  writeReq(cfg.outboxDir, {
    id: 'aaaa1111bbbb2222',
    workspaceId: 'ws1',
    workspaceName: 'feat-auth',
    projectName: 'demo',
    text: 'Build **passed** <ok>',
    files: []
  });
  await bot.outboxOnce();

  const res = readRes(cfg.outboxDir, 'aaaa1111bbbb2222');
  assert.strictEqual(res.status, 'sent');
  assert.strictEqual(res.sentTo, 2);
  assert.strictEqual(res.workspaceId, 'ws1');
  assert.ok(!fs.existsSync(P.join(cfg.outboxDir, 'aaaa1111bbbb2222.req.json')));
  assert.ok(!fs.existsSync(P.join(cfg.outboxDir, 'aaaa1111bbbb2222.proc.json')));

  const sends = tg.requests.filter((r) => r.method === 'sendMessage');
  assert.strictEqual(sends.length, 2);
  assert.deepStrictEqual(sends.map((s) => s.body.chat_id), ['111', '222']);
  assert.strictEqual(sends[0].body.parse_mode, 'HTML');
  assert.ok(sends[0].body.text.includes('<b>[demo / feat-auth]</b>'));
  assert.ok(sends[0].body.text.includes('Build <b>passed</b> &lt;ok&gt;'));
  assert.strictEqual(sends[0].token, TOKEN);
});

test('fails cleanly when only group chats are allowlisted', async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());

  const root = tmp();
  const stateDir = P.join(root, '.ghostdev');
  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '-100999, -55',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: root
  }, root);
  const bot = B.createBot(cfg, { apiBase: tg.apiBase, log: () => {} });

  writeReq(cfg.outboxDir, { id: 'bbbb1111cccc2222', workspaceId: 'ws1', text: 'secret report', files: [] });
  await bot.outboxOnce();

  const res = readRes(cfg.outboxDir, 'bbbb1111cccc2222');
  assert.strictEqual(res.status, 'failed');
  assert.match(res.error, /no allowed private chats/i);
  assert.strictEqual(tg.requests.length, 0, 'never sends to group chats');
});

test('sends small images as photos, large images and other files as documents', async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());

  const root = tmp();
  const stateDir = P.join(root, '.ghostdev');
  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '42,-100',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: root,
    GHOSTDEV_TELEGRAM_MAX_FILE_MB: '1'
  }, root);
  // photoMaxBytes set to 200 bytes so we test the photo -> document threshold without huge buffers.
  const bot = B.createBot(cfg, { apiBase: tg.apiBase, log: () => {}, photoMaxBytes: 200 });

  const smallImg = P.join(root, 'shot.png');
  const bigImg = P.join(root, 'large.jpg');
  const docFile = P.join(root, 'report.txt');
  fs.writeFileSync(smallImg, Buffer.from('PNG-SMALL-DATA'));
  fs.writeFileSync(bigImg, Buffer.alloc(300, 0x42));
  fs.writeFileSync(docFile, Buffer.from('plain text report'));

  // 1. Single small image with short text -> sendPhoto with caption.
  writeReq(cfg.outboxDir, {
    id: 'cccc1111dddd2222', workspaceId: 'ws1', workspaceName: 'ui',
    text: 'Screenshot attached', files: [{ path: smallImg }]
  });
  await bot.outboxOnce();
  let res = readRes(cfg.outboxDir, 'cccc1111dddd2222');
  assert.strictEqual(res.status, 'sent');
  assert.deepStrictEqual(res.sent, [{ name: 'shot.png', kind: 'photo', size: 14 }]);
  const photoCall = tg.requests.find((r) => r.method === 'sendPhoto');
  assert.ok(photoCall);
  assert.strictEqual(photoCall.body.chat_id, '42');
  assert.strictEqual(photoCall.body.photo.filename, 'shot.png');
  assert.deepStrictEqual(photoCall.body.photo.data, Buffer.from('PNG-SMALL-DATA'));
  assert.ok(photoCall.body.caption.includes('Screenshot attached'));

  // 2. Single large image (above photoMaxBytes, within maxFileBytes) -> sendDocument.
  writeReq(cfg.outboxDir, {
    id: 'dddd1111eeee2222', workspaceId: 'ws1', workspaceName: 'ui',
    text: 'Hi-res image', files: [{ path: bigImg }]
  });
  await bot.outboxOnce();
  res = readRes(cfg.outboxDir, 'dddd1111eeee2222');
  assert.strictEqual(res.status, 'sent');
  assert.deepStrictEqual(res.sent, [{ name: 'large.jpg', kind: 'document', size: 300 }]);
  const docCalls = tg.requests.filter((r) => r.method === 'sendDocument');
  assert.strictEqual(docCalls.length, 1);
  assert.strictEqual(docCalls[0].body.document.filename, 'large.jpg');
  assert.strictEqual(docCalls[0].body.document.data.length, 300);

  // 3. Multiple files (photo + text document) -> sendMessage then sendPhoto + sendDocument.
  tg.requests.length = 0;
  writeReq(cfg.outboxDir, {
    id: 'eeee1111ffff2222', workspaceId: 'ws1', workspaceName: 'ui',
    text: 'Both files', files: [{ path: smallImg }, { path: docFile }]
  });
  await bot.outboxOnce();
  res = readRes(cfg.outboxDir, 'eeee1111ffff2222');
  assert.strictEqual(res.status, 'sent');
  assert.deepStrictEqual(tg.requests.map((r) => r.method), ['sendMessage', 'sendPhoto', 'sendDocument']);
  assert.strictEqual(tg.requests[2].body.document.filename, 'report.txt');
  assert.strictEqual(tg.requests[2].body.document.data.toString('utf8'), 'plain text report');
});

test('falls back from sendPhoto to sendDocument on Telegram photo dimension errors', async (t) => {
  const tg = await startFakeTelegram((req) => {
    if (req.method === 'sendPhoto') {
      return { status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' } };
    }
    return null;
  });
  t.after(() => tg.close());

  const root = tmp();
  const stateDir = P.join(root, '.ghostdev');
  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '42',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: root
  }, root);
  const bot = B.createBot(cfg, { apiBase: tg.apiBase, log: () => {} });
  const img = P.join(root, 'tall.png');
  fs.writeFileSync(img, Buffer.from('tall-image'));

  writeReq(cfg.outboxDir, { id: 'ffff1111aaaa2222', workspaceId: 'ws1', text: '', files: [{ path: img }] });
  await bot.outboxOnce();

  const res = readRes(cfg.outboxDir, 'ffff1111aaaa2222');
  assert.strictEqual(res.status, 'sent');
  assert.deepStrictEqual(res.sent, [{ name: 'tall.png', kind: 'document', size: 10 }]);
  assert.deepStrictEqual(tg.requests.map((r) => r.method), ['sendPhoto', 'sendDocument']);
});

test('records Telegram delivery failures without leaking the token', async (t) => {
  const tg = await startFakeTelegram((req) => {
    if (req.method === 'sendMessage') {
      return { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } };
    }
    return null;
  });
  t.after(() => tg.close());

  const root = tmp();
  const stateDir = P.join(root, '.ghostdev');
  const logs = [];
  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '42',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: root
  }, root);
  const bot = B.createBot(cfg, { apiBase: tg.apiBase, log: (m) => logs.push(m) });

  writeReq(cfg.outboxDir, { id: '1111222233334444', workspaceId: 'ws1', text: 'hello', files: [] });
  await bot.outboxOnce();

  const res = readRes(cfg.outboxDir, '1111222233334444');
  assert.strictEqual(res.status, 'failed');
  assert.match(res.error, /blocked by the user/);
  assert.ok(logs.every((l) => !l.includes(TOKEN)));
});

test('hostile outbox hardening: refuses symlinks, forged outside paths, and protects pruning (SEC-05)', async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());

  const root = tmp();
  const outside = tmp();
  const stateDir = P.join(root, '.ghostdev');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const secretFile = P.join(outside, 'secret.txt');
  fs.writeFileSync(secretFile, 'TOP-SECRET');
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(secretFile, old, old);

  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '42',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: root,
    GHOSTDEV_TELEGRAM_MAX_FILE_MB: '1'
  }, root);
  const logs = [];
  const bot = B.createBot(cfg, { apiBase: tg.apiBase, log: (m) => logs.push(m) });

  // 1. Outbox directory itself is a symlink -> refused, nothing touched in target dir.
  fs.symlinkSync(outside, cfg.outboxDir);
  await bot.outboxOnce();
  assert.deepStrictEqual(fs.readdirSync(outside), ['secret.txt']);
  assert.ok(logs.some((l) => l.includes('link')));
  fs.unlinkSync(cfg.outboxDir);

  // 2. Real outbox: symlink .req.json is refused and never read or unlinked.
  fs.mkdirSync(cfg.outboxDir, { recursive: true, mode: 0o700 });
  fs.symlinkSync(secretFile, P.join(cfg.outboxDir, '2222333344445555.req.json'));
  // Old regular outbox file should be pruned; non-matching regular file and symlink must stay.
  const oldRes = P.join(cfg.outboxDir, '9999888877776666.res.json');
  const keepNote = P.join(cfg.outboxDir, 'notes.txt');
  fs.writeFileSync(oldRes, '{}'); fs.utimesSync(oldRes, old, old);
  fs.writeFileSync(keepNote, 'keep'); fs.utimesSync(keepNote, old, old);
  fs.symlinkSync(secretFile, P.join(cfg.outboxDir, '8888777766665555.res.json'));

  await bot.outboxOnce();
  assert.strictEqual(tg.requests.length, 0);
  assert.ok(!fs.existsSync(oldRes), 'old regular outbox entry pruned');
  assert.ok(fs.existsSync(keepNote), 'non-outbox file untouched');
  assert.ok(fs.lstatSync(P.join(cfg.outboxDir, '8888777766665555.res.json')).isSymbolicLink(), 'symlink untouched');
  assert.ok(fs.existsSync(secretFile), 'symlink target untouched');
  fs.unlinkSync(P.join(cfg.outboxDir, '2222333344445555.req.json'));

  // 3. Forged request pointing outside filesRoot -> refused.
  writeReq(cfg.outboxDir, { id: '3333444455556666', workspaceId: 'ws1', text: 'steal', files: [{ path: secretFile }] });
  await bot.outboxOnce();
  let res = readRes(cfg.outboxDir, '3333444455556666');
  assert.strictEqual(res.status, 'failed');
  assert.match(res.error, /outside allowed root/);
  assert.strictEqual(tg.requests.length, 0);

  // 4. Forged request pointing to a symlink inside filesRoot -> refused.
  const innerLink = P.join(root, 'escape.txt');
  fs.symlinkSync(secretFile, innerLink);
  writeReq(cfg.outboxDir, { id: '4444555566667777', workspaceId: 'ws1', text: 'escape', files: [{ path: innerLink }] });
  await bot.outboxOnce();
  res = readRes(cfg.outboxDir, '4444555566667777');
  assert.strictEqual(res.status, 'failed');
  assert.match(res.error, /symlink|non-regular/);
  assert.strictEqual(tg.requests.length, 0);

  // 5. Forged request pointing to a protected state file (state.json / run token) -> refused.
  const stateJson = P.join(stateDir, 'state.json');
  fs.writeFileSync(stateJson, '{"secret":1}');
  writeReq(cfg.outboxDir, { id: '5555666677778888', workspaceId: 'ws1', text: 'state', files: [{ path: stateJson }] });
  await bot.outboxOnce();
  res = readRes(cfg.outboxDir, '5555666677778888');
  assert.strictEqual(res.status, 'failed');
  assert.match(res.error, /protected state path/);
  assert.strictEqual(tg.requests.length, 0);

  // 6. Forged request pointing to a directory -> refused.
  writeReq(cfg.outboxDir, { id: '6666777788889999', workspaceId: 'ws1', text: 'dir', files: [{ path: root }] });
  await bot.outboxOnce();
  res = readRes(cfg.outboxDir, '6666777788889999');
  assert.strictEqual(res.status, 'failed');
  assert.match(res.error, /non-regular/);
  assert.strictEqual(tg.requests.length, 0);
});

test('live watcher writes heartbeat, delivers new requests, recovers .proc.json, and cleans up on stop', async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());

  const root = tmp();
  const stateDir = P.join(root, '.ghostdev');
  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '42,-100',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: root
  }, root);

  // Pre-seed a crashed in-flight .proc.json so startup recovery marks it failed without re-sending.
  fs.mkdirSync(cfg.outboxDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(P.join(cfg.outboxDir, 'dead0000beef1111.proc.json'), JSON.stringify({ id: 'dead0000beef1111', workspaceId: 'ws1', text: 'old' }));

  const bot = B.createBot(cfg, { apiBase: tg.apiBase, log: () => {}, outboxPollMs: 50, heartbeatMs: 100 });
  const running = bot.run();
  t.after(async () => { await bot.stop(); await running; });

  const hbPath = P.join(cfg.outboxDir, 'bot.json');
  const hb = await waitFor(() => fs.existsSync(hbPath) && JSON.parse(fs.readFileSync(hbPath, 'utf8')));
  assert.strictEqual(hb.bot, 'fake_ghost_bot');
  assert.strictEqual(hb.privateChats, 1);
  assert.strictEqual(hb.agentNotify, true);

  const recovered = await waitFor(() => readRes(cfg.outboxDir, 'dead0000beef1111'));
  assert.strictEqual(recovered.status, 'failed');
  assert.match(recovered.error, /restarted/);

  // Write a live request while the bot is running; watcher/poller picks it up automatically.
  writeReq(cfg.outboxDir, { id: 'cafe0000babe1111', workspaceId: 'ws1', workspaceName: 'live', text: 'Live ping', files: [] });
  const liveRes = await waitFor(() => readRes(cfg.outboxDir, 'cafe0000babe1111'));
  assert.strictEqual(liveRes.status, 'sent');
  assert.strictEqual(liveRes.sentTo, 1);

  await bot.stop();
  await running;
  assert.ok(!fs.existsSync(hbPath), 'heartbeat removed on clean stop');
});

test('GHOSTDEV_TELEGRAM_AGENT_NOTIFY=false disables outbox watching and heartbeat', async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());

  const root = tmp();
  const stateDir = P.join(root, '.ghostdev');
  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN,
    GHOSTDEV_TELEGRAM_CHAT_IDS: '42',
    GHOSTDEV_STATE_DIR: stateDir,
    GHOSTDEV_FILES_ROOT: root,
    GHOSTDEV_TELEGRAM_AGENT_NOTIFY: 'false'
  }, root);
  assert.strictEqual(cfg.agentNotify, false);

  const bot = B.createBot(cfg, { apiBase: tg.apiBase, log: () => {} });
  writeReq(cfg.outboxDir, { id: '7777888899990000', workspaceId: 'ws1', text: 'should not send', files: [] });
  await bot.outboxOnce();
  assert.strictEqual(readRes(cfg.outboxDir, '7777888899990000'), null);
  assert.strictEqual(tg.requests.length, 0);
});

test('files of the folders the server allows beside the files root are sent, the list itself is not', () => {
  const dir = fs.realpathSync(tmp());
  const [filesRoot, stateDir, extra, other] = ['root', 'state', 'extra', 'other'].map((n) => { const p = P.join(dir, n); fs.mkdirSync(p); return p; });
  for (const d of [extra, other]) fs.writeFileSync(P.join(d, 'a.txt'), 'hello');
  const read = (file) => O.readVerifiedFile(file, { filesRoot, stateDir, maxFileBytes: 1000 });
  assert.throws(() => read(P.join(extra, 'a.txt')), /outside allowed root/);
  const list = P.join(stateDir, 'roots', 'roots.json');
  fs.mkdirSync(P.dirname(list));
  fs.writeFileSync(list, JSON.stringify({ version: 1, user: [{ path: extra }], config: ['/', 'relative'] }));
  assert.ok(read(P.join(extra, 'a.txt')));
  assert.throws(() => read(P.join(other, 'a.txt')), /outside allowed root/);
  assert.throws(() => O.readVerifiedFile(list, { filesRoot: dir, stateDir, maxFileBytes: 1000 }), /protected state path/);
});
