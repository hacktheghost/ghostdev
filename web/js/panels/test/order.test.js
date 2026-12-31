import test from 'node:test';
import assert from 'node:assert/strict';
import { moved, ordered } from '../order.js';

test('the default order does not depend on what loaded first', () => {
  assert.deepEqual(ordered(['info', 'messages', 'agent-browser', 'artifacts', 'database', 'files', 'changes', 'preview', 'search'], null), ['changes', 'files', 'search', 'preview', 'agent-browser', 'database', 'artifacts', 'messages', 'info']);
  assert.deepEqual(ordered(['new-one', 'files'], null), ['files', 'new-one']);
});

test("the user's order wins; a panel it does not know goes next to its neighbour", () => {
  assert.deepEqual(ordered(['changes', 'files', 'search', 'info'], ['info', 'files', 'changes', 'gone']), ['info', 'files', 'changes', 'search']);
});

test('moving stops at the ends', () => {
  assert.deepEqual(moved(['a', 'b', 'c'], 'c', -1), ['a', 'c', 'b']);
  assert.deepEqual(moved(['a', 'b', 'c'], 'a', -1), ['a', 'b', 'c']);
});
