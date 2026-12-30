// Sessions a restart ended, in the page: what is lost, what keeps its tab, who takes it over.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../../core/store.js';
import { stateOfWorkspace } from '../../sidebar/model.js';
import { succeed } from '../persist.js';

const layout = (sessions, closed = []) => ({ tabs: new Map(sessions.map((s, i) => ['t' + i, { id: 't' + i, kind: 'terminal', session: s }])), closed: new Set(closed) });

test('the session started in place of one that ended takes over its tab', () => {
  const l = layout(['gw-aaaaaaaa-1', 'gw-aaaaaaaa-2']);
  assert.equal(succeed(l, { name: 'gw-aaaaaaaa-5', was: ['gw-aaaaaaaa-4', 'gw-aaaaaaaa-2'] }), 't1', 'also when this browser missed a restart');
  assert.deepEqual([...l.tabs.values()].map((x) => x.session), ['gw-aaaaaaaa-1', 'gw-aaaaaaaa-5']);
  assert.equal(succeed(l, { name: 'gw-aaaaaaaa-5', was: ['gw-aaaaaaaa-4', 'gw-aaaaaaaa-2'] }), null, 'once');
  assert.equal(succeed(l, { name: 'gw-aaaaaaaa-6', was: ['gw-aaaaaaaa-3'] }), null);
  const shut = layout([], ['gw-aaaaaaaa-1']);
  assert.equal(succeed(shut, { name: 'gw-aaaaaaaa-2', was: ['gw-aaaaaaaa-1'] }), null);
  assert.deepEqual([...shut.closed], ['gw-aaaaaaaa-2'], 'a tab the user closed stays closed');
});

test('a lost session is offered until it runs again, and its tab waits for the new one', () => {
  const entry = (session, workspaceId) => ({ session, workspaceId, agent: 'claude', reason: 'restart', how: 'conversation' });
  assert.equal(store.lostKnown(), false);
  store.setSessions([{ name: 'g-1', state: 'shell' }]);
  store.setLost([entry('gw-aaaaaaaa-1', 'aaaaaaaa'), entry('gw-aaaaaaaa-2', 'aaaaaaaa'), entry('g-1', null)]);
  assert.equal(store.lostKnown(), true);
  assert.deepEqual(store.lostOf('aaaaaaaa').map((p) => p.session), ['gw-aaaaaaaa-1', 'gw-aaaaaaaa-2']);
  assert.equal(store.lost('g-1'), null, 'a session that is listed is not lost');
  store.setLost([entry('gw-aaaaaaaa-2', 'aaaaaaaa')]);
  assert.equal(store.lost('gw-aaaaaaaa-1'), null);
  assert.equal(store.keepsPlace('gw-aaaaaaaa-1'), true, 'started again: the new session is on its way');
  store.setLost([], ['gw-aaaaaaaa-2']);
  assert.equal(store.keepsPlace('gw-aaaaaaaa-2'), false, 'forgotten here: nothing will come');
});

test('a workspace with nothing but stopped sessions says so; one that works does not', () => {
  const ws = { id: 'a', status: 'ready' };
  assert.equal(stateOfWorkspace(ws, [], [{ session: 'x' }]), 'stopped');
  assert.equal(stateOfWorkspace(ws, [{ state: 'busy' }], [{ session: 'x' }]), 'busy');
  assert.equal(stateOfWorkspace({ ...ws, status: 'archived' }, [], [{ session: 'x' }]), 'archived');
  assert.equal(stateOfWorkspace(ws, []), 'idle');
});
