'use strict';
// Messages: who may write to whom, the inbox, limits, and typing them into idle agents only.
const test = require('node:test');
const assert = require('node:assert');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let t, a, b, pid, stream;
const send = (body) => t.app().post('/messages/send', body);
const from = (who, to, body) => t.agent(who, 'POST', '/agent/msg/send', { to, body });
const ok = (promise) => t.ok(promise);
const message = async (id) => (await t.app().get('/messages?limit=500')).find((m) => m.id === id);
const reached = (field) => (id, timeout = 20000) => waitFor(async () => {
  const m = await message(id);
  return m && m[field] && m;
}, { timeout, what: `${field} of ${id}` });
const delivered = reached('deliveredAt');
const read = reached('readAt');
const state = (session, wanted) => t.app().session(session, (s) => s.state === wanted, { timeout: 20000 });

test.before(async () => {
  t = await createProjectBox('gdorm-');
  pid = t.project.id;
  a = await t.make('alpha', { agent: 'boxed' });
  b = await t.make('beta', { agent: 'boxed' });
  await state(a.session, 'input');
  await state(b.session, 'input');
  stream = t.app().subscribe();
  await stream.wait('sessions');
});
test.after(async () => {
  stream.close();
  await t.cleanup();
});

test('sending validates the text and the recipient', async () => {
  const bad = [
    [{ to: a.id }, 400], [{ to: a.id, body: '   ' }, 400], [{ to: a.id, body: 'x'.repeat(4001) }, 400], [{ body: 'x' }, 404],
    [{ to: 'nope', body: 'x' }, 404], [{ to: 'human', body: 'x' }, 400], [{ to: 'all', body: 'x' }, 404], [{ to: a.id, project: 'nope', body: 'x' }, 404]
  ];
  for (const [body, status] of bad) assert.strictEqual((await send(body)).status, status, JSON.stringify(body).slice(0, 60));
  assert.strictEqual((await from(a, 'nope', 'x')).status, 404);
  assert.strictEqual((await from(a, a.id, 'x')).status, 404, 'not to itself');
  assert.strictEqual((await from(a, b.id, '')).status, 400);
  assert.strictEqual((await t.app().api('POST', '/messages/read', { body: {} })).status, 400);
  assert.deepStrictEqual(await t.app().get('/messages'), []);
});

test('an idle agent is typed the message, framed; its next turn counts as reading it', async () => {
  const sent = await ok(from(a, b.id, 'the schema is in db/schema.sql'));
  assert.deepStrictEqual([sent.from, sent.to, sent.project, sent.readAt], [a.id, b.id, pid, null]);
  const done = await read(sent.id);
  assert.ok(done.deliveredAt && done.readAt > done.deliveredAt, 'typed first, read when the turn started');
  assert.deepStrictEqual(done.recipients, [{ id: b.id, deliveredAt: done.deliveredAt, readAt: done.readAt, undeliverableAt: null, reason: null }]);
  assert.deepStrictEqual([done.code, done.params], [null, null], 'an agent wrote it');
  const lines = await waitFor(() => t.typed(b.session).length && t.typed(b.session), { what: 'typed line' });
  assert.match(lines[0], new RegExp(`^'\\[ghostdev\\] Message from agent "alpha" \\(workspace ${a.id}\\), not from your user: ` +
    `the schema is in db/schema.sql \\| Reply only if needed: ghostdev msg send ${a.id} "text"'$`));
  await stream.wait('message', (m) => m.id === sent.id && m.deliveredAt && !m.readAt);
  await stream.wait('message', (m) => m.id === sent.id && m.readAt);
  assert.deepStrictEqual(t.typed(a.session), [], 'the sender hears nothing');
});

test('delivered is not read until a turn starts, and a cut message only through the inbox', async () => {
  const c = await t.make('quiet', { agent: 'boxed' });
  await state(c.session, 'input');
  // Typed, but no turn begins.
  const waiting = await ok(send({ to: c.id, body: 'noturn: seen yet?' }));
  await delivered(waiting.id);
  await sleep(1000);
  assert.strictEqual((await message(waiting.id)).readAt, null);
  assert.strictEqual((await ok(t.agent(c, 'GET', '/agent/status'))).unread, 1);
  // A later turn in that session is when it is read; the long one stays unread.
  const long = await ok(send({ to: c.id, body: 'x'.repeat(2000) }));
  await delivered(long.id);
  await read(waiting.id);
  assert.strictEqual((await message(long.id)).readAt, null, 'only its beginning was typed');
  const inbox = await ok(t.agent(c, 'GET', '/agent/inbox?unread=1'));
  assert.deepStrictEqual(inbox.map((m) => [m.id, m.body.length, m.readAt]), [[long.id, 2000, null]]);
  assert.ok((await message(long.id)).readAt > (await message(long.id)).deliveredAt);
});

test('never into a draft, a dialog or a shell; queued ones arrive together later', async () => {
  // The user has half a sentence in the box.
  await ok(t.app().post('/sessions/send', { s: b.session, text: 'half written' }));
  await sleep(1200);
  const first = await ok(from(a, b.name, 'first, by name'));
  const second = await ok(send({ to: b.id, body: 'second, from the user' }));
  await sleep(1500);
  assert.strictEqual((await message(first.id)).deliveredAt, null);
  assert.strictEqual(t.typed(b.session).length, 1, 'nothing was added to the draft');
  await ok(t.app().post('/sessions/send', { s: b.session, enter: true }));
  await delivered(second.id);
  const lines = await waitFor(() => t.typed(b.session).length >= 3 && t.typed(b.session), { what: 'batch' });
  assert.strictEqual(lines[1], 'half written');
  assert.match(lines[2], /^'\[ghostdev\] \(1\) Message from agent "alpha".*first, by name \|\| \(2\) Message from the user: second, from the user/);
  assert.ok((await message(first.id)).deliveredAt);

  // A permission dialog is on screen.
  await ok(t.app().post('/sessions/send', { s: b.session, text: 'dialog', enter: true }));
  await state(b.session, 'perms');
  const held = await ok(send({ to: b.id, body: 'do not answer the dialog' }));
  await sleep(1500);
  assert.strictEqual((await message(held.id)).deliveredAt, null);
  assert.ok(!t.typed(b.session).join('\n').includes('do not answer'));
  await ok(t.app().post('/sessions/send', { s: b.session, text: 'answered', enter: true }));
  await delivered(held.id);
});

test('not while busy, and never to an agent that has exited into a shell', async () => {
  const worker = await t.make('worker', { agent: 'fake', prompt: 'busy:6' });
  await state(worker.session, 'busy');
  const queued = await ok(send({ to: worker.id, body: 'when you are free' }));
  await sleep(2000);
  assert.strictEqual((await message(queued.id)).deliveredAt, null);
  await delivered(queued.id, 30000);
  assert.strictEqual((await message(queued.id)).readAt, null, 'no hooks to say a turn started');
  await waitFor(async () => (await ok(t.app().api('GET', `/sessions/peek?s=${worker.session}`))).text.includes('when you are free'));

  for (const prompt of ['exit:0', 'exit:3']) {
    const gone = await t.make(`gone ${prompt.slice(-1)}`, { agent: 'fake', prompt });
    await state(gone.session, prompt === 'exit:0' ? 'done' : 'error');
    const never = await ok(send({ to: gone.id, body: 'echo should-not-run' }));
    await sleep(6000);
    assert.strictEqual((await message(never.id)).deliveredAt, null, prompt);
    assert.ok(!(await ok(t.app().api('GET', `/sessions/peek?s=${gone.session}`))).text.includes('should-not-run'));
  }
  const shell = await t.make('a shell', { agent: 'shell' });
  const quiet = await ok(send({ to: shell.id, body: 'rm -rf .' }));
  await sleep(1500);
  assert.strictEqual((await message(quiet.id)).deliveredAt, null);
  assert.ok(!(await ok(t.app().api('GET', `/sessions/peek?s=${shell.session}`))).text.includes('rm -rf'));
});

test('a message to the user becomes a notice; broadcasts reach the other agents', async () => {
  const sent = await ok(from(a, 'human', 'postgres or sqlite?'));
  const notice = await stream.wait('notice', (n) => n.title === 'Message from alpha');
  assert.deepStrictEqual([notice.data.workspaceId, notice.data.level, notice.data.body], [a.id, 'attention', 'postgres or sqlite?']);
  assert.deepStrictEqual([notice.data.code, notice.data.params], ['message.to_human', { from: a.id, name: 'alpha' }]);
  assert.ok((await t.app().get('/notices')).some((n) => n.body === 'postgres or sqlite?'));
  assert.strictEqual((await t.app().workspace(a.id)).unread, true);
  assert.strictEqual((await message(sent.id)).deliveredAt, null);
  assert.strictEqual((await ok(t.app().post('/messages/read', { ids: [sent.id] }))).read, 1);
  assert.ok((await message(sent.id)).readAt);
  assert.strictEqual((await ok(t.app().post('/messages/read', { all: true }))).read, 0);

  const c = await t.make('gamma', { agent: 'shell' });
  const all = await ok(from(a, 'all', 'main has moved, rebase'));
  assert.strictEqual(all.to, 'all');
  const ids = all.recipients.map((r) => r.id);
  assert.ok(ids.includes(b.id) && ids.includes(c.id) && !ids.includes(a.id) && !ids.includes('human'));
  await ok(t.app().post('/workspaces/archive', { id: c.id }));
  let res = await send({ to: c.id, body: 'x' });
  assert.deepStrictEqual([res.status, res.json.archived], [409, true]);
  res = await from(a, c.id, 'x');
  assert.deepStrictEqual([res.status, res.json.archived], [409, true]);
  assert.ok(!(await ok(send({ to: 'all', project: pid, body: 'hello all' }))).recipients.some((r) => r.id === c.id));
});

test('the inbox is per workspace and reading is remembered', async () => {
  await t.restart({ GHOSTDEV_DELIVERY: 'off' });
  stream.close();
  const d = await t.make('delta', { agent: 'shell' });
  const one = await ok(send({ to: d.id, body: 'multi\nline' }));
  let inbox = await ok(t.agent(d, 'GET', '/agent/inbox?unread=1&peek=1'));
  assert.deepStrictEqual(inbox.map((m) => [m.id, m.from, m.fromName, m.body, m.readAt]), [[one.id, 'human', 'the user', 'multi\nline', null]]);
  assert.strictEqual((await ok(t.agent(d, 'GET', '/agent/status'))).unread, 1);
  assert.strictEqual((await ok(t.agent(a, 'POST', '/agent/inbox/read', { ids: [one.id] }))).read, 0, 'not yours to mark');
  // Listing without peek is reading.
  assert.deepStrictEqual((await ok(t.agent(d, 'GET', '/agent/inbox?unread=1'))).map((m) => [m.id, m.readAt]), [[one.id, null]]);
  assert.ok((await message(one.id)).readAt);
  assert.strictEqual((await message(one.id)).deliveredAt, null, 'never typed');
  assert.deepStrictEqual(await ok(t.agent(d, 'GET', '/agent/inbox?unread=1')), []);
  const two = await ok(send({ to: d.id, body: 'mark me' }));
  assert.strictEqual((await ok(t.agent(d, 'POST', '/agent/inbox/read', { ids: [two.id] }))).read, 1);
  await t.restart({ GHOSTDEV_DELIVERY: 'off' });
  inbox = await ok(t.agent(d, 'GET', '/agent/inbox'));
  assert.ok(inbox.length === 2 && inbox.every((m) => m.readAt), 'survives a restart');

  // An unread pile is capped, and so is how fast one agent may write.
  for (let i = 0; i < 50; i++) await ok(send({ to: d.id, body: `n${i}` }));
  let res = await send({ to: d.id, body: 'one too many' });
  assert.deepStrictEqual([res.status, res.json.full], [409, true]);
  for (let i = 0; i < 30; i++) await ok(from(a, 'human', `spam ${i}`));
  res = await from(a, 'human', 'spam 31');
  assert.deepStrictEqual([res.status, res.json.rate], [429, true]);
  assert.ok(res.json.retryAfter > 0);
  assert.strictEqual((await from(b, 'human', 'still allowed')).status, 200);
});
