'use strict';
// A session of a (stand-in) Codex next to the rest of the server: state, chat, messages, limits.
const test = require('node:test');
const assert = require('node:assert');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');
const { fakeCliEnv } = require('./helpers/fake-clis');

// The stand-ins are shell scripts.
const skip = process.platform === 'win32' && 'the stand-ins of the agents are scripts for a POSIX shell';

test('Codex reports its state, conversation, dialogs and limits without hooks', { skip }, async (t) => {
  const ctx = await createProjectBox('gdcodexe2e-', fakeCliEnv(t));
  t.after(() => ctx.cleanup());
  const app = ctx.app();
  const ws = await ctx.make('one', { agent: 'codex', prompt: 'hello busy:4' });
  const at = (match, what) => app.session(ws.session, match, { what, timeout: 15000 });

  await at((s) => s.state === 'busy' && s.source === 'log', 'busy from the record');
  const done = await at((s) => s.state === 'input' && s.source === 'log', 'finished');
  assert.strictEqual(done.usage.model, 'gpt-6.2-sol');
  assert.strictEqual(done.limit, null);

  const chat = await app.get(`/chat/steps?s=${ws.session}`);
  assert.strictEqual(chat.adapter, 'codex');
  assert.deepStrictEqual(chat.steps.map((s) => s.type), ['user', 'tool', 'assistant']);

  // A message is delivered, and read once the agent's next turn starts.
  const sent = await ctx.ok(app.post('/messages/send', { to: ws.id, body: 'approve this' }));
  await at((s) => s.state === 'perms' && s.source === 'screen', 'the dialog');
  const message = await waitFor(async () => (await app.get('/messages')).find((m) => m.id === sent.id && JSON.stringify(m).includes('readAt') && m), { what: 'the message' });
  assert.match(JSON.stringify(message), /"readAt":\d+/);
  await ctx.box.terminal.type(ws.session, 'y');
  await at((s) => s.state === 'input', 'after the dialog');

  await ctx.box.terminal.type(ws.session, 'limit');
  const out = await at((s) => s.state === 'error', 'the limit');
  assert.strictEqual(out.limit.exhausted, true);
  assert.ok(out.limit.resetsAt > Date.now() / 1000);
});
