import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarkers, hasSecret } from '../secrets.js';

const A = '__ghostdev_secret_0123456789ab__';
const B = '__ghostdev_secret_ffffffffffff__';

test('placeholders show as numbered markers and go back unchanged', () => {
  const m = createMarkers();
  const text = `token=${A} other=${B} again=${A}`;
  const shown = m.show(text);
  assert.equal(shown, 'token=⟨secret-1⟩ other=⟨secret-2⟩ again=⟨secret-1⟩');
  assert.ok(!shown.includes('__ghostdev'));
  assert.equal(m.hide(shown), text);
  assert.equal(m.show(A), '⟨secret-1⟩', 'the same value keeps its number');
});

test('a marker nobody was given stays as typed', () => {
  const m = createMarkers();
  assert.equal(m.hide('⟨secret-9⟩'), '⟨secret-9⟩');
});

test('nested values are mapped both ways', () => {
  const m = createMarkers();
  const value = { a: [A, 1, null], b: { c: B } };
  assert.deepEqual(m.showAll(value), { a: ['⟨secret-1⟩', 1, null], b: { c: '⟨secret-2⟩' } });
  assert.deepEqual(m.hideAll(m.showAll(value)), value);
});

test('placeholders are detected', () => {
  assert.ok(hasSecret(`x ${A}`));
  assert.ok(hasSecret(`x ${A}`), 'twice in a row');
  assert.ok(!hasSecret('__ghostdev_secret_xyz__'));
  assert.ok(!hasSecret(undefined));
});
