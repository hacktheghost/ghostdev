// The flags of a failed API call turned into a message the user can act on, and the ids of the
// next steps that make sense for it. Pure.

const field = (e, key) => e?.[key] ?? e?.data?.[key];

const FLAGS = ['notGit', 'insideRepo', 'gitDir', 'missing', 'creating', 'noRemote', 'noUpstream', 'detached', 'diverged', 'conflicts',
  'operation', 'dirty', 'stale', 'locked', 'nothingStaged', 'empty', 'checkedOutAt', 'auth', 'identity',
  'signing', 'network', 'noBase'];

export function readFailure(action, e) {
  const hook = field(e, 'hookOutput') || '';
  const flags = {};
  for (const name of FLAGS) {
    const value = field(e, name);
    if (value) flags[name] = value;
  }
  return {
    action,
    status: e?.status || 0,
    raw: String(e?.error || e?.message || e),
    output: hook || field(e, 'output') || '',
    hook: !!hook,
    url: field(e, 'url') || '',
    files: field(e, 'files') || [],
    flags,
  };
}

const say = (key, actions = [], vars = {}) => ({ key, actions, vars });

/** Which of the three ways of not being a repository the server reported. */
export const notRepoKey = (flags) => (flags.insideRepo ? 'git_notRepoInside' : flags.gitDir ? 'git_notRepoGitDir' : 'git_notRepo');

// `key` is null when the server's own wording is the best there is.
export function explainFailure(f) {
  const { flags, status, action, raw } = f;
  if (flags.notGit) return say(notRepoKey(flags), ['retry'], { repository: flags.insideRepo || '' });
  if (flags.missing) return say('git_eMissing', ['retry']);
  if (flags.creating) return say('git_creating', ['retry']);
  if (f.hook) return say('git_eHook', action === 'commit' ? ['noVerify'] : []);
  if (flags.identity) return say('git_eIdentity', ['copyIdentity', 'terminal']);
  if (flags.signing) return say('git_eSigning', ['terminal']);
  if (flags.auth) {
    return action === 'pr' ? say('git_eGhAuth', ['copyGhAuth', 'terminal']) : say('git_eAuth', ['copyRemote', 'terminal']);
  }
  if (flags.network) return say('git_eNetwork', ['retry']);
  if (status === 504) return say('git_eTimeout', ['retry']);
  if (flags.conflicts) {
    const n = f.files.length;
    if (!n || !flags.operation) return say('git_eConflictsFirst', ['showConflicts']);
    return say(n === 1 ? 'git_eConflicts1' : 'git_eConflicts', ['showConflicts'], { n });
  }
  if (flags.diverged) return say('git_eDiverged', ['pullRebase', 'pullMerge']);
  if (flags.noUpstream) return say('git_eNoUpstream', ['publish']);
  if (flags.noRemote) return say('git_eNoRemote', ['copyAddRemote']);
  if (flags.detached) return say('git_eDetached', ['terminal']);
  if (flags.dirty) return say('git_eDirty', ['showChanges']);
  if (flags.stale) return say('git_eStale');
  if (flags.locked) return say('git_eLocked', ['retry']);
  if (flags.nothingStaged) return say('git_eNothingStaged');
  if (flags.empty) return say('git_eEmpty', ['abort']);
  if (flags.operation) return say('git_eOperation', [], { operation: flags.operation });
  if (flags.checkedOutAt) return say('git_eCheckedOut', [], { path: flags.checkedOutAt });
  if (flags.noBase) return say('git_noBase');
  if (action === 'pr' && f.url) return say('git_ePrExists');
  if (status === 413) return say('git_eTooLarge');
  if (status === 403 && /outside|\.git/.test(raw)) return say('git_eForbidden');
  if (status === 404) return say('git_eNotFound', ['retry']);
  if (status === 422 && /rejected/.test(raw)) return say('git_eRejected');
  if (status === 503) {
    if (/git is not installed/.test(raw)) return say('git_eGitMissing');
    if (/GitHub CLI/.test(raw)) return say('git_eGhMissing');
    if (action === 'generate') return say(/not installed/.test(raw) ? 'git_eAiMissing' : 'git_eAiFailed');
  }
  // No status at all: the request never got an answer.
  if (!status) return say('git_eUnreachable', ['retry']);
  return say(null);
}

// Commands offered for copying; they are typed by the user, so nothing is run for them.
export function commandFor(id, action) {
  if (id === 'copyIdentity') return 'git config --global user.name "Your Name"\ngit config --global user.email "you@example.com"';
  if (id === 'copyAddRemote') return 'git remote add origin <url>';
  if (id === 'copyGhAuth') return 'gh auth login';
  if (id === 'copyRemote') return 'git ' + (['push', 'pull', 'fetch'].includes(action) ? action : 'fetch');
  return '';
}

export const ACTION_LABELS = {
  retry: 'git_retry',
  noVerify: 'git_skipHooks',
  publish: 'git_publish',
  pullRebase: 'git_pullRebase',
  pullMerge: 'git_pullMerge',
  abort: 'git_abort',
  showChanges: 'git_aShowChanges',
  showConflicts: 'git_aShowConflicts',
  terminal: 'git_aTerminal',
  copyIdentity: 'git_aCopyCommands',
  copyAddRemote: 'git_aCopyCommand',
  copyGhAuth: 'git_aCopyCommand',
  copyRemote: 'git_aCopyCommand',
};

// The translated message, or the server's when there is nothing better.
export function failureText(f, t) {
  const { key, vars } = explainFailure(f);
  if (!key) return f.raw;
  return t(key).replace(/\{(\w+)\}/g, (m, name) => (name in vars ? vars[name] : m));
}
