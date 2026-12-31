import test from 'node:test';
import assert from 'node:assert/strict';
import { isCommit, isPublished, joinMessage, primaryAction, splitCommitMessage, summarize } from '../state.js';

const file = (over = {}) => ({ path: 'a', staged: false, unstaged: false, untracked: false, conflicted: false, ...over });
const status = (over = {}) => ({ branch: 'feat', upstream: 'origin/feat', ahead: 0, behind: 0, operation: null, remotes: ['origin'], files: [], ...over });

test('summarize counts a partially staged file on both sides', () => {
  assert.deepEqual(summarize(status({ files: [file({ staged: true, unstaged: true }), file({ untracked: true }), file({ conflicted: true, staged: true })] })),
    { staged: 1, unstaged: 1, untracked: 1, conflicted: 1 });
});

test('a branch is published only when its upstream has the same name', () => {
  assert.equal(isPublished(status()), true);
  assert.equal(isPublished(status({ upstream: 'origin/main' })), false);
  assert.equal(isPublished(status({ upstream: null })), false);
  assert.equal(isPublished(status({ branch: 'agent/x', upstream: 'origin/agent/x' })), true);
});

test('the main button follows the repository state', () => {
  const action = (over, options) => primaryAction(status(over), options).id;
  assert.equal(action({ files: [file({ conflicted: true })] }), 'conflicts');
  assert.equal(action({ operation: 'rebase' }), 'operation');
  assert.deepEqual(primaryAction(status({ operation: 'merge', files: [file({ staged: true })] })), { id: 'commit', merge: true, count: 1 });
  assert.equal(action({ files: [file({ unstaged: true })] }, { amend: true }), 'amend');
  assert.deepEqual(primaryAction(status({ files: [file({ staged: true }), file({ unstaged: true })] })), { id: 'commit', count: 1 });
  assert.deepEqual(primaryAction(status({ files: [file({ unstaged: true }), file({ untracked: true })] })), { id: 'stage-commit', count: 2 });
  assert.equal(action({}), 'clean');
  assert.equal(action({ upstream: null }), 'publish');
  assert.equal(action({ upstream: 'origin/main', ahead: 2 }), 'publish');
  assert.equal(action({ upstream: 'origin/main', behind: 3 }), 'pull');
  assert.equal(action({ ahead: 2 }), 'push');
  assert.equal(action({ behind: 2 }), 'pull');
  assert.equal(action({ ahead: 1, behind: 1 }), 'sync');
  assert.deepEqual(primaryAction(status({ upstream: null, remotes: [] })), { id: 'clean', noRemote: true });
  assert.equal(isCommit({ id: 'stage-commit' }), true);
  assert.equal(isCommit({ id: 'push' }), false);
});

test('commit messages are joined and split', () => {
  assert.equal(joinMessage('  Fix it ', ''), 'Fix it');
  assert.equal(joinMessage('Fix it', 'Because.\n\n'), 'Fix it\n\nBecause.');
  assert.deepEqual(splitCommitMessage('Fix it\n\nBecause.\r\nMore.'), { subject: 'Fix it', body: 'Because.\nMore.' });
  assert.deepEqual(splitCommitMessage('Only a subject\n'), { subject: 'Only a subject', body: '' });
});
