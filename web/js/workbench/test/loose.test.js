// A plain session exists because somebody asked for it: none is made by itself, none comes back.
import test from 'node:test';
import assert from 'node:assert/strict';

const kept = new Map();
globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {} }) };
const store = await import('../../core/store.js');
const { createLoose } = await import('../loose.js');
const { SESSIONS, loadLayout, saveLayout } = await import('../persist.js');

const tab = (session) => ({ id: 't-' + session, kind: 'terminal', session });

test('nothing open stays nothing open: first run, a reload, and after ghostdev 2', () => {
  assert.equal(loadLayout(SESSIONS).tabs.size, 0, 'a first run');
  saveLayout(SESSIONS, loadLayout(SESSIONS));
  const again = loadLayout(SESSIONS);
  assert.deepEqual([again.tabs.size, again.root.kind, again.root.tabs], [0, 'group', []], 'a reload');
  kept.clear();
  kept.set('ghost.dev.tabs', JSON.stringify({ tabs: [], active: 0 }));
  assert.equal(loadLayout(SESSIONS).tabs.size, 0);
  kept.set('ghost.dev.tabs', JSON.stringify({ tabs: [{ name: 'main', session: 'g-main' }], active: 0 }));
  assert.deepEqual([...loadLayout(SESSIONS).tabs.values()].map((x) => x.session), ['g-main'], 'one that the user has stays until it is closed');
});

test('a tab whose session ended goes, and is never made anew by looking at it', () => {
  let clock = 0;
  const loose = createLoose({ now: () => clock });
  assert.deepEqual([loose.mayAttach('g-main'), loose.stale([tab('g-main')])], [false, []], 'before the list has come nothing is known');
  store.setSessions([{ name: 'g-main', state: 'shell' }]);
  store.setLost([]);
  assert.deepEqual([loose.mayAttach('g-main'), loose.stale([tab('g-main'), tab('g-gone')])], [true, ['t-g-gone']]);
  store.setSessions([]);
  assert.deepEqual([loose.mayAttach('g-main'), loose.stale([tab('g-main')])], [false, ['t-g-main']]);
  store.setLost([{ session: 'g-main', workspaceId: null, agent: 'shell', reason: 'restart', how: 'shell' }]);
  assert.deepEqual(loose.stale([tab('g-main')]), [], 'a restart ended it: its tab offers it');
  store.setLost([], ['g-main']);

  loose.ask('g-dev-1');
  assert.deepEqual([loose.mayAttach('g-dev-1'), loose.stale([tab('g-dev-1')])], [true, []], 'asked for: attaching makes it');
  loose.renamed('g-dev-1', 'g-notes');
  assert.deepEqual([loose.mayAttach('g-dev-1'), loose.mayAttach('g-notes')], [false, true]);
  store.setSessions([{ name: 'g-notes', state: 'shell' }]);
  loose.stale([tab('g-notes')]);
  store.setSessions([]);
  assert.deepEqual([loose.mayAttach('g-notes'), loose.stale([tab('g-notes')])], [false, ['t-g-notes']], 'asked for once');

  loose.expect('g-setup');
  assert.deepEqual([loose.mayAttach('g-setup'), loose.stale([tab('g-setup')])], [false, []], 'the server is making it');
  clock = loose.WAIT + 1;
  assert.deepEqual(loose.stale([tab('g-setup')]), ['t-g-setup'], 'but does not take for ever');
});
