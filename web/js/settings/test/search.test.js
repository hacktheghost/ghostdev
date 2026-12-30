import test from 'node:test';
import assert from 'node:assert/strict';
import { matcher } from '../search.js';

test('settings are found without accents, in any case and word order', () => {
  assert.ok(matcher('tamano')('Tamaño de letra del terminal'));
  assert.ok(matcher('LETRA tam')('Tamaño de letra del terminal'));
  assert.ok(matcher('réglages')('Reglages'));
  assert.ok(!matcher('letra push')('Tamaño de letra del terminal'));
  assert.ok(matcher('ctrl+k')('Send Ctrl+K to the terminal'));
  assert.ok(!matcher('not')('This browser cannot show them'));
  assert.ok(matcher('  ')('anything'));
});
