import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_LABELS, commandFor, explainFailure, failureText, readFailure } from '../failures.js';

// An error as the shell's API client builds it: status plus the fields of the body.
const apiError = (status, message, extra = {}) => Object.assign(new Error(message), { status, data: { error: message, ...extra } }, extra);
const explain = (action, status, message, extra) => explainFailure(readFailure(action, apiError(status, message, extra)));

test('every flag of the backend gets its own message and next step', () => {
  const cases = [
    [['push', 401, 'no', { auth: true }], 'git_eAuth', ['copyRemote', 'terminal']],
    [['pr', 401, 'no', { auth: true }], 'git_eGhAuth', ['copyGhAuth', 'terminal']],
    [['push', 409, 'ahead', { diverged: true }], 'git_eDiverged', ['pullRebase', 'pullMerge']],
    [['push', 409, 'x', { noUpstream: true }], 'git_eNoUpstream', ['publish']],
    [['push', 409, 'x', { noRemote: true }], 'git_eNoRemote', ['copyAddRemote']],
    [['pull', 409, 'x', { detached: true }], 'git_eDetached', ['terminal']],
    [['update', 409, 'x', { dirty: true }], 'git_eDirty', ['showChanges']],
    [['stage-hunk', 409, 'x', { stale: true }], 'git_eStale', []],
    [['stage', 409, 'x', { locked: true }], 'git_eLocked', ['retry']],
    [['commit', 409, 'x', { nothingStaged: true }], 'git_eNothingStaged', []],
    [['continue', 409, 'x', { empty: true, operation: 'rebase' }], 'git_eEmpty', ['abort']],
    [['commit', 409, 'x', { operation: 'merge' }], 'git_eOperation', []],
    [['commit', 422, 'x', { identity: true }], 'git_eIdentity', ['copyIdentity', 'terminal']],
    [['commit', 422, 'x', { signing: true }], 'git_eSigning', ['terminal']],
    [['commit', 422, 'x', { hookOutput: 'lint failed' }], 'git_eHook', ['noVerify']],
    [['push', 422, 'x', { hookOutput: 'no' }], 'git_eHook', []],
    [['fetch', 502, 'x', { network: true }], 'git_eNetwork', ['retry']],
    [['fetch', 504, 'git fetch timed out'], 'git_eTimeout', ['retry']],
    [['push', 422, 'the remote rejected the push (protected)'], 'git_eRejected', []],
    [['generate', 503, 'Claude Code is not installed, so messages cannot be generated'], 'git_eAiMissing', []],
    [['generate', 503, 'the AI command failed: boom'], 'git_eAiFailed', []],
    [['pr', 503, 'the GitHub CLI (gh) is not installed'], 'git_eGhMissing', []],
    [['status', 503, 'git is not installed'], 'git_eGitMissing', []],
    [['status', 409, 'x', { notGit: true }], 'git_notRepo', ['retry']],
    [['status', 409, 'x', { notGit: true, insideRepo: '/srv/app' }], 'git_notRepoInside', ['retry']],
    [['status', 409, 'x', { notGit: true, gitDir: true }], 'git_notRepoGitDir', ['retry']],
    [['status', 409, 'x', { missing: true }], 'git_eMissing', ['retry']],
    [['diff', 403, 'path leads outside the repository'], 'git_eForbidden', []],
    [['diff', 404, 'no such file'], 'git_eNotFound', ['retry']],
    [['diff', 413, 'file too large'], 'git_eTooLarge', []],
    [['diff', 400, 'x', { noBase: true }], 'git_noBase', []],
    [['pr', 409, 'exists', { url: 'https://github.com/a/b/pull/1' }], 'git_ePrExists', []],
  ];
  for (const [args, key, actions] of cases) {
    const got = explain(...args);
    assert.equal(got.key, key, args.join(' '));
    assert.deepEqual(got.actions, actions, args.join(' '));
    for (const id of got.actions) assert.ok(ACTION_LABELS[id], 'label for ' + id);
  }
});

test('conflicts say how many files, or ask to resolve them first', () => {
  const stopped = explain('pull', 409, 'x', { conflicts: true, operation: 'merge', files: ['a', 'b'] });
  assert.deepEqual([stopped.key, stopped.vars.n], ['git_eConflicts', 2]);
  assert.equal(explain('pull', 409, 'x', { conflicts: true, operation: 'merge', files: ['a'] }).key, 'git_eConflicts1');
  assert.equal(explain('commit', 409, 'x', { conflicts: true }).key, 'git_eConflictsFirst');
});

test('a request that got no answer is reported as such', () => {
  assert.equal(explainFailure(readFailure('stage', new Error('Failed to fetch'))).key, 'git_eUnreachable');
});

test('unknown failures keep the server message; known ones are translated', () => {
  const t = (key) => ({ git_eDiverged: 'Pull first.', git_eOperation: 'A {operation} is running.' })[key] || key;
  assert.equal(failureText(readFailure('push', apiError(500, 'git push failed: weird')), t), 'git push failed: weird');
  assert.equal(failureText(readFailure('push', apiError(409, 'raw', { diverged: true })), t), 'Pull first.');
  assert.equal(failureText(readFailure('commit', apiError(409, 'raw', { operation: 'merge' })), t), 'A merge is running.');
});

test('commands to copy follow the failed action', () => {
  assert.equal(commandFor('copyRemote', 'push'), 'git push');
  assert.equal(commandFor('copyRemote', 'update'), 'git fetch');
  assert.match(commandFor('copyIdentity'), /user\.email/);
  assert.equal(commandFor('retry'), '');
});
