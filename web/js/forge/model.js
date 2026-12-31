// Pure model functions for the pull request view and the issue/PR browser.
// Tested under Node with node:test (no DOM or browser globals).

export const safeWebUrl = (url) => (/^https?:\/\/[^\s<>"]+$/i.test(String(url || '').trim()) ? String(url).trim() : null);

export const labelColor = (hex) => (/^[0-9a-f]{6}$/i.test(String(hex || '').trim()) ? '#' + String(hex).trim() : null);

export const shortSha = (sha) => (sha ? String(sha).slice(0, 8) : '');

export const checkDisplayName = (check) => [check?.workflow, check?.name].filter(Boolean).join(' / ') || 'check';

// Compact duration between two ISO timestamps (e.g. "1m 12s", "45s", "1h 05m").
export function checkDuration(startedAt, completedAt) {
  if (!startedAt || !completedAt) return '';
  const ms = Date.parse(completedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return totalSec + 's';
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return `${min}m ${String(sec).padStart(2, '0')}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h ${String(remMin).padStart(2, '0')}m`;
}

// Counts unresolved review threads plus changes-requested reviews with text when threads are absent.
export function unresolvedCommentCount(pr, threads) {
  const openThreads = threads?.items
    ? threads.items.filter((t) => !t.resolved).length
    : (threads?.unresolved || 0);
  const askingReviews = (pr?.reviews || []).filter((r) => r.state === 'changes_requested' && String(r.body || '').trim()).length;
  return openThreads + askingReviews;
}

// Single "next step" banner at the top of the pull request view, computed from checks, review and mergeability.
export function nextStep(pr, threads, { providerName = 'GitHub' } = {}) {
  if (!pr) return null;
  if (pr.state === 'merged') {
    return { id: 'merged', key: 'git_prNextMerged', vars: { base: pr.base || '' }, rail: 'calm', second: null };
  }
  if (pr.state === 'closed') {
    return { id: 'closed', key: 'git_prNextClosed', vars: {}, rail: 'none', second: null };
  }

  const steps = [];
  const failing = pr.checks?.failing || 0;
  const pending = pr.checks?.pending || 0;
  const comments = unresolvedCommentCount(pr, threads);

  if (pr.conflicts || pr.mergeState === 'dirty') {
    steps.push({ id: 'conflicts', key: 'git_prNextConflicts', vars: { base: pr.base || '' }, rail: 'danger' });
  }
  if (failing > 0) {
    steps.push({ id: 'checks', key: failing === 1 ? 'git_prNextChecks1' : 'git_prNextChecks', vars: { n: failing }, rail: 'danger' });
  }
  if (pr.review === 'changes_requested' || comments > 0) {
    const n = comments || 1;
    steps.push({ id: 'comments', key: n === 1 ? 'git_prNextComments1' : 'git_prNextComments', vars: { n }, rail: 'warn' });
  }
  if (pr.draft) {
    steps.push({ id: 'draft', key: 'git_prNextDraft', vars: { provider: providerName }, rail: 'warn' });
  }
  if (pr.mergeState === 'behind') {
    steps.push({ id: 'behind', key: 'git_prNextBehind', vars: { base: pr.base || '' }, rail: 'warn' });
  }
  if (pending > 0) {
    steps.push({ id: 'wait_checks', key: pending === 1 ? 'git_prNextWaitChecks1' : 'git_prNextWaitChecks', vars: { n: pending }, rail: 'none' });
  }
  if (pr.review === 'review_required') {
    steps.push({ id: 'wait_review', key: 'git_prNextWaitReview', vars: {}, rail: 'none' });
  }
  if (pr.mergeable === 'unknown' || pr.mergeState === 'unknown') {
    steps.push({ id: 'unknown', key: 'git_prNextUnknown', vars: {}, rail: 'none' });
  }

  if (!steps.length) {
    return { id: 'ready', key: 'git_prNextReady', vars: {}, rail: 'accent', second: null };
  }
  const [first, second = null] = steps;
  return { ...first, second };
}

// Status mark and accessible status for the changes panel tab and footer summary.
export function prTabSummary(pr) {
  if (!pr) return null;
  if (pr.state === 'merged') return { mark: 'merged', key: 'git_prMerged', vars: {} };
  if (pr.state === 'closed') return { mark: 'closed', key: 'git_prClosed', vars: {} };
  const failing = pr.checks?.failing || 0;
  const pending = pr.checks?.pending || 0;
  const passing = pr.checks?.passing || 0;
  if (failing > 0) return { mark: 'fail', key: failing === 1 ? 'git_prChecksFail1' : 'git_prChecksFail', vars: { n: failing } };
  if (pending > 0) return { mark: 'pending', key: pending === 1 ? 'git_prChecksRun1' : 'git_prChecksRun', vars: { n: pending } };
  if (passing > 0) return { mark: 'pass', key: passing === 1 ? 'git_prChecksOk1' : 'git_prChecksOk', vars: { n: passing } };
  if (pr.draft) return { mark: 'draft', key: 'git_prDraftState', vars: {} };
  return { mark: 'open', key: 'git_prOpen', vars: {} };
}

// Extracts per-check log excerpts from the prompt text returned by GET /git/pr/prompt/checks.
// Returns a Map keyed by 0-based index (matching the `checks` array in the response).
export function extractCheckLogs(promptText, checks = []) {
  const logs = new Map();
  if (!promptText || !checks.length) return logs;
  const lines = String(promptText).replace(/\r\n?/g, '\n').split('\n');
  let idx = -1;
  let inLog = false;
  let buf = [];
  const flush = () => {
    if (idx >= 0 && buf.length) logs.set(idx, buf.join('\n'));
    buf = [];
    inLog = false;
  };
  for (const line of lines) {
    const item = /^(\d+)\.\s+/.exec(line);
    if (item) {
      flush();
      const num = Number(item[1]) - 1;
      idx = num >= 0 && num < checks.length ? num : -1;
      continue;
    }
    if (idx < 0) continue;
    if (line === '   End of the log of the failed job:') {
      inLog = true;
      continue;
    }
    if (inLog) {
      if (line.startsWith('       ')) buf.push(line.slice(7));
      else if (line === '      ' || line === '') buf.push('');
      else flush();
    }
  }
  flush();
  return logs;
}

// Computes the merge section's mode, button state, checkbox visibility, and warning/blocking lines.
export function mergeControlState(pr, { autoChecked = false, queued = false, status = null } = {}) {
  if (!pr) return null;
  const warnings = [];
  if (pr.state === 'open') {
    if (status?.ahead > 0) {
      warnings.push({ key: status.ahead === 1 ? 'git_prUnpushed1' : 'git_prUnpushed', vars: { n: status.ahead }, push: true });
    }
    if ((status?.files?.length || 0) > 0) {
      warnings.push({ key: 'git_prUncommitted', vars: {}, push: false });
    }
  }

  if (pr.state === 'merged') {
    return { mode: 'merged', buttonDisabled: true, showCheckbox: false, suggestAuto: false, showCaret: false, warnings: [], reasons: [], unstable: false };
  }
  if (pr.state === 'closed') {
    return { mode: 'closed', buttonDisabled: true, showCheckbox: false, suggestAuto: false, showCaret: false, warnings: [], reasons: [], unstable: false };
  }
  if (queued) {
    return { mode: 'queued', buttonDisabled: true, showCheckbox: false, suggestAuto: false, showCaret: false, warnings, reasons: [], unstable: false };
  }
  if (pr.autoMerge) {
    return { mode: 'autoOn', buttonDisabled: false, showCheckbox: false, suggestAuto: false, showCaret: false, warnings, reasons: [], unstable: false };
  }
  if (pr.draft) {
    return { mode: 'draft', buttonDisabled: true, showCheckbox: false, suggestAuto: false, showCaret: false, warnings, reasons: [], unstable: false };
  }
  if (pr.conflicts || pr.mergeState === 'dirty') {
    return { mode: 'conflicts', buttonDisabled: false, showCheckbox: false, suggestAuto: false, showCaret: false, warnings, reasons: [], unstable: false };
  }
  if (pr.mergeState === 'behind') {
    return { mode: 'behind', buttonDisabled: false, showCheckbox: false, suggestAuto: false, showCaret: false, warnings, reasons: [], unstable: false };
  }
  if (pr.mergeable === 'unknown' || pr.mergeState === 'unknown') {
    return { mode: 'unknown', buttonDisabled: true, showCheckbox: false, suggestAuto: false, showCaret: false, warnings, reasons: [], unstable: false };
  }

  const failing = pr.checks?.failing || 0;
  const pending = pr.checks?.pending || 0;
  const reasons = [];
  if (failing > 0) reasons.push({ key: failing === 1 ? 'git_prChecksFail1' : 'git_prChecksFail', vars: { n: failing } });
  if (pr.review === 'changes_requested') reasons.push({ key: 'git_prChangesRequested', vars: {} });
  else if (pr.review === 'review_required') reasons.push({ key: 'git_prReviewRequired', vars: {} });
  if (pending > 0 && pr.mergeState === 'blocked') reasons.push({ key: pending === 1 ? 'git_prChecksRun1' : 'git_prChecksRun', vars: { n: pending } });

  const clean = pr.mergeState === 'clean' || pr.mergeState === 'unstable' || pr.mergeState === 'has_hooks';
  if (clean && pending === 0) {
    return {
      mode: 'ready',
      buttonDisabled: false,
      showCheckbox: false,
      suggestAuto: false,
      showCaret: true,
      warnings,
      reasons: [],
      unstable: pr.mergeState === 'unstable',
    };
  }
  if (pending > 0 && pr.mergeState !== 'blocked') {
    return {
      mode: 'pending',
      buttonDisabled: !autoChecked,
      showCheckbox: true,
      suggestAuto: true,
      showCaret: true,
      warnings,
      reasons: [{ key: pending === 1 ? 'git_prNextWaitChecks1' : 'git_prNextWaitChecks', vars: { n: pending } }],
      unstable: false,
    };
  }
  return {
    mode: 'blocked',
    buttonDisabled: !autoChecked,
    showCheckbox: true,
    suggestAuto: pending > 0,
    showCaret: true,
    warnings,
    reasons,
    unstable: false,
  };
}

// Maps server error codes from POST /git/pr/merge into translated keys and dialog recovery actions.
export function mergeErrorInfo(err, { base = '', providerName = 'GitHub' } = {}) {
  const code = err?.code || err?.data?.code || '';
  switch (code) {
    case 'pr.headChanged': return { key: 'git_ePrHeadChanged', vars: {}, action: 'refresh' };
    case 'pr.conflicts': return { key: 'git_prConflictsLine', vars: { base }, action: 'conflicts' };
    case 'pr.blocked': return { key: 'git_ePrBlocked', vars: {}, action: 'auto' };
    case 'pr.draft': return { key: 'git_prDraftLine', vars: { provider: providerName }, action: 'refresh' };
    case 'pr.closed': return { key: 'git_prNextClosed', vars: {}, action: 'refresh' };
    case 'pr.methodNotAllowed': return { key: 'git_ePrMethod', vars: {}, action: 'method' };
    case 'pr.autoMergeUnavailable': return { key: 'git_ePrAutoOff', vars: {}, action: 'settings' };
    case 'forge.forbidden': return { key: 'git_eForbidden2', vars: {}, action: null };
    case 'forge.auth': return { key: 'git_prSignedOut', vars: {}, action: 'auth' };
    case 'forge.timeout':
    case 'forge.network': return { key: 'git_eForgeSilent', vars: { provider: providerName }, action: 'checkAgain' };
    case 'forge.rateLimited': return { key: 'git_eRateLimited', vars: { provider: providerName }, action: null };
    default: return { key: null, raw: err?.error || err?.message || String(err), vars: {}, action: null };
  }
}

// Search preset helpers: presets edit the visible search text so what is sent is always clear.
export function hasSearchPreset(query, token) {
  const parts = String(query || '').trim().split(/\s+/).filter(Boolean);
  return parts.includes(token);
}

export function toggleSearchPreset(query, token) {
  const parts = String(query || '').trim().split(/\s+/).filter(Boolean);
  const idx = parts.indexOf(token);
  if (idx >= 0) parts.splice(idx, 1);
  else parts.push(token);
  return parts.join(' ');
}

// Finds an existing ready/creating workspace in the project that belongs to an issue or PR.
export function findExistingWorkspace(item, kind, workspaces = [], projectId = null) {
  if (!item || !workspaces.length) return null;
  const list = workspaces.filter((w) => (!projectId || w.projectId === projectId) && w.status !== 'archived');
  if (kind === 'prs') {
    const head = item.head;
    const num = item.number;
    if (head && !item.crossRepository) {
      const exact = list.find((w) => w.branch === head);
      if (exact) return exact;
    }
    const forkPrefix = `pr-${num}-`;
    const byFork = list.find((w) => w.branch === `pr-${num}` || String(w.branch || '').startsWith(forkPrefix));
    if (byFork) return byFork;
    const keyPrefix = `#${num} `;
    return list.find((w) => String(w.name || '').startsWith(keyPrefix)) || null;
  }
  const id = String(item.id || item.number || '');
  const key = item.key || (id ? '#' + id : '');
  const branchPrefix = /^\d+$/.test(id) ? `issue-${id}-` : '';
  return list.find((w) =>
    (branchPrefix && (w.branch === `issue-${id}` || String(w.branch || '').startsWith(branchPrefix))) ||
    (key && (w.name === key || String(w.name || '').startsWith(key + ' ')))) || null;
}

// Decides what "Start workspace" does for a PR based on GET /git/pr/workspace.
export function prWorkspaceAction(seed, workspaces = [], projectId = null) {
  if (!seed) return null;
  const checkout = seed.checkout || {};
  const list = workspaces.filter((w) => (!projectId || w.projectId === projectId) && w.status !== 'archived');
  if (checkout.branchCheckedOut && checkout.head) {
    const existing = list.find((w) => w.branch === checkout.head);
    if (existing) return { kind: 'open', workspace: existing };
  }
  if (seed.blocked) {
    if (seed.blocked.code === 'pr.branchCheckedOut') {
      return { kind: 'blocked', code: seed.blocked.code, key: 'fg_prBranchCheckedOut', vars: { head: checkout.head || seed.blocked.params?.branch || '' } };
    }
    if (seed.blocked.code === 'pr.noRemote') {
      return { kind: 'blocked', code: seed.blocked.code, key: 'fg_prNoRemote', vars: {} };
    }
    return { kind: 'blocked', code: seed.blocked.code || 'blocked', key: null, raw: seed.blocked.message || '', vars: {} };
  }
  const reuseNote = checkout.branchExists && !checkout.branchAtHead ? 'fg_prReuseNote' : null;
  return { kind: 'start', create: seed.create, noteKey: reuseNote, checkout };
}

// Normalizes the provider's repository URL for "Open on {provider}" in the issue browser.
export function repoListUrl(items = [], kind = 'issues') {
  for (const item of items) {
    const url = safeWebUrl(item?.url);
    if (!url) continue;
    const m = /^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/(?:issues|pull)\/\d+/i.exec(url);
    if (m) return `${m[1]}/${kind === 'prs' ? 'pulls' : 'issues'}`;
  }
  return null;
}
