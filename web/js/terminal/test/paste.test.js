// What a paste or a drop takes from the terminal, and every text it can show, in four languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const js = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(js, path), 'utf8');
const load = (path) => import('data:text/javascript,' + encodeURIComponent(read(path)));
const { filesToTake, filesOf } = await load('terminal/paste-files.js');
const strings = (await load('i18n/paste.js')).default;

const shot = { name: 'image.png', type: 'image/png' };
const photo = { name: 'holiday.jpg', type: 'image/jpeg' };
const pdf = { name: 'a.pdf', type: 'application/pdf' };

test('a screenshot is taken; text stays the terminal\'s', () => {
  assert.deepEqual(filesToTake([shot], ''), [shot]);
  assert.equal(filesToTake([], 'ls -la'), null);
  assert.equal(filesToTake([], ''), null);
  // A spreadsheet offers the cells as text and as a picture: the text is pasted, as before.
  assert.equal(filesToTake([shot], 'a\tb\n1\t2'), null);
});

test('copied files: the names on the clipboard do not make it a text paste', () => {
  assert.deepEqual(filesToTake([photo], 'holiday.jpg'), [photo]);
  assert.deepEqual(filesToTake([photo, shot], '/home/a/holiday.jpg\n/home/a/image.png'), [photo, shot]);
  assert.equal(filesToTake([photo], 'see holiday.jpg and more'), null);
  assert.equal(filesToTake([pdf], 'a.pdf'), null);
  assert.deepEqual(filesToTake([pdf], ''), [pdf]); // said to be no image
});

test('files are read from the items when the list is empty', () => {
  assert.deepEqual(filesOf({ files: [], items: [{ kind: 'string' }, { kind: 'file', getAsFile: () => shot }] }), [shot]);
  assert.deepEqual(filesOf({ files: [photo], items: [] }), [photo]);
});

test('every text of the feature exists in four languages', () => {
  const asked = new Set(read('terminal/paste-image.js').match(/'paste_[A-Za-z]+'/g).map((k) => k.slice(1, -1)));
  for (const key of asked) assert.ok(strings[key], key);
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    assert.ok(row.every((x) => typeof x === 'string' && x.trim()), key);
    const holes = (x) => (x.match(/\{\w+\}/g) || []).sort().join();
    assert.ok(row.every((x) => holes(x) === holes(row[0])), key);
    assert.ok(asked.has(key), 'unused ' + key);
  }
});
