// Artifacts without a page: which version shows, what is new, how the frame is locked, addresses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorKey, isLoopback, isNew, latest, markSeen, ofWorkspace, pickVersion, sandboxFor, shareUrl } from '../model.js';

const a = { id: 'a', workspaceId: 'w', versions: [{ n: 2, at: 10 }, { n: 4, at: 30 }] };
const b = { id: 'b', workspaceId: 'w', versions: [{ n: 1, at: 40 }] };
const c = { id: 'c', workspaceId: 'x', versions: [{ n: 1, at: 50 }] };

test('the version asked for, or the newest when it is gone', () => {
  assert.equal(latest(a).n, 4);
  assert.deepEqual([2, 3, null].map((n) => pickVersion(a, n).n), [2, 4, 4]);
  assert.deepEqual(ofWorkspace([a, b, c], 'w').map((x) => x.id), ['b', 'a']);
});

test('new until its newest version was looked at', () => {
  assert.ok(isNew(a, {}) && isNew(a, { a: 2 }) && !isNew(a, { a: 4 }));
  assert.deepEqual(markSeen({ a: 4, gone: 7 }, [a, b], 'b', 1), { a: 4, b: 1 });
  assert.deepEqual(markSeen({ a: 4 }, [a], 'a', 2), { a: 4 }, 'an older version does not make it new again');
});

test('no frame gets ghostdev\'s origin, and only HTML runs scripts', () => {
  for (const kind of ['html', 'site', 'markdown', 'image', 'text', 'whatever']) {
    const flags = sandboxFor(kind).split(' ');
    assert.ok(!flags.includes('allow-same-origin') && !flags.includes('allow-top-navigation') && !flags.includes('allow-forms'), kind);
    assert.equal(flags.includes('allow-scripts'), kind === 'html' || kind === 'site', kind);
  }
});

test('addresses: the public origin when there is one, else where the app is', () => {
  assert.equal(shareUrl('artifacts/page/x/', 'https://dev.example', 'http://127.0.0.1:9090/'), 'https://dev.example/api/artifacts/page/x/');
  assert.equal(shareUrl('artifacts/page/x/', null, 'http://box:8080/sub/'), 'http://box:8080/sub/api/artifacts/page/x/');
  assert.deepEqual(['http://127.0.0.1:1/', 'http://localhost/', 'http://[::1]:1/', 'https://dev.example/', 'https://127.example/'].map(isLoopback), [true, true, true, false, false]);
});

test('refusals have a sentence only when there is one', () => {
  const has = (key) => key === 'ar_e_notFound';
  assert.equal(errorKey({ data: { code: 'artifacts.notFound' } }, has), 'ar_e_notFound');
  for (const e of [{ data: { code: 'artifacts.other' } }, { data: { code: 'drops.notFound' } }, {}, null]) assert.equal(errorKey(e, has), null);
});
