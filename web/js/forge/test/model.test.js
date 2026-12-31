import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDisplayName,
  checkDuration,
  extractCheckLogs,
  findExistingWorkspace,
  hasSearchPreset,
  labelColor,
  mergeControlState,
  mergeErrorInfo,
  nextStep,
  prTabSummary,
  prWorkspaceAction,
  repoListUrl,
  safeWebUrl,
  shortSha,
  toggleSearchPreset,
  unresolvedCommentCount,
} from '../model.js';

const basePr = (patch = {}) => ({
  number: 12,
  title: 'Fix login redirect loop',
  state: 'open',
  draft: false,
  url: 'https://github.com/acme/widgets/pull/12',
  author: 'ana',
  head: 'fix-login',
  headSha: 'c888c790b470acd5b14043e30b093555316939cb',
  base: 'main',
  crossRepository: false,
  headOwner: 'acme',
  mergeable: 'mergeable',
  mergeState: 'clean',
  conflicts: false,
  review: 'approved',
  autoMerge: null,
  checks: { passing: 3, failing: 0, pending: 0, total: 3, truncated: false, items: [] },
  reviews: [],
  ...patch,
});

test('safeWebUrl and labelColor reject unsafe values', () => {
  assert.equal(safeWebUrl('https://github.com/acme/widgets/pull/12'), 'https://github.com/acme/widgets/pull/12');
  assert.equal(safeWebUrl('http://localhost:8080/a'), 'http://localhost:8080/a');
  assert.equal(safeWebUrl('javascript:alert(1)'), null);
  assert.equal(safeWebUrl('data:text/html,hi'), null);
  assert.equal(safeWebUrl(''), null);

  assert.equal(labelColor('d73a4a'), '#d73a4a');
  assert.equal(labelColor('00FFaa'), '#00FFaa');
  assert.equal(labelColor('red; background:url(x)'), null);
  assert.equal(labelColor('#d73a4a'), null);
  assert.equal(shortSha('c888c790b470'), 'c888c790');
});

test('checkDisplayName and checkDuration', () => {
  assert.equal(checkDisplayName({ workflow: 'CI', name: 'build' }), 'CI / build');
  assert.equal(checkDisplayName({ workflow: null, name: 'coverage' }), 'coverage');
  assert.equal(checkDuration('2026-01-01T00:00:00Z', '2026-01-01T00:00:45Z'), '45s');
  assert.equal(checkDuration('2026-01-01T00:00:00Z', '2026-01-01T00:01:12Z'), '1m 12s');
  assert.equal(checkDuration('2026-01-01T00:00:00Z', '2026-01-01T01:05:00Z'), '1h 05m');
  assert.equal(checkDuration('2026-01-01T00:00:00Z', null), '');
  assert.equal(checkDuration('2026-01-01T00:02:00Z', '2026-01-01T00:01:00Z'), '');
});

test('nextStep follows the specification priority table', () => {
  // Merged
  const merged = nextStep(basePr({ state: 'merged' }));
  assert.equal(merged.key, 'git_prNextMerged');
  assert.equal(merged.rail, 'calm');
  assert.equal(merged.second, null);

  // Closed
  const closed = nextStep(basePr({ state: 'closed' }));
  assert.equal(closed.key, 'git_prNextClosed');
  assert.equal(closed.rail, 'none');

  // Conflicts beat failing checks, and failing checks become the second line
  const conflicts = nextStep(basePr({
    conflicts: true,
    mergeState: 'dirty',
    checks: { passing: 0, failing: 2, pending: 0, total: 2, items: [] },
  }));
  assert.equal(conflicts.key, 'git_prNextConflicts');
  assert.equal(conflicts.rail, 'danger');
  assert.equal(conflicts.second.key, 'git_prNextChecks');
  assert.equal(conflicts.second.vars.n, 2);

  // Failing checks + changes requested with 2 unresolved threads
  const failing = nextStep(
    basePr({
      mergeState: 'blocked',
      review: 'changes_requested',
      checks: { passing: 2, failing: 2, pending: 1, total: 5, items: [] },
    }),
    { total: 3, unresolved: 2, items: [{ resolved: false }, { resolved: false }, { resolved: true }] },
  );
  assert.equal(failing.key, 'git_prNextChecks');
  assert.equal(failing.vars.n, 2);
  assert.equal(failing.rail, 'danger');
  assert.equal(failing.second.key, 'git_prNextComments');
  assert.equal(failing.second.vars.n, 2);

  // Changes requested with 1 comment
  const reviewOnly = nextStep(
    basePr({ review: 'changes_requested', mergeState: 'blocked' }),
    { total: 1, unresolved: 1, items: [{ resolved: false }] },
  );
  assert.equal(reviewOnly.key, 'git_prNextComments1');
  assert.equal(reviewOnly.rail, 'warn');

  // Draft
  const draft = nextStep(basePr({ draft: true, review: null }));
  assert.equal(draft.key, 'git_prNextDraft');
  assert.equal(draft.rail, 'warn');
  assert.equal(draft.vars.provider, 'GitHub');

  // Behind
  const behind = nextStep(basePr({ mergeState: 'behind' }));
  assert.equal(behind.key, 'git_prNextBehind');
  assert.equal(behind.vars.base, 'main');
  assert.equal(behind.rail, 'warn');

  // Waiting for checks
  const pending = nextStep(basePr({ checks: { passing: 1, failing: 0, pending: 1, total: 2, items: [] }, review: null }));
  assert.equal(pending.key, 'git_prNextWaitChecks1');
  assert.equal(pending.rail, 'none');

  // Waiting for review
  const reviewWait = nextStep(basePr({ review: 'review_required', mergeState: 'blocked' }));
  assert.equal(reviewWait.key, 'git_prNextWaitReview');
  assert.equal(reviewWait.rail, 'none');

  // Unknown mergeable
  const unknown = nextStep(basePr({ mergeable: 'unknown', mergeState: 'unknown', review: null }));
  assert.equal(unknown.key, 'git_prNextUnknown');
  assert.equal(unknown.rail, 'none');

  // Ready to merge
  const ready = nextStep(basePr());
  assert.equal(ready.key, 'git_prNextReady');
  assert.equal(ready.rail, 'accent');
  assert.equal(ready.second, null);
});

test('unresolvedCommentCount includes open threads and changes_requested reviews with body', () => {
  const pr = basePr({
    reviews: [
      { author: 'bea', state: 'changes_requested', body: 'Please split this.' },
      { author: 'carl', state: 'changes_requested', body: '   ' },
      { author: 'dan', state: 'approved', body: 'LGTM' },
    ],
  });
  const threads = { unresolved: 2, items: [{ resolved: false }, { resolved: true }, { resolved: false }] };
  assert.equal(unresolvedCommentCount(pr, threads), 3);
});

test('prTabSummary reflects check failures, pending, passing, draft, merged, closed', () => {
  assert.equal(prTabSummary(basePr({ state: 'merged' })).mark, 'merged');
  assert.equal(prTabSummary(basePr({ state: 'closed' })).mark, 'closed');
  assert.equal(prTabSummary(basePr({ checks: { failing: 1, pending: 1, passing: 1 } })).mark, 'fail');
  assert.equal(prTabSummary(basePr({ checks: { failing: 0, pending: 2, passing: 1 } })).mark, 'pending');
  assert.equal(prTabSummary(basePr({ checks: { failing: 0, pending: 0, passing: 2 } })).mark, 'pass');
  assert.equal(prTabSummary(basePr({ draft: true, checks: { failing: 0, pending: 0, passing: 0 } })).mark, 'draft');
  assert.equal(prTabSummary(basePr({ checks: { failing: 0, pending: 0, passing: 0 } })).mark, 'open');
});

test('extractCheckLogs pulls indented job logs by check index', () => {
  const text = [
    '2 CI checks are failing on GitHub pull request #12 (Fix login).',
    'https://github.com/acme/widgets/pull/12',
    'Branch fix-login at c888c790.',
    '',
    '1. CI / build: failure',
    '   https://github.com/acme/widgets/actions/runs/900/job/901',
    '   End of the log of the failed job:',
    '       npm test',
    '       AssertionError: expected 1 to equal 2',
    '           at test/a.test.js:10:3',
    '',
    '2. coverage: error',
    '   https://ci.example/coverage',
    '   (no log available here: open the link, or run the check locally)',
  ].join('\n');
  const logs = extractCheckLogs(text, [{ name: 'build' }, { name: 'coverage' }]);
  assert.equal(logs.size, 1);
  assert.equal(logs.get(0), 'npm test\nAssertionError: expected 1 to equal 2\n    at test/a.test.js:10:3\n');
  assert.equal(logs.has(1), false);
});

test('mergeControlState covers ready, unstable, blocked, pending, conflicts, behind, draft, unknown, autoOn, queued, merged, closed', () => {
  // Clean
  const clean = mergeControlState(basePr());
  assert.equal(clean.mode, 'ready');
  assert.equal(clean.buttonDisabled, false);
  assert.equal(clean.showCheckbox, false);
  assert.equal(clean.unstable, false);

  // Unstable
  const unstable = mergeControlState(basePr({ mergeState: 'unstable' }));
  assert.equal(unstable.mode, 'ready');
  assert.equal(unstable.unstable, true);

  // Blocked without auto-merge vs with auto-merge checked
  const blocked = mergeControlState(basePr({ mergeState: 'blocked', checks: { failing: 2, pending: 0, passing: 1 }, review: 'changes_requested' }));
  assert.equal(blocked.mode, 'blocked');
  assert.equal(blocked.buttonDisabled, true);
  assert.equal(blocked.showCheckbox, true);
  assert.equal(blocked.reasons.length, 2);

  const blockedAuto = mergeControlState(basePr({ mergeState: 'blocked', checks: { failing: 2, pending: 0, passing: 1 } }), { autoChecked: true });
  assert.equal(blockedAuto.buttonDisabled, false);

  // Pending checks suggest auto-merge
  const pending = mergeControlState(basePr({ mergeState: 'clean', checks: { failing: 0, pending: 1, passing: 2 } }));
  assert.equal(pending.mode, 'pending');
  assert.equal(pending.suggestAuto, true);
  assert.equal(pending.buttonDisabled, true);

  // Conflicts / behind / draft / unknown / autoOn / queued / merged / closed
  assert.equal(mergeControlState(basePr({ conflicts: true })).mode, 'conflicts');
  assert.equal(mergeControlState(basePr({ mergeState: 'behind' })).mode, 'behind');
  assert.equal(mergeControlState(basePr({ draft: true })).mode, 'draft');
  assert.equal(mergeControlState(basePr({ mergeable: 'unknown' })).mode, 'unknown');
  assert.equal(mergeControlState(basePr({ autoMerge: { method: 'squash', by: 'ana' } })).mode, 'autoOn');
  assert.equal(mergeControlState(basePr(), { queued: true }).mode, 'queued');
  assert.equal(mergeControlState(basePr({ state: 'merged' })).mode, 'merged');
  assert.equal(mergeControlState(basePr({ state: 'closed' })).mode, 'closed');

  // Unpushed and uncommitted warnings
  const warn = mergeControlState(basePr(), { status: { ahead: 2, files: [{ path: 'a.js' }] } });
  assert.deepEqual(warn.warnings.map((w) => w.key), ['git_prUnpushed', 'git_prUncommitted']);
});

test('mergeErrorInfo maps every documented server error code', () => {
  assert.deepEqual(mergeErrorInfo({ code: 'pr.headChanged' }).action, 'refresh');
  assert.deepEqual(mergeErrorInfo({ code: 'pr.conflicts' }, { base: 'main' }), { key: 'git_prConflictsLine', vars: { base: 'main' }, action: 'conflicts' });
  assert.equal(mergeErrorInfo({ code: 'pr.blocked' }).action, 'auto');
  assert.equal(mergeErrorInfo({ code: 'pr.draft' }).action, 'refresh');
  assert.equal(mergeErrorInfo({ code: 'pr.closed' }).action, 'refresh');
  assert.equal(mergeErrorInfo({ code: 'pr.methodNotAllowed' }).action, 'method');
  assert.equal(mergeErrorInfo({ code: 'pr.autoMergeUnavailable' }).action, 'settings');
  assert.equal(mergeErrorInfo({ code: 'forge.forbidden' }).key, 'git_eForbidden2');
  assert.equal(mergeErrorInfo({ code: 'forge.auth' }).action, 'auth');
  assert.equal(mergeErrorInfo({ code: 'forge.timeout' }).action, 'checkAgain');
  assert.equal(mergeErrorInfo({ code: 'forge.network' }).action, 'checkAgain');
  assert.equal(mergeErrorInfo({ code: 'forge.rateLimited' }).key, 'git_eRateLimited');
  assert.equal(mergeErrorInfo({ message: 'weird' }).raw, 'weird');
});

test('search preset helpers toggle tokens cleanly', () => {
  assert.equal(hasSearchPreset('label:bug assignee:@me', 'assignee:@me'), true);
  assert.equal(hasSearchPreset('label:bug', 'assignee:@me'), false);
  assert.equal(toggleSearchPreset('label:bug', 'assignee:@me'), 'label:bug assignee:@me');
  assert.equal(toggleSearchPreset('label:bug assignee:@me', 'assignee:@me'), 'label:bug');
  assert.equal(toggleSearchPreset('', 'author:@me'), 'author:@me');
});

test('findExistingWorkspace and prWorkspaceAction', () => {
  const workspaces = [
    { id: 'w1', projectId: 'p1', name: '#42 Login loop', branch: 'issue-42-login-loop', status: 'ready' },
    { id: 'w2', projectId: 'p1', name: 'Topic work', branch: 'fix-login', status: 'ready' },
    { id: 'w3', projectId: 'p1', name: 'Old', branch: 'old', status: 'archived' },
  ];
  assert.equal(findExistingWorkspace({ id: '42', key: '#42' }, 'issues', workspaces, 'p1')?.id, 'w1');
  assert.equal(findExistingWorkspace({ number: 12, head: 'fix-login', crossRepository: false }, 'prs', workspaces, 'p1')?.id, 'w2');
  assert.equal(findExistingWorkspace({ id: '99', key: '#99' }, 'issues', workspaces, 'p1'), null);

  // Checked out in a workspace -> open it
  const open = prWorkspaceAction({
    blocked: { code: 'pr.branchCheckedOut', params: { branch: 'fix-login' } },
    checkout: { head: 'fix-login', branchCheckedOut: true },
  }, workspaces, 'p1');
  assert.equal(open.kind, 'open');
  assert.equal(open.workspace.id, 'w2');

  // Checked out outside ghostdev -> blocked
  const blocked = prWorkspaceAction({
    blocked: { code: 'pr.branchCheckedOut', params: { branch: 'other' } },
    checkout: { head: 'other', branchCheckedOut: true },
  }, workspaces, 'p1');
  assert.equal(blocked.kind, 'blocked');
  assert.equal(blocked.key, 'fg_prBranchCheckedOut');

  // Reusing a local branch that is not at head -> start with reuse note
  const reuse = prWorkspaceAction({
    blocked: null,
    create: { name: '#12 Fix', branch: 'feature', base: 'origin/main', reuseBranch: true },
    checkout: { head: 'feature', branchExists: true, branchAtHead: false, branchCheckedOut: false },
  }, workspaces, 'p1');
  assert.equal(reuse.kind, 'start');
  assert.equal(reuse.noteKey, 'fg_prReuseNote');

  // Repo list URL extraction
  assert.equal(repoListUrl([{ url: 'https://github.com/acme/widgets/issues/42' }], 'issues'), 'https://github.com/acme/widgets/issues');
  assert.equal(repoListUrl([{ url: 'https://github.com/acme/widgets/pull/12' }], 'prs'), 'https://github.com/acme/widgets/pulls');
});
