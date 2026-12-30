import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AMBIENT_PALETTES, FX_LEVELS, ambientVariantForBg, resolveFxLevel, shouldAnimateAmbient, shouldPlayMoments,
} from '../model.js';
import fxStrings from '../../i18n/fx.js';

test('resolveFxLevel honours explicit choice and picks smart defaults', () => {
  assert.equal(resolveFxLevel('full', { isPhone: true, saveData: true, reducedMotion: true }), 'full');
  assert.equal(resolveFxLevel('subtle', {}), 'subtle');
  assert.equal(resolveFxLevel('off', {}), 'off');

  assert.equal(resolveFxLevel(null, {}), 'full');
  assert.equal(resolveFxLevel('auto', {}), 'full');
  assert.equal(resolveFxLevel(null, { isPhone: true }), 'subtle');
  assert.equal(resolveFxLevel(null, { saveData: true }), 'subtle');
  assert.equal(resolveFxLevel(null, { reducedMotion: true }), 'subtle');
  assert.equal(resolveFxLevel('invalid', {}), 'full');
});

test('shouldAnimateAmbient pauses when hidden, reduced motion, typing, or non-full', () => {
  assert.equal(shouldAnimateAmbient('full', {}), true);
  assert.equal(shouldAnimateAmbient('subtle', {}), false);
  assert.equal(shouldAnimateAmbient('off', {}), false);
  assert.equal(shouldAnimateAmbient('full', { hidden: true }), false);
  assert.equal(shouldAnimateAmbient('full', { reducedMotion: true }), false);
  assert.equal(shouldAnimateAmbient('full', { typing: true }), false);
});

test('shouldPlayMoments allows full and subtle unless hidden or reduced motion', () => {
  assert.equal(shouldPlayMoments('full', {}), true);
  assert.equal(shouldPlayMoments('subtle', {}), true);
  assert.equal(shouldPlayMoments('off', {}), false);
  assert.equal(shouldPlayMoments('full', { hidden: true }), false);
  assert.equal(shouldPlayMoments('subtle', { reducedMotion: true }), false);
});

test('ambientVariantForBg maps every background to a known palette', () => {
  for (const bg of ['none', 'deep-field-webb', 'carina-webb', 'southern-ring-webb', 'extreme-deep-field-hubble', 'unknown']) {
    const variant = ambientVariantForBg(bg);
    assert.ok(AMBIENT_PALETTES[variant], `missing palette for ${bg} -> ${variant}`);
  }
  assert.equal(FX_LEVELS.length, 3);
});

test('all fx UI strings exist in EN, ES, PT and FR', () => {
  for (const [key, list] of Object.entries(fxStrings)) {
    assert.equal(Array.isArray(list), true, key);
    assert.equal(list.length, 4, key);
    for (const text of list) assert.ok(typeof text === 'string' && text.trim().length > 0, key);
  }
});
