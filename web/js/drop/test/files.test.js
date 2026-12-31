// What a paste, a drop or a picker brings, how it compares with what was asked for, and every
// text of the feature in four languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const js = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(js, path), 'utf8');
const load = (path) => import('data:text/javascript,' + encodeURIComponent(read(path)));
const { accepts, carries, droppedItems, filesOf, filesToTake, insertAt, linksOf, pastedItems, pickedItems, problem, titleOf, topCount } = await load('drop/files.js');
const strings = (await load('i18n/drop.js')).default;

const file = (name, type = '', size = 1) => ({ name, type, size });
const shot = file('image.png', 'image/png'), photo = file('holiday.jpg', 'image/jpeg'), pdf = file('a.pdf', 'application/pdf');
const item = (path, type, size) => ({ path, file: file(path.split('/').pop(), type, size) });

test('files are taken; text stays the terminal\'s', () => {
  assert.deepEqual(filesToTake([shot], ''), [shot]);
  assert.deepEqual(filesToTake([pdf], ' \n'), [pdf]);
  assert.equal(filesToTake([], 'ls -la'), null);
  // A spreadsheet offers the cells as text and as a picture: the text is pasted.
  assert.equal(filesToTake([shot], 'a\tb\n1\t2'), null);
});

test('copied files: the names on the clipboard do not make it a text paste', () => {
  assert.deepEqual(filesToTake([photo, pdf], '/home/a/holiday.jpg\n/home/a/a.pdf'), [photo, pdf]);
  assert.deepEqual(filesToTake([pdf], 'C:\\docs\\a.pdf'), [pdf]);
  assert.equal(filesToTake([photo], 'see holiday.jpg and more'), null);
});

test('files are read from the items when the list is empty; screenshots get a name', () => {
  assert.deepEqual(filesOf({ files: [], items: [{ kind: 'string' }, { kind: 'file', getAsFile: () => shot }] }), [shot]);
  const at = new Date('2026-12-29T10:20:30Z');
  assert.deepEqual(pastedItems([shot, pdf, file('image.jpeg', 'image/jpeg')], at).map((i) => i.path), ['pasted-20261229-102030.png', 'a.pdf', 'pasted-20261229-102030-3.jpg']);
  assert.deepEqual(pickedItems([{ ...shot, webkitRelativePath: 'pics/image.png' }, pdf]).map((i) => i.path), ['pics/image.png', 'a.pdf']);
});

// The entries of a drop, as the browser hands them over: a folder is read in batches.
const fileEntry = (name) => ({ isFile: true, name, file: (ok) => ok(file(name)) });
const folder = (name, ...children) => ({ isDirectory: true, name, createReader: () => { const left = [...children]; return { readEntries: (ok) => ok(left.splice(0, 2)) }; } });
const drop = (...entries) => ({ files: [], items: entries.map((e) => ({ kind: 'file', webkitGetAsEntry: () => e, getAsFile: () => file(e.name) })) });

test('a dropped folder keeps its shape, whatever its batches', async () => {
  const items = await droppedItems(drop(folder('site', fileEntry('a'), fileEntry('b'), folder('img', fileEntry('c')), fileEntry('d')), fileEntry('loose')));
  assert.deepEqual(items.map((i) => i.path), ['site/a', 'site/b', 'site/img/c', 'site/d', 'loose']);
  assert.equal(topCount(items), 2);
  const many = await droppedItems(drop(folder('big', ...Array.from({ length: 50 }, (_, i) => fileEntry('f' + i)))), 10);
  assert.ok(many.length > 10 && many.length < 15, 'stops soon after the limit');
  assert.deepEqual(await droppedItems(drop(folder('empty'))), []);
});

test('what a drag carries', () => {
  assert.equal(carries(['Files', 'text/uri-list']), 'files');
  assert.equal(carries(['application/x-ghostdev-path']), 'path');
  assert.equal(carries(['text/uri-list', 'text/plain']), 'link');
  assert.equal(carries(['text/plain']), null);
  assert.deepEqual(linksOf('# x\r\nhttps://a.example/1\r\njavascript:1\r\n'), ['https://a.example/1']);
});

test('what was asked for: by name, by type, and unknown types are left to the server', () => {
  const list = ['.csv', 'image/*', 'application/pdf'];
  for (const ok of [item('A.CSV', 'application/vnd.ms-excel'), item('x', 'image/heic'), item('x', 'application/pdf'), item('x.dat', '')]) assert.ok(accepts(list, ok), ok.path);
  assert.ok(!accepts(list, item('x.txt', 'text/plain')));
  assert.ok(accepts([], item('x', 'text/plain')));
});

test('refused before anything is sent', () => {
  const limits = { file: 10, total: 15, files: 2 };
  assert.equal(problem([], limits).key, 'drop_e_empty');
  assert.equal(problem([item('a'), item('b'), item('c')], limits).key, 'drop_e_tooMany');
  assert.deepEqual(problem([item('d/a', '', 11)], limits), { key: 'drop_e_tooLarge', vars: { name: 'a', max: '10' } });
  assert.equal(problem([item('a', '', 9), item('b', '', 9)], limits).key, 'drop_e_totalTooLarge');
  assert.equal(problem([item('a', '', 9)], limits), null);
  assert.deepEqual(titleOf([item('d/a'), item('d/b'), item('c')]), { name: 'd/', more: 1 });
});

test('a path goes into a message at the cursor, apart from its words', () => {
  assert.deepEqual(insertAt('', 0, 0, '@/a '), { value: '@/a ', at: 4 });
  assert.deepEqual(insertAt('see', 3, 3, '@/a '), { value: 'see @/a ', at: 8 });
  assert.deepEqual(insertAt('see now', 4, 4, '@/a '), { value: 'see @/a now', at: 8 });
  assert.deepEqual(insertAt('see XX now', 4, 6, '@/a '), { value: 'see @/a now', at: 8 });
});

test('every text of the feature exists in four languages, and is used', () => {
  const code = ['drop', 'terminal', 'sessions', 'sidebar', 'chat', 'panels/files', 'assistant'].flatMap((dir) => readdirSync(join(js, dir)).filter((f) => f.endsWith('.js')).map((f) => read(dir + '/' + f))).join('\n');
  const asked = new Set(code.match(/'drop_\w+'/g).map((k) => k.slice(1, -1)));
  for (const key of asked) assert.ok(strings[key], key);
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    assert.ok(row.every((x) => typeof x === 'string' && x.trim()), key);
    const holes = (x) => (x.match(/\{\w+\}/g) || []).sort().join();
    assert.ok(row.every((x) => holes(x) === holes(row[0])), key);
    assert.ok(asked.has(key), 'unused ' + key);
  }
});
