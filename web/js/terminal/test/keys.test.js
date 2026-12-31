// The key bar's catalogue, its presets and a stored choice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const load = (path) => import('data:text/javascript,' + encodeURIComponent(readFileSync(join(here, '..', '..', path), 'utf8')));
const { KEYS, PRESETS, MOST_KEYS, clustered, keysFrom, moveKey, presetOf } = await load('terminal/keys.js');
const { SEND_KEYS } = createRequire(import.meta.url)('../../../../server/lib/terminal.js');

test('every key does something, has a name, and the server takes it', () => {
  for (const [id, key] of Object.entries(KEYS)) {
    assert.ok(key.i18n || key.name, id);
    assert.ok(key.label || key.icon || key.mic, id);
    if (key.modifier || key.mic || key.keyboard || key.paste || key.attach) continue;
    assert.ok(key.data || key.cursorKey, id);
    if (key.api.keys) for (const name of key.api.keys) assert.ok(SEND_KEYS.has(name), `${id}: ${name}`);
    else assert.equal(key.api.text, key.data);
  }
});

test('presets are known keys, fit two rows and keep the arrows together', () => {
  for (const [name, ids] of Object.entries(PRESETS)) {
    assert.equal(ids.length, 16, name);
    assert.deepEqual(keysFrom(ids), ids, name);
    assert.ok(clustered(ids), name);
    assert.equal(presetOf(ids), name);
  }
});

test('a stored choice is cleaned; an empty or broken one is the default', () => {
  assert.deepEqual(keysFrom(['esc', 'esc', 'nope', 'toString', 'tab']), ['esc', 'tab']);
  for (const bad of [null, undefined, [], ['nope'], 'esc', 3]) assert.deepEqual(keysFrom(bad), PRESETS.default);
  assert.equal(keysFrom(Object.keys(KEYS)).length, MOST_KEYS);
  assert.equal(presetOf(['esc']), 'custom');
});

test('keys move one place and stop at the ends', () => {
  const ids = ['esc', 'tab', 'up'];
  assert.deepEqual(moveKey(ids, 'up', -1), ['esc', 'up', 'tab']);
  assert.deepEqual(moveKey(ids, 'esc', -1), ids);
  assert.deepEqual(moveKey(ids, 'up', 1), ids);
  assert.deepEqual(ids, ['esc', 'tab', 'up']);
});
