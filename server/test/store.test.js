'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { assertMode } = require('./helpers/platform');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createStore, createEventLog } = require('../lib/store');

const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdstore-'));
// A store may still be finishing a write: Windows then refuses the folder for a moment.
test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) {
    // Seen on Windows only, now and then, with every test passed: the folder is then left to the system's cleaning.
    if (process.platform !== 'win32') throw e;
  }
});
let n = 0;
const dir = () => P.join(tmp, `s${n++}`);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('values round-trip through a private, versioned file without leftovers', async () => {
  const d = dir();
  const store = createStore(d);
  store.set('a', { list: [1, 2] });
  store.set('b', 'x');
  store.update('a', (value) => { value.list.push(3); });
  store.set('b', undefined);
  await store.flush();
  assert.deepStrictEqual(read(store.file), { version: 1, data: { a: { list: [1, 2, 3] } } });
  assertMode(d, 0o700);
  assertMode(store.file, 0o600);
  assert.deepStrictEqual(fs.readdirSync(d), ['state.json']);
  assert.deepStrictEqual(createStore(d).get('a'), { list: [1, 2, 3] });
});

test('get returns a copy', () => {
  const store = createStore(dir());
  store.set('a', { n: 1 });
  store.get('a').n = 2;
  assert.strictEqual(store.get('a').n, 1);
});

test('writes are debounced and flushSync writes what is pending', async () => {
  const store = createStore(dir(), { delay: 10000 });
  for (let i = 0; i < 100; i++) store.set('n', i);
  assert.ok(!fs.existsSync(store.file));
  store.flushSync();
  assert.strictEqual(read(store.file).data.n, 99);
  store.set('n', 100);
  await store.flush();
  assert.strictEqual(read(store.file).data.n, 100);
});

test('a write that is in flight is followed by the newer values', async () => {
  const store = createStore(dir(), { delay: 0 });
  store.set('n', 1);
  const first = store.flush();
  store.set('n', 2);
  await Promise.all([first, store.flush()]);
  assert.strictEqual(read(store.file).data.n, 2);
});

test('corrupt files are kept aside and the store starts empty', () => {
  for (const text of ['{nope', '[1]', '{"version":"1","data":{}}', '']) {
    const d = dir();
    fs.mkdirSync(d);
    fs.writeFileSync(P.join(d, 'state.json'), text);
    const store = createStore(d);
    assert.strictEqual(store.get('a'), undefined);
    const kept = fs.readdirSync(d).find((f) => f.startsWith('state.json.corrupt-'));
    assert.strictEqual(fs.readFileSync(P.join(d, kept), 'utf8'), text);
  }
});

test('older schemas are migrated step by step, newer ones are copied first', () => {
  const d = dir();
  fs.mkdirSync(d);
  fs.writeFileSync(P.join(d, 'state.json'), JSON.stringify({ version: 1, data: { n: 1 } }));
  const migrations = { 1: (data) => ({ ...data, n: data.n * 10 }), 2: (data) => { data.extra = true; } };
  const store = createStore(d, { schema: 3, migrations });
  assert.strictEqual(store.get('n'), 10);
  assert.strictEqual(store.get('extra'), true);
  assert.ok(fs.readdirSync(d).some((f) => f.startsWith('state.json.v1-')));

  const newer = dir();
  fs.mkdirSync(newer);
  fs.writeFileSync(P.join(newer, 'state.json'), JSON.stringify({ version: 9, data: { n: 5 } }));
  assert.strictEqual(createStore(newer).get('n'), 5);
  assert.ok(fs.readdirSync(newer).some((f) => f.startsWith('state.json.v9-')));
});

test('the event log is capped, compacted and survives a torn last line', async () => {
  const d = dir();
  const log = createEventLog(d, { keep: 10 });
  for (let i = 1; i <= 40; i++) log.append({ ts: i });
  await log.flush();
  const lines = fs.readFileSync(log.file, 'utf8').trim().split('\n');
  assert.ok(lines.length >= 10 && lines.length <= 12, `${lines.length} lines on disk`);
  assert.deepStrictEqual(log.since(37, 100).map((e) => e.ts), [38, 39, 40]);
  assert.deepStrictEqual(log.since(0, 2).map((e) => e.ts), [39, 40]);

  fs.appendFileSync(log.file, '{"ts":41');
  const again = createEventLog(d, { keep: 10 });
  assert.strictEqual(again.since(0, 100).length, 10);
  assert.strictEqual(again.since(0, 100).at(-1).ts, 40);
});

test('a closed store writes no more: the file may belong to the next server', async () => {
  const d = dir();
  const old = createStore(d, { delay: 1 });
  old.set('a', 1);
  await old.close();
  const next = createStore(d, { delay: 1 });
  next.set('a', 2);
  await next.flush();
  old.set('late', true);
  await new Promise((r) => setTimeout(r, 30));
  old.flushSync();
  assert.strictEqual(old.get('late'), true);
  assert.deepStrictEqual(read(next.file).data, { a: 2 });
});
