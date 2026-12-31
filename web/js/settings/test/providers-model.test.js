import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bars, modelOf, modelsFromText, money, niceTop, stateOf } from '../providers-model.js';
import strings from '../../i18n/providers.js';

test('money: cents, and more digits only below them', () => {
  assert.equal(money(12.345), '$12.35');
  assert.equal(money(0), '$0.00');
  assert.equal(money(0.000564), '$0.00056');
  assert.equal(money(110, 'en', 'CNY'), '¥110.00');
  assert.equal(money(null), '');
});

test('a card says the first thing that stops it', () => {
  const p = { enabled: true, needsKey: true, key: { last4: 'abcd' }, drivers: [{ installed: true }], budget: { state: 'warn' } };
  assert.equal(stateOf(p), 'warn');
  assert.equal(stateOf({ ...p, drivers: [{ installed: false }] }), 'noCli');
  assert.equal(stateOf({ ...p, key: null }), 'noKey');
  assert.equal(stateOf({ ...p, enabled: false }), 'off');
  assert.equal(stateOf({ ...p, lastTest: { ok: false, at: 5 } }), 'failed');
  assert.equal(stateOf({ ...p, key: { last4: 'abcd', savedAt: 9 }, lastTest: { ok: false, at: 5 } }), 'warn');
});

test('a row of the models: an empty price is unknown, a comma is a decimal point', () => {
  const before = { id: 'a', name: 'Model A', maxOutput: 5 };
  assert.deepEqual(modelOf({ id: 'a', context: '1000000', vision: 'no', in: '0,3', cached: '', out: '1.2' }, before), { id: 'a', name: 'Model A', maxOutput: 5, context: 1000000, vision: false, price: { in: 0.3, cached: null, out: 1.2 } });
  assert.equal(modelOf({ id: 'b', context: '', vision: '', in: '', cached: '', out: '' }, before).price, null);
  assert.deepEqual(modelsFromText(' a \n\n b:30b'), [{ id: 'a' }, { id: 'b:30b' }]);
});

test('the chart stands on zero and under a round top', () => {
  assert.equal(niceTop(0.73), 1);
  assert.equal(niceTop(2.1), 2.5);
  assert.equal(niceTop(0), 0);
  assert.deepEqual(bars([{ usd: 0 }, { usd: 1 }]).bars.map((b) => b.height), [0, 100]);
});

test('every string in four languages, with the same blanks to fill', () => {
  const blanks = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    for (const text of row) { assert.ok(text, key); assert.equal(blanks(text), blanks(row[0]), key); }
  }
});
