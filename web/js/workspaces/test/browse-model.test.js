import test from 'node:test';
import assert from 'node:assert';
import { crumbsOf, crumbsWithin, isAbsolute, matching, moved, parentOf, sameFolder } from '../browse-model.js';

const paths = (path) => crumbsOf(path).map((c) => c.path);

test('the way down to a folder, on each system', () => {
  assert.deepStrictEqual(crumbsOf('/'), [{ name: '/', path: '/' }]);
  assert.deepStrictEqual(crumbsOf('/opt/colibri/'), [{ name: '/', path: '/' }, { name: 'opt', path: '/opt' }, { name: 'colibri', path: '/opt/colibri' }]);
  assert.deepStrictEqual(crumbsOf('C:\\'), [{ name: 'C:', path: 'C:\\' }]);
  assert.deepStrictEqual(paths('d:/work/my app'), ['d:\\', 'd:\\work', 'd:\\work\\my app']);
  assert.deepStrictEqual(paths('\\\\nas\\media\\films'), ['\\\\nas\\media\\', '\\\\nas\\media\\films']);
  assert.deepStrictEqual(paths('/odd\\name/x'), ['/', '/odd\\name', '/odd\\name/x']);
  for (const path of ['', '~/code', 'code', 'C:code', '\\\\nas']) assert.deepStrictEqual(paths(path), [], path);
  assert.ok(isAbsolute('/a') && isAbsolute('c:/a') && !isAbsolute('C:code') && !isAbsolute('~/a'));
});

test('the folder above', () => {
  assert.strictEqual(parentOf('/opt/colibri'), '/opt');
  assert.strictEqual(parentOf('/opt'), '/');
  assert.strictEqual(parentOf('/'), null);
  assert.strictEqual(parentOf('C:\\Users'), 'C:\\');
  assert.strictEqual(parentOf('\\\\nas\\media'), null);
});

test('the same folder: the case counts, except on Windows', () => {
  assert.ok(sameFolder('/opt/a/', '/opt/a') && !sameFolder('/opt/A', '/opt/a'));
  assert.ok(sameFolder('C:\\Work', 'c:/work/') && !sameFolder('C:\\Work', 'D:\\Work'));
});

test('where only allowed folders are shown, the way starts at one', () => {
  const places = [{ path: '/home/ana' }, { path: '/opt/colibri' }];
  assert.deepStrictEqual(crumbsWithin('/home/ana/code/app', places).map((c) => c.name), ['ana', 'code', 'app']);
  assert.deepStrictEqual(crumbsWithin('/etc/ssl', places).map((c) => c.name), ['ssl']);
});

test('filtering: any part of the name, accents aside, the best first', () => {
  const folders = ['backup', 'Música', 'up'].map((name) => ({ name }));
  const of = (query) => matching(folders, query).map((f) => f.name);
  assert.deepStrictEqual(of('up'), ['up', 'backup']);
  assert.deepStrictEqual(of(' musi'), ['Música']);
  assert.deepStrictEqual(of(''), ['backup', 'Música', 'up']);
});

test('the keys that move', () => {
  assert.deepStrictEqual([moved('ArrowDown', -1, 3), moved('ArrowDown', 2, 3), moved('ArrowUp', -1, 3), moved('ArrowUp', 0, 3)], [0, 2, 2, 0]);
  assert.deepStrictEqual([moved('PageDown', -1, 30), moved('PageDown', 25, 30), moved('PageUp', 5, 30)], [10, 29, 0]);
  assert.deepStrictEqual([moved('a', 0, 3), moved('ArrowDown', -1, 0)], [null, null]);
});
