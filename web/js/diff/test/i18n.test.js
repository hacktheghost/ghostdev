import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { statusKind } from '../tree.js';

const at = (path) => new URL(path, import.meta.url);
const table = (await import('data:text/javascript,' + encodeURIComponent(readFileSync(at('../../panels/changes.i18n.js'), 'utf8')))).default;

const sources = [
  ...readdirSync(at('..')).filter((f) => f.endsWith('.js')).map((f) => at('../' + f)),
  at('../../panels/changes.js'),
  at('../../forge/model.js'),
].map((url) => readFileSync(url, 'utf8')).join('\n');

// Keys ending in "_" are prefixes completed at run time.
const used = new Set([...sources.matchAll(/'((?:git|df|rv)_[A-Za-z0-9_]*[A-Za-z0-9])'/g)].map((m) => m[1]));
const counted = ['git_commitFiles', 'git_push', 'git_pull', 'git_prChecksOk', 'git_prChecksFail', 'git_prChecksRun', 'git_files',
  'git_conflictsLeft', 'git_upAhead', 'git_upBehind', 'df_hidden', 'df_stageLines', 'df_unstageLines', 'rv_count', 'rv_sentToast',
  'rv_clearTitle', 'rv_unsent', 'df_discardSel', 'df_discardLines', 'df_discardNewFile', 'df_discardRestore', 'git_skipped'];
for (const key of counted) used.add(key).add(key + '1');
for (const letter of ['M', 'A', 'D', 'R', 'C', 'T', 'U', '?']) used.add('git_k_' + statusKind(letter));

test('every string the panel uses exists', () => {
  assert.deepEqual([...used].filter((key) => !(key in table)).sort(), []);
});

test('every string is translated into the four languages with the same placeholders', () => {
  for (const [key, row] of Object.entries(table)) {
    assert.equal(row.length, 4, key);
    const names = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
    for (const text of row) {
      assert.ok(text.trim(), key + ' is empty');
      assert.equal(names(text), names(row[0]), key + ': ' + text);
    }
  }
});

test('no string is left over', () => {
  assert.deepEqual(Object.keys(table).filter((key) => !used.has(key)).sort(), []);
});
