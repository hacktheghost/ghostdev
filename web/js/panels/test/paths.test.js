import test from 'node:test';
import assert from 'node:assert/strict';
import { baseName, rootOf, toAbsolute, toRelative } from '../files/paths.js';

const A = 'r0123456789', B = 'rabcdef0123';
const unix = { root: '/home/dev', roots: [{ id: A, path: '/opt/colibri' }, { id: B, path: '/opt/colibri/site' }] };

test('paths of the main root are as ever; others carry their root', () => {
  assert.equal(toRelative(unix, '/home/dev'), '');
  assert.equal(toRelative(unix, '/home/dev/code/app'), 'code/app');
  assert.equal(toRelative(unix, '/opt/colibri/'), '//' + A);
  assert.equal(toRelative(unix, '/opt/colibri/agent/x.js'), `//${A}/agent/x.js`);
  assert.equal(toRelative(unix, '/opt/colibri/site/i.html'), `//${B}/i.html`, 'the closest root');
  for (const path of ['/home/developer', '/opt/colibri2/x', '/etc', '', null]) assert.equal(toRelative(unix, path), null);
  for (const path of ['/home/dev/code/app', '/home/dev', '/opt/colibri', '/opt/colibri/agent/x.js']) assert.equal(toAbsolute(unix, toRelative(unix, path)), path);
  assert.equal(rootOf(`//${A}/x/y`), '//' + A);
  assert.equal(rootOf('//' + A), '//' + A);
  assert.equal(rootOf(A + '/x'), '');
  assert.equal(toRelative({ root: '/', roots: [] }, '/etc/x'), 'etc/x');
  assert.equal(toAbsolute({ root: '/', roots: [] }, 'etc/x'), '/etc/x');
  assert.equal(toAbsolute({ root: '', roots: [] }, ''), '/');
});

test('Windows: either slash, any case, and drive roots', () => {
  const win = { root: 'C:\\Users\\Dev', roots: [{ id: A, path: 'D:\\' }] };
  assert.equal(toRelative(win, 'c:\\users\\dev\\Code\\App'), 'Code/App');
  assert.equal(toRelative(win, 'C:/Users/Dev/x'), 'x');
  assert.equal(toRelative(win, 'D:\\work\\a.txt'), `//${A}/work/a.txt`);
  assert.equal(toRelative(win, 'D:\\'), '//' + A);
  assert.equal(toRelative(win, 'E:\\x'), null);
  assert.equal(toAbsolute(win, 'Code/App'), 'C:\\Users\\Dev\\Code\\App');
  assert.equal(toAbsolute(win, `//${A}/work`), 'D:\\work');
  assert.equal(toAbsolute(win, '//' + A), 'D:\\');
});

test('the name a path suggests', () => {
  assert.deepEqual(['/opt/colibri/', 'D:\\work\\app\\', '~/code/app', '/', 'a\\b'].map(baseName), ['colibri', 'app', 'app', '/', 'a\\b']);
});
