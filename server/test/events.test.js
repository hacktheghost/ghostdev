'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createHarness, waitFor } = require('./helpers/server-harness');

const box = createHarness('gdsse-');
let app;
test.before(async () => { app = await box.boot({ GHOSTDEV_QWEN_USAGE: 'off' }, { events: { maxClients: 3, heartbeat: 30, maxBuffer: 64 * 1024 } }); });
test.after(box.cleanup);

const emit = (type, payload) => app.server.app.parts.events.emit(type, payload);
const clients = () => app.server.app.parts.events.clientCount();
const gone = () => waitFor(() => clients() === 0, { what: 'clients released' });

test('a new client gets the current sessions and usage, then live events and heartbeats', async () => {
  const stream = app.subscribe();
  const sessions = await stream.wait('sessions');
  assert.deepStrictEqual(sessions.data, []);
  assert.deepStrictEqual((await stream.wait('usage')).data, { fiveHour: null, sevenDay: null, antigravity: null, qwen: null, services: [] });
  assert.strictEqual(stream.status(), 200);
  assert.match(stream.headers()['content-type'], /^text\/event-stream/);
  assert.strictEqual(stream.headers()['x-accel-buffering'], 'no');

  emit('notice', { id: 'x', body: 'line one\nline two' });
  assert.strictEqual((await stream.wait('notice')).data.body, 'line one\nline two');
  await waitFor(() => stream.raw().includes(': ping'), { what: 'heartbeat' });
  assert.ok(stream.raw().includes('retry: 3000'));
  stream.close();
  await gone();
});

test('the number of clients is capped and closed clients free their place', async () => {
  const streams = [app.subscribe(), app.subscribe(), app.subscribe()];
  await Promise.all(streams.map((s) => s.wait('sessions')));
  assert.strictEqual(clients(), 3);
  const refused = await app.api('GET', '/events');
  assert.strictEqual(refused.status, 503);
  streams[0].close();
  await waitFor(() => clients() === 2);
  const next = app.subscribe();
  await next.wait('sessions');
  for (const s of [...streams, next]) s.close();
  await gone();
});

test('a client that stops reading is dropped, the others are not', async () => {
  const slow = app.subscribe();
  const healthy = app.subscribe();
  await Promise.all([slow.wait('sessions'), healthy.wait('sessions')]);
  slow.pause();
  const blob = 'x'.repeat(32 * 1024);
  let sent = 0;
  await waitFor(() => {
    emit('notice', { id: String(++sent), blob });
    return clients() === 1;
  }, { interval: 1, what: 'the slow client to be dropped' });
  emit('notice', { id: 'after' });
  await healthy.wait('notice', (n) => n.id === 'after');
  healthy.close();
  slow.close();
  await gone();
});

test('event types are validated', () => {
  assert.throws(() => emit('bad type\n', {}), /invalid event type/);
});

test('closing the server ends the streams', async () => {
  const other = await box.boot({ GHOSTDEV_STATE_DIR: `${box.tmp}/state-b` });
  const stream = other.subscribe();
  await stream.wait('sessions');
  await other.close();
  await waitFor(() => stream.closed(), { what: 'stream to close' });
});

test('what happens while the first data is being gathered follows it', async () => {
  const { sessions } = app.server.app.parts;
  const list = sessions.list;
  let answer;
  const gathering = new Promise((started) => {
    sessions.list = () => { started(); return new Promise((r) => { answer = r; }); };
  });
  const stream = app.subscribe();
  await gathering;
  sessions.list = list;
  assert.strictEqual(clients(), 1);
  emit('notice', { id: 'meanwhile' });
  emit('usage', { old: true });
  answer([]);
  await stream.wait('notice', (n) => n.id === 'meanwhile');
  assert.deepStrictEqual(stream.events.slice(0, 3).map((x) => x.type), ['restore', 'sessions', 'usage']);
  assert.ok(!stream.events.some((x) => x.type === 'usage' && x.data.old), 'read again when it was sent');
  stream.close();
  await gone();
});
