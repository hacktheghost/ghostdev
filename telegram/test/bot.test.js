'use strict';
// No network: fetch is faked, and "claude" is a small script written to a temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const B = require('../bot.js');

const TOKEN = '123456:SECRET-token';
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(P.join(os.tmpdir(), 'gdbot-')); dirs.push(d); return d; };
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// Echoes what it received; a prompt of "hang" starts a grandchild and never ends.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let prompt = '';
process.stdin.on('data', (c) => { prompt += c; }).on('end', () => {
  fs.appendFileSync('calls.jsonl', JSON.stringify({ args, prompt, env: Object.keys(process.env) }) + '\\n');
  if (args.includes('stale-id')) {
    out({ type: 'result', is_error: true, errors: ['No conversation found with session ID: stale-id'], startup_failure_reason: 'resume_target_not_found' });
    process.exit(1);
  }
  out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
  if (prompt === 'hang') {
    const child = require('child_process').spawn('sleep', ['60'], { stdio: 'inherit' });
    fs.writeFileSync('pid', String(child.pid));
    return setInterval(() => {}, 1000);
  }
  out({ type: 'result', subtype: 'success', result: 'echo: ' + prompt, permission_denials: [{ tool_name: 'Bash' }] });
});
`;

function harness({ sessions = [], env = {}, reply, server } = {}) {
  const dir = tmp();
  const bin = P.join(dir, 'claude');
  fs.writeFileSync(bin, FAKE_CLAUDE, { mode: 0o755 });
  const cfg = B.loadConfig({
    GHOSTDEV_TELEGRAM_TOKEN: TOKEN, GHOSTDEV_TELEGRAM_CHAT_IDS: '42,-100', GHOSTDEV_TELEGRAM_CLAUDE_BIN: bin, ...env
  }, dir);
  const calls = [];
  const logs = [];
  const updates = [];
  const respond = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => Buffer.from('img') });
  const fakeFetch = async (url, init = {}) => {
    if (url.startsWith('http://127.0.0.1:')) {
      const path = url.replace(/^http:\/\/[^/]+/, '');
      calls.push({ method: 'stats ' + path, body: Buffer.isBuffer(init.body) ? init.body : init.body && JSON.parse(init.body), headers: init.headers });
      const own = server && server(path, init);
      if (own) return respond(own, own.status || 200);
      if (path === '/sessions') return respond(sessions);
      if (path.startsWith('/sessions/peek')) return respond({ text: 'Do you want to proceed? <y>' });
      return respond({ ok: true });
    }
    if (url.includes('/file/bot')) return respond(null);
    const method = url.split('/').pop();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ method, body });
    const custom = reply && reply(method, body);
    if (custom) return respond(custom, custom.error_code || 200);
    if (method === 'getUpdates') return respond({ ok: true, result: updates.splice(0) });
    if (method === 'getFile') return respond({ ok: true, result: { file_path: 'photos/a.jpg' } });
    return respond({ ok: true, result: { message_id: calls.length } });
  };
  const bot = B.createBot(cfg, {
    fetch: fakeFetch, log: (m) => logs.push(m), killGraceMs: 200, albumMs: 20, sleep: () => new Promise((r) => setImmediate(r)),
    env: { PATH: process.env.PATH, TELEGRAM_BOT_TOKEN: TOKEN, GHOSTDEV_PROXMOX_TOKEN_SECRET: 'x', KEEP: '1' }
  });
  let id = 0;
  const feed = async (...items) => {
    for (const item of items) updates.push({ update_id: ++id, ...item });
    await bot.pollOnce();
    await bot.idle();
  };
  const message = (text, extra = {}) => ({ message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text, ...extra } });
  const sent = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text);
  const runs = () => {
    try { return fs.readFileSync(P.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch (e) { return []; }
  };
  return { dir, cfg, bot, calls, logs, feed, message, sent, runs };
}

const waitFor = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail('condition not reached');
};

test('splitMessage respects the limit and splits on lines', () => {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
  const parts = B.splitMessage(text, 500);
  assert.ok(parts.every((p) => p.length <= 500));
  assert.strictEqual(parts.join('\n'), text);
  assert.ok(B.splitMessage('y'.repeat(10000)).every((p) => p.length <= 4000));
  assert.deepStrictEqual(B.splitMessage(''), ['(empty)']);
});

test('splitMessage keeps code fences balanced', () => {
  const text = 'intro\n```js\n' + 'const a = 1;\n'.repeat(100) + '```\noutro';
  const parts = B.splitMessage(text, 300);
  assert.ok(parts.length > 2);
  for (const part of parts) {
    assert.ok(part.length <= 300);
    assert.strictEqual((part.match(/^```/gm) || []).length % 2, 0, part);
  }
  assert.ok(parts[1].startsWith('```js\n'));
});

test('splitMessage does not cut surrogate pairs', () => {
  for (const part of B.splitMessage('a' + '🚀'.repeat(400), 200)) assert.strictEqual(part, Buffer.from(part).toString());
});

test('toHtml escapes and formats', () => {
  assert.strictEqual(B.toHtml('a < b & **c** `x<y>`'), 'a &lt; b &amp; <b>c</b> <code>x&lt;y&gt;</code>');
  assert.strictEqual(B.toHtml('# Title'), '<b>Title</b>');
  assert.strictEqual(B.toHtml('```sh\n**a** <b>\n```'), '<pre><code class="language-sh">**a** &lt;b&gt;</code></pre>');
  assert.strictEqual(B.toHtml('```\nunclosed'), '<pre><code>unclosed</code></pre>');
});

test('loadConfig defaults are safe and tolerate junk', () => {
  const d = B.loadConfig({}, '/h');
  assert.deepStrictEqual([d.permissionMode, d.timeoutMin, d.notify, d.notifyAfterMs, d.statsUrl],
    ['default', 30, false, 60000, 'http://127.0.0.1:9090']);
  const c = B.loadConfig({
    TELEGRAM_CHAT_ID: '1 # me, -100, junk', GHOSTDEV_TELEGRAM_PERMISSION_MODE: 'yolo',
    GHOSTDEV_TELEGRAM_TIMEOUT_MIN: 'abc', GHOSTDEV_TELEGRAM_LANG: 'es_MX'
  }, '/h');
  assert.deepStrictEqual(c.chatIds, ['1', '-100']);
  assert.deepStrictEqual([c.permissionMode, c.timeoutMin, c.lang], ['default', 30, 'es']);
  assert.strictEqual(c.warnings.length, 2);
});

test('state file is atomic, private and survives corruption', () => {
  const file = P.join(tmp(), 's.json');
  assert.strictEqual(B.loadState(file).offset, 0);
  B.saveState(file, { offset: 7, chats: {}, queue: [{ chatId: '1', text: 'a' }, null], running: null });
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(B.loadState(file).offset, 7);
  assert.strictEqual(B.loadState(file).queue.length, 1);
  assert.deepStrictEqual(fs.readdirSync(P.dirname(file)), ['s.json']);
  fs.writeFileSync(file, '{oops');
  assert.strictEqual(B.loadState(file).offset, 0);
  assert.ok(fs.existsSync(file + '.corrupt'));
});

test('both languages have the same strings', () => {
  assert.deepStrictEqual(Object.keys(B.STR.es).sort(), Object.keys(B.STR.en).sort());
  assert.deepStrictEqual(Object.keys(B.STR.es.states).sort(), Object.keys(B.STR.en.states).sort());
});

test('commands, paths and other bots', () => {
  assert.deepStrictEqual(B.parseCommand('/cwd  /tmp/x', 'me'), { cmd: '/cwd', arg: '/tmp/x' });
  assert.strictEqual(B.parseCommand('/etc/hosts is wrong', 'me'), null);
  assert.strictEqual(B.parseCommand('/new@other', 'me').cmd, null);
});

test('allowlist covers private chats and group members', () => {
  const ids = ['42', '-100'];
  assert.ok(B.isAllowed(ids, { id: 42, type: 'private' }));
  assert.ok(B.isAllowed(ids, { id: -100, type: 'group' }, { id: 42 }));
  assert.ok(!B.isAllowed(ids, { id: -100, type: 'group' }, { id: 7 }));
  assert.ok(!B.isAllowed(ids, { id: 7, type: 'private' }, { id: 42 }));
  assert.ok(!B.isAllowed(ids, undefined));
});

test('line reader handles split chunks and drops oversized lines', () => {
  const got = [];
  const reader = B.createLineReader((e) => got.push(e.n), 20);
  const bytes = Buffer.from('{"n":"é"}\n{"n":2}\nnot json\n');
  for (const b of bytes) reader.push(Buffer.from([b]));
  reader.push(Buffer.from('{"n":"' + 'x'.repeat(50)));
  reader.push(Buffer.from('x"}\n{"n":3}'));
  reader.end();
  assert.deepStrictEqual(got, ['é', 2, 3]);
});

test('notifier announces once, after a long busy stretch and a confirming poll', () => {
  const tracker = new Map();
  const step = (claude, since, now) => B.notifyStep(tracker, [{ name: 'a', claude, since }], now, 60000).length;
  assert.strictEqual(step('input', 1, 1), 0);            // was never busy
  assert.strictEqual(step('busy', 1000, 1000), 0);
  assert.strictEqual(step('perms', 100000, 100000), 0);  // first sight
  assert.strictEqual(step('perms', 100000, 110000), 1);
  assert.strictEqual(step('perms', 100000, 120000), 0);
  assert.strictEqual(step('busy', 130000, 130000), 0);   // short stretch
  assert.strictEqual(step('input', 140000, 140000), 0);
  assert.strictEqual(step('input', 140000, 150000), 0);
  assert.strictEqual(step('shell', 160000, 160000), 0);
});

test('notifier: a dialog and a failure are news, a finished turn only if asked for', () => {
  const run = (sessions, options) => {
    const tracker = new Map();
    const at = (now, s) => B.notifyStep(tracker, [s], now, 1000, options).length;
    at(1000, { name: 'a', claude: 'busy', since: 1000, attention: null });
    return sessions.map(([now, s]) => at(now, Object.assign({ name: 'a' }, s)));
  };
  const twice = (s) => [[10000, s], [20000, s]];
  const needs = { claude: 'perms', since: 9000, attention: 'needs-you' };
  const failed = { claude: 'input', since: 9000, attention: 'error' };
  const finished = { claude: 'input', since: 9000, attention: 'finished', quietFinish: false };
  assert.deepStrictEqual(run(twice(needs)), [0, 1]);
  assert.deepStrictEqual(run(twice(failed)), [0, 1]);
  assert.deepStrictEqual(run(twice(finished)), [0, 0]);
  assert.deepStrictEqual(run(twice(finished), { finished: true }), [0, 1]);
  assert.deepStrictEqual(run(twice(Object.assign({}, finished, { quietFinish: true })), { finished: true }), [0, 0]);
  // Not told apart yet: wait for it. Interrupted (never told apart): forget the turn.
  const unsure = { claude: 'input', since: 9000, attention: null };
  assert.deepStrictEqual(run([[10000, unsure], ...twice(finished)], { finished: true }), [0, 0, 1]);
  assert.deepStrictEqual(run([[40000, unsure], [50000, needs], [60000, needs]]), [0, 0, 0]);
});

test('file names are sanitised', () => {
  assert.strictEqual(B.safeFileName('../../.bash rc'), 'bash_rc');
  assert.strictEqual(B.safeFileName('..'), 'file');
});

test('runs a prompt via stdin without leaking secrets, then resumes', async () => {
  const h = harness();
  await h.feed(h.message('--help me'));
  await h.feed(h.message('again'));
  const [first, second] = h.runs();
  assert.strictEqual(first.prompt, '--help me');
  assert.ok(!first.args.includes('--help me'));
  assert.strictEqual(first.args[first.args.indexOf('--permission-mode') + 1], 'default');
  assert.ok(first.env.includes('KEEP'));
  assert.ok(!first.env.some((k) => /TOKEN|SECRET/.test(k)));
  assert.deepStrictEqual(second.args.slice(-2), ['--resume', 'sess-1']);
  assert.ok(h.sent().some((t) => t.startsWith('echo: --help me') && t.includes('Bash')));
});

test('strangers and non-allowlisted group members are ignored', async () => {
  const h = harness();
  await h.feed(
    { message: { chat: { id: 7, type: 'private' }, from: { id: 7 }, text: 'rm' } },
    { message: { chat: { id: -100, type: 'group' }, from: { id: 7 }, text: 'rm' } },
    { callback_query: { id: 'q', from: { id: 7 }, message: { chat: { id: 7, type: 'private' } }, data: 'k|1|0|a' } }
  );
  assert.deepStrictEqual(h.runs(), []);
  assert.deepStrictEqual(h.calls.map((c) => c.method), ['getUpdates']);
  assert.strictEqual(h.logs.filter((l) => l.startsWith('DENIED')).length, 3);
  assert.strictEqual(h.bot.state.offset, 4);
  assert.strictEqual(B.loadState(h.cfg.stateFile).offset, 4);
});

test('a lost session is retried once on a new one', async () => {
  const h = harness();
  fs.writeFileSync(h.cfg.stateFile, JSON.stringify({ chats: { 42: { sessionId: 'stale-id', workdir: h.dir } } }));
  const again = B.createBot(h.cfg, { fetch: async (url, init) => {
    const method = url.split('/').pop();
    const result = method === 'getUpdates' ? [{ update_id: 1, ...h.message('hi') }] : { message_id: 1 };
    h.calls.push({ method, body: init.body && JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  }, log: () => {}, env: { PATH: process.env.PATH } });
  await again.pollOnce();
  await again.idle();
  assert.strictEqual(h.runs().length, 2);
  assert.ok(!h.runs()[1].args.includes('--resume'));
  assert.ok(h.sent().some((t) => t.startsWith('echo: hi')));
});

test('/stop kills the whole process group and clears the queue', async () => {
  const h = harness();
  const first = h.feed(h.message('hang'), h.message('queued'));
  const pidFile = P.join(h.dir, 'pid');
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await h.feed(h.message('/stop'));
  await first;
  await waitFor(() => { try { return /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch (e) { return true; } });
  assert.strictEqual(h.runs().length, 1);
  assert.ok(h.sent().includes(B.STR.en.stoppedNote));
  assert.strictEqual(h.bot.state.running, null);
});

test('a shutdown leaves the job recorded and does not rerun it', async () => {
  const h = harness();
  const first = h.feed(h.message('hang'));
  await waitFor(() => fs.existsSync(P.join(h.dir, 'pid')));
  await h.bot.stop();
  await first;
  assert.strictEqual(B.loadState(h.cfg.stateFile).running.text, 'hang');
});

test('photos are saved in the working directory and passed as a path', async () => {
  const h = harness();
  await h.feed(h.message(undefined, { photo: [{ file_id: 's' }, { file_id: 'big' }], caption: 'what is this' }));
  const [run] = h.runs();
  const path = run.prompt.match(/\[Attached file: (.+)\]/)[1];
  assert.ok(run.prompt.startsWith('what is this'));
  assert.ok(path.startsWith(P.join(h.dir, '.ghostdev-inbox') + P.sep));
  assert.strictEqual(fs.readFileSync(path, 'utf8'), 'img');
  assert.strictEqual(h.calls.find((c) => c.method === 'getFile').body.file_id, 'big');
});

test('an inbox that is a link is refused, and pruning removes only old attachments (SEC-05)', async () => {
  const h = harness();
  const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  const elsewhere = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-tg-else-'));
  fs.writeFileSync(P.join(elsewhere, 'id_ed25519'), 'key');
  fs.utimesSync(P.join(elsewhere, 'id_ed25519'), old, old);
  fs.symlinkSync(elsewhere, P.join(h.dir, '.ghostdev-inbox'));
  await h.feed(h.message(undefined, { photo: [{ file_id: 'big' }], caption: 'look' }));
  assert.strictEqual(h.runs().length, 0, 'nothing was passed to Claude');
  assert.deepStrictEqual(fs.readdirSync(elsewhere), ['id_ed25519'], 'nothing deleted or written through the link');
  assert.ok(h.sent().some((text) => text.includes('is a link')));

  // A real inbox: old attachments go, anything else in it stays, links are not followed.
  fs.unlinkSync(P.join(h.dir, '.ghostdev-inbox'));
  const inbox = P.join(h.dir, '.ghostdev-inbox');
  fs.mkdirSync(inbox);
  for (const name of ['100-old.jpg', 'notes.txt']) { fs.writeFileSync(P.join(inbox, name), 'x'); fs.utimesSync(P.join(inbox, name), old, old); }
  fs.symlinkSync(P.join(elsewhere, 'id_ed25519'), P.join(inbox, '200-link'));
  await h.feed(h.message(undefined, { photo: [{ file_id: 'big' }] }));
  assert.strictEqual(h.runs().length, 1);
  const left = fs.readdirSync(inbox).filter((name) => !/^\d{10,}-/.test(name)).sort();
  assert.deepStrictEqual(left, ['.gitignore', '200-link', 'notes.txt']);
  assert.deepStrictEqual(fs.readdirSync(elsewhere), ['id_ed25519']);
});

test('rejected markup falls back to plain text and 429 is retried', async () => {
  let limited = true;
  const h = harness({ reply: (method, body) => {
    if (method !== 'sendMessage') return null;
    if (limited) { limited = false; return { ok: false, error_code: 429, parameters: { retry_after: 1 } }; }
    if (body.parse_mode) return { ok: false, error_code: 400, description: "Bad Request: can't parse entities" };
    return null;
  } });
  await h.feed(h.message('/new'));
  const sends = h.calls.filter((c) => c.method === 'sendMessage');
  assert.strictEqual(sends.length, 3);
  assert.strictEqual(sends[2].body.parse_mode, undefined);
});

test('long replies are also attached as a file', async () => {
  const h = harness();
  await h.feed(h.message('z'.repeat(40000)));
  assert.ok(h.calls.some((c) => c.method === 'sendDocument' && c.body instanceof FormData));
});

test('notifications carry buttons that only answer the announced prompt', async () => {
  const sessions = [{ name: 'work', claude: 'busy', since: Date.now() - 120000 }];
  const h = harness({ sessions });
  await h.bot.notifyOnce();
  Object.assign(sessions[0], { claude: 'perms', since: Date.now() });
  await h.bot.notifyOnce();
  await h.bot.notifyOnce();
  const note = h.calls.find((c) => c.method === 'sendMessage' && c.body.reply_markup);
  assert.ok(note.body.text.includes('&lt;y&gt;'));
  const [one, , , esc] = note.body.reply_markup.inline_keyboard[0];
  assert.ok(Buffer.byteLength(one.callback_data) <= 64);
  const press = (data) => ({ callback_query: { id: 'q', from: { id: 42 }, message: { chat: { id: 42, type: 'private' } }, data } });
  await h.feed(press(one.callback_data), press(esc.callback_data));
  const sends = () => h.calls.filter((c) => c.method === 'stats /sessions/send');
  assert.strictEqual(sends().length, 1);            // second press on the same prompt is ignored
  assert.deepStrictEqual(sends()[0].body, { s: 'work', text: '1' });
  assert.strictEqual(sends()[0].headers['X-Ghostdev'], '1');
  sessions[0].since += 5000;                        // a different prompt is on screen now
  await h.feed(press(esc.callback_data));
  assert.strictEqual(sends().length, 1);
});

// ---- files an agent asks for ----
const ASK = { id: 'ab12cd34ef', session: 'gd-web-1', what: 'The <sales> export', accept: ['.csv', 'image/*'], max: 2, expires: Date.now() + 3600000 };
function asking({ requests = [ASK], finish, env = {}, reply } = {}) {
  const h = harness({ env: { GHOSTDEV_TELEGRAM_CHAT_IDS: '42', GHOSTDEV_TELEGRAM_APP_URL: 'https://dev.example/', ...env }, reply, server: (path, init) => {
    if (path === '/drops') return { requests };
    if (path === '/drops/begin') return { id: 'd1' };
    if (path === '/drops/finish') return finish ? finish(JSON.parse(init.body)) : { files: [{ name: 'photo.jpg' }] };
    return null;
  } });
  const told = async () => { await h.bot.notifyOnce(); return h.bot.state.asks[ASK.id].messages[42]; };
  const answer = (to, extra) => h.message(undefined, { reply_to_message: { message_id: to }, ...extra });
  const drops = () => h.calls.filter((c) => /^stats \/drops\/./.test(c.method));
  return { ...h, told, answer, drops };
}

test('a file request is told once, with who, what, the kinds and a link', async () => {
  const h = asking();
  await h.told();
  await h.bot.notifyOnce();
  assert.strictEqual(h.sent().length, 1);
  const [text] = h.sent();
  for (const part of ['gd-web-1', 'The &lt;sales&gt; export', '.csv, image/*', 'At most 2 files', 'https://dev.example/#open=s%3Agd-web-1']) assert.ok(text.includes(part), part + ' in ' + text);
  // Remembered over a restart: not told again.
  const saved = B.loadState(h.cfg.stateFile);
  assert.deepStrictEqual(saved.asks, h.bot.state.asks);
});

test('a photo sent as the answer goes to the request and not to Claude', async () => {
  const h = asking();
  const id = await h.told();
  await h.feed(h.answer(id, { photo: [{ file_id: 's' }, { file_id: 'l', file_size: 3 }], caption: 'from June' }));
  assert.deepStrictEqual(h.drops().map((c) => c.method), ['stats /drops/begin', 'stats /drops/chunk?id=d1&n=0&at=0', 'stats /drops/finish']);
  assert.deepStrictEqual(h.drops()[0].body, { request: ASK.id, items: [{ path: 'photo.jpg', size: 3 }] });
  assert.strictEqual(String(h.drops()[1].body), 'img');
  assert.strictEqual(h.drops()[1].headers['X-Ghostdev'], '1');
  assert.deepStrictEqual(h.drops()[2].body, { id: 'd1', note: 'from June' });
  assert.match(h.sent().at(-1), /Given to gd-web-1: photo\.jpg/);
  assert.strictEqual(h.runs().length, 0);
  // Text as an answer is no prompt either; a file that answers nothing still is one.
  await h.feed(h.answer(id, { text: 'which one?' }));
  assert.strictEqual(h.runs().length, 0);
  assert.match(h.sent().at(-1), /Reply to that message/);
  await h.feed(h.message(undefined, { photo: [{ file_id: 'l' }] }));
  assert.strictEqual(h.runs().length, 1);
});

test('an album is one answer', async () => {
  const h = asking();
  const id = await h.told();
  const one = (name) => h.answer(id, { media_group_id: 'g', document: { file_id: name, file_name: name } });
  await h.feed(one('a.csv'), one('b.csv'));
  await waitFor(() => /Given/.test(h.sent().at(-1)));
  assert.deepStrictEqual(h.drops()[0].body.items.map((i) => i.path), ['a.csv', 'b.csv']);
  assert.strictEqual(h.drops().filter((c) => c.method.endsWith('/begin')).length, 1);
});

test('what cannot be given is said, with the link: too large for a bot, the wrong kind, decided already', async () => {
  const link = /https:\/\/dev\.example\/#open=/;
  let error = { status: 409, code: 'drops.notAccepted', error: 'x' };
  const h = asking({ finish: () => error, reply: (method, body) => (method === 'getFile' && body.file_id === 'huge' ? { ok: false, error_code: 400, description: 'Bad Request: file is too big' } : null) });
  const id = await h.told();
  await h.feed(h.answer(id, { document: { file_id: 'd', file_name: 'big.csv', file_size: 21 * 1024 * 1024 } }));
  assert.match(h.sent().at(-1), /20 MB/); assert.match(h.sent().at(-1), link);
  assert.ok(!h.calls.some((c) => c.method === 'getFile'));
  await h.feed(h.answer(id, { document: { file_id: 'huge', file_name: 'big.csv' } }));
  assert.match(h.sent().at(-1), /20 MB/); assert.match(h.sent().at(-1), link);
  assert.strictEqual(h.drops().length, 0);
  await h.feed(h.answer(id, { document: { file_id: 'd', file_name: 'a.pdf' } }));
  assert.match(h.sent().at(-1), /not the kind of file asked for/); assert.match(h.sent().at(-1), link);
  assert.strictEqual(h.drops().at(-1).method, 'stats /drops/cancel');
  error = { status: 409, code: 'drops.decided', error: 'x' };
  await h.feed(h.answer(id, { document: { file_id: 'd', file_name: 'a.csv' } }));
  assert.match(h.sent().at(-1), /no longer waiting/);
});

test('only an allowed sender can answer a request, and a waiting session is not announced twice', async () => {
  const h = asking();
  const id = await h.told();
  await h.feed({ message: { ...h.answer(id, { photo: [{ file_id: 'l' }] }).message, chat: { id: 7, type: 'private' }, from: { id: 7 } } });
  assert.strictEqual(h.drops().length, 0);
  const sessions = [{ name: 'gd-web-1', claude: 'busy', since: Date.now() - 120000 }];
  const two = harness({ sessions });
  await two.bot.notifyOnce();
  Object.assign(sessions[0], { claude: 'input', attention: 'needs-you', waitingFor: 'files', since: Date.now() });
  await two.bot.notifyOnce(); await two.bot.notifyOnce();
  assert.strictEqual(two.sent().length, 0);
});

test('the token never reaches the log', async () => {
  const h = harness({ reply: () => { throw new Error(`fetch failed for /bot${TOKEN}/x`); } });
  await h.bot.pollOnce().catch(() => {});
  await h.bot.notifyOnce();
  const run = h.bot.run();
  setImmediate(() => h.bot.stop());
  await run;
  assert.ok(h.logs.every((l) => !l.includes(TOKEN)));
});
