// Which view a tab about one project opens in, and what a reload brings back in front.
import test from 'node:test';
import assert from 'node:assert/strict';

const kept = new Map();
globalThis.localStorage = { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };
const { placeFor } = await import('../place.js');
const { loadLayout, saveLayout } = await import('../persist.js');
const { makeWindows } = await import('../../layout/windows.js');

const ws = (id, projectId, extra = {}) => ({ id, projectId, status: 'ready', created: 1, ...extra });
const workspaces = [ws('a1', 'a'), ws('b1', 'b', { created: 2 }), ws('b2', 'b', { created: 3 }), ws('b0', 'b', { status: 'archived' }), ws('c0', 'c', { status: 'archived' }), ws('f', null)];
const place = (projectId, current, extra) => placeFor({ projectId, current, workspaces, ...extra });

test('a view of a project stays on screen, unless that is a workspace of another project', () => {
  assert.equal(place('a', 'a1'), 'a1');
  assert.equal(place('b', 'a1'), 'b1', 'the first that is there');
  assert.equal(place('b', 'a1', { recent: ['a1', 'b2', 'b1'] }), 'b2', 'the one looked at last');
  assert.equal(place('b', 'a1', { recent: ['a1', 'b2'], holds: (id) => id === 'b1' }), 'b1', 'the one where it is open');
  assert.equal(place('b', 'a1', { recent: ['b0'] }), 'b1', 'never an archived one');
  assert.equal(place('c', 'a1'), 'sessions', 'no workspace to go to');
  assert.equal(place('b', 'sessions'), 'sessions', 'the loose sessions are no project\'s');
  assert.equal(place('b', 'f'), 'f', 'nor is a folder');
  assert.equal(place(undefined, 'a1'), 'a1');
});

test('a reload shows the terminal a view was opened from', () => {
  const terminal = (id) => [id, { id, kind: 'terminal', session: 'gw-aaaaaaaa-' + id.slice(1) }];
  const tabs = new Map([terminal('t1'), terminal('t2'), terminal('t3'),
    ['t4', { id: 't4', kind: 'panel', key: 'x', opener: 't2' }], ['t5', { id: 't5', kind: 'panel', key: 'y', opener: 't4' }], ['t6', { id: 't6', kind: 'panel', key: 'z', opener: 'closed' }]]);
  const after = (active) => {
    saveLayout('aaaaaaaa', { root: { id: 'g1', kind: 'group', tabs: ['t1', 't2', 't3', 't4', 't5', 't6'], active }, focus: 'g1', max: null, tabs, closed: new Set(), mode: 'tiles', win: makeWindows() });
    return loadLayout('aaaaaaaa').root.active;
  };
  assert.equal(after('t3'), 't3');
  assert.equal(after('t4'), 't2');
  assert.equal(after('t5'), 't2', 'through a view opened from a view');
  assert.equal(after('t6'), 't3', 'else the nearest before it');
});
