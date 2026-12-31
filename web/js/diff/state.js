// What the main button of the commit area does in each repository state. Pure; unit-tested.

export function summarize(status) {
  const out = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  for (const file of status?.files || []) {
    if (file.conflicted) out.conflicted += 1;
    else if (file.untracked) out.untracked += 1;
    else {
      if (file.staged) out.staged += 1;
      if (file.unstaged) out.unstaged += 1;
    }
  }
  return out;
}

// A branch is published when its upstream carries the same name; a branch created from
// origin/main that tracks it still has to be published under its own name.
export function isPublished(status) {
  const up = status?.upstream;
  if (!up || !status.branch) return false;
  return up === status.branch || up.endsWith('/' + status.branch);
}

export function primaryAction(status, { amend = false } = {}) {
  if (!status) return { id: 'none' };
  const n = summarize(status);
  const operation = status.operation || null;
  if (n.conflicted) return { id: 'conflicts' };
  // A rebase is finished with "Continue", not with a commit of our own.
  if (operation === 'rebase') return { id: 'operation' };
  if (operation) return { id: 'commit', merge: operation === 'merge', count: n.staged };
  if (amend) return { id: 'amend', count: n.staged };
  if (n.staged) return { id: 'commit', count: n.staged };
  if (n.unstaged + n.untracked) return { id: 'stage-commit', count: n.unstaged + n.untracked };
  if (!status.branch) return { id: 'clean' };
  if (Array.isArray(status.remotes) && !status.remotes.length) return { id: 'clean', noRemote: true };
  if (!isPublished(status)) {
    // Commits only on the tracked branch (say origin/main) can still be pulled.
    return status.upstream && status.behind && !status.ahead ? { id: 'pull', count: status.behind } : { id: 'publish' };
  }
  if (status.ahead && status.behind) return { id: 'sync', ahead: status.ahead, behind: status.behind };
  if (status.ahead) return { id: 'push', count: status.ahead };
  if (status.behind) return { id: 'pull', count: status.behind };
  return { id: 'clean' };
}

export const isCommit = (action) => action.id === 'commit' || action.id === 'stage-commit' || action.id === 'amend';

export const SUBJECT_GUIDE = 72;

export function joinMessage(subject, body) {
  const head = subject.trim();
  const rest = body.replace(/\s+$/, '');
  return rest ? head + '\n\n' + rest : head;
}

export function splitCommitMessage(message) {
  const text = String(message || '').replace(/\r\n?/g, '\n').trim();
  const newline = text.indexOf('\n');
  if (newline < 0) return { subject: text, body: '' };
  return { subject: text.slice(0, newline).trim(), body: text.slice(newline + 1).replace(/^\n+/, '') };
}
