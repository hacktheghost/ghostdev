// The texts of the desktop application's update notice (app/update.js, update-model.js, i18n/update.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { notice, question } from '../../app/update-model.js';
import strings from '../../i18n/update.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();

test('every string exists in the four languages with the same placeholders', () => {
  for (const [key, values] of Object.entries(strings)) {
    assert.equal(values.length, 4, key);
    for (const value of values) { assert.ok(value.trim(), key); assert.equal(placeholders(value), placeholders(values[0]), key); }
  }
});

test('every key named exists, and every key is used', () => {
  const named = new Set([...(read('../../app/update.js') + read('../../app/update-model.js') + read('../../../index.html')).matchAll(/['"](upd_\w+)['"]/g)].map((m) => m[1]));
  assert.deepEqual([...named].sort(), Object.keys(strings).sort());
});

test('the notice for what the server knows', () => {
  const update = { version: '0.2.0', status: 'available', byHand: null, skipped: false, download: 'https://a/x', page: null, sessions: 'keep' };
  const kind = (more, news = null) => notice({ update: more && { ...update, ...more }, news })?.kind;
  assert.equal(notice(null), null);
  assert.equal(kind(null), undefined);
  assert.equal(kind({ skipped: true }), undefined);
  assert.equal(kind(null, { from: '0.1.0', version: '0.2.0' }), 'done');
  assert.equal(notice({ update }).act, 'download');
  assert.equal(notice({ update: { ...update, status: 'ready' } }).act, 'restart');
  const wrong = notice({ update: { ...update, status: 'failed', download: null, failure: { code: 'desktopUpdate.signature' } } });
  assert.deepEqual([wrong.why, wrong.act, wrong.link], ['upd_errSignature', 'retry', null], 'no download from a server that sent something wrong');
  const hand = notice({ update: { ...update, byHand: 'package' } });
  assert.deepEqual([hand.act, hand.link.url], [null, 'https://a/x']);
});

test('what runs is said before restarting', () => {
  assert.equal(question({ sessions: 'keep' }, []), null);
  assert.equal(question({ sessions: 'keep' }, ['input']).key, 'upd_askKeepOne');
  const three = question({ sessions: 'keep' }, ['busy', 'input', 'busy']);
  assert.deepEqual([three.key, three.params.n, three.busy], ['upd_askKeep', 3, 2]);
  assert.equal(question({ sessions: 'end' }, ['busy']).danger, true);
});
