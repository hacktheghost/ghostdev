'use strict';
// A file an agent asks for with the real `ghostdev` command, answered from Telegram: a real
// server, the real bot, and a stand-in for Telegram's API. Nothing leaves this machine.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { spawn } = require('child_process');
const { createProjectBox } = require('./helpers/orch-harness');
const B = require('../../telegram/bot.js');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');

test('a document sent to the bot reaches the agent that asked, under the limits of the server', async (t) => {
  const ctx = await createProjectBox('gdtgf-', { GHOSTDEV_DROP_MAX_MB: '1' });
  t.after(() => ctx.cleanup());
  const app = ctx.app();
  const w = await ctx.make('import');
  const dir = (await app.workspace(w.id)).path;

  const contents = { ok: Buffer.from('a,b\n1,2\n'), large: Buffer.alloc((1 << 20) + 1) };
  const sent = [], updates = [];
  const cfg = B.loadConfig({ GHOSTDEV_TELEGRAM_TOKEN: 'T:x', GHOSTDEV_TELEGRAM_CHAT_IDS: '42', GHOSTDEV_STATS_PORT: String(app.port), GHOSTDEV_TELEGRAM_NOTIFY: 'true' }, ctx.box.tmp);
  const bot = B.createBot(cfg, {
    log: () => {},
    fetch: async (url, init = {}) => {
      if (url.startsWith(`http://127.0.0.1:${app.port}/`)) return fetch(url, init);
      const answer = (result) => new Response(JSON.stringify({ ok: true, result }));
      const file = /\/file\/bot[^/]+\/(\w+)$/.exec(url);
      if (file) return new Response(contents[file[1]]);
      const method = url.split('/').pop(), body = JSON.parse(init.body);
      if (method === 'getUpdates') return answer(updates.splice(0));
      if (method === 'getFile') return answer({ file_path: body.file_id });
      if (method === 'sendMessage') sent.push(body.text);
      return answer({ message_id: 100 + sent.length });
    }
  });
  let n = 0;
  const reply = async (document) => {
    updates.push({ update_id: ++n, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, reply_to_message: { message_id: 101 }, document, caption: 'from June' } });
    await bot.pollOnce();
    await bot.idle();
    return sent.at(-1);
  };

  const child = spawn(process.execPath, [CLI, 'files', 'request', 'The CSV the import fails on', '--accept', '.csv', '--max', '1'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GHOSTDEV_URL: `http://127.0.0.1:${app.port}`, GHOSTDEV_WS: w.id, GHOSTDEV_TOKEN: w.token }
  });
  t.after(() => child.kill());
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const ended = new Promise((resolve) => child.on('close', resolve));

  const end = Date.now() + 30000;
  while (!sent.length && Date.now() < end) { await bot.notifyOnce(); await new Promise((r) => setTimeout(r, 100)); }
  assert.match(sent[0], /The CSV the import fails on/);
  assert.match(sent[0], /Accepted: \.csv/);

  assert.match(await reply({ file_id: 'ok', file_name: 'data.pdf' }), /not the kind of file asked for \(\.csv\)/);
  assert.match(await reply({ file_id: 'large', file_name: 'data.csv' }), /larger than 1 MB/);
  assert.match(await reply({ file_id: 'ok', file_name: 'data.csv' }), /Given to .*: data\.csv/);
  assert.strictEqual(await ended, 0, out);
  const inbox = P.join(dir, '.ghostdev', 'inbox');
  assert.match(out, /data\.csv/);
  assert.match(out, /from June/);
  assert.ok(fs.readFileSync(P.join(inbox, 'data.csv')).equals(contents.ok));
  assert.deepStrictEqual(fs.readdirSync(inbox).sort(), ['.gitignore', 'data.csv'], 'what was refused left nothing');
  assert.match(await reply({ file_id: 'ok', file_name: 'data.csv' }), /no longer waiting/);
});
