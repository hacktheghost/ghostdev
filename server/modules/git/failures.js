'use strict';
// Turns a failed git command into an HttpError that says what to do about it.
const { readStatus, detectOperation } = require('./status');
const { tidy, firstError } = require('./repo');

const RE_IDENTITY = /(?:Author|Committer) identity unknown|Please tell me who you are|unable to auto-detect email address|empty ident name/;
const RE_SIGNING = /gpg failed to sign|failed to sign the data|signing failed|No secret key|incorrect passphrase|error: Load key/i;
const RE_DIRTY = /would be overwritten|commit your changes or stash|Please commit or stash|You have unstaged changes|contains uncommitted changes/i;
const RE_AUTH = /Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission denied \(|Host key verification failed|Invalid username or (?:password|token)|returned error: 40[13]|Support for password authentication was removed|Repository not found/i;
const RE_NETWORK = /Could not resolve host|Connection (?:refused|timed out|closed|reset)|Operation timed out|Network is unreachable|No route to host|unable to access|Could not read from remote repository/i;

// For commands that make commits or move HEAD. `hooks` names the ones the command runs.
async function commandFailure(repo, result, what, hooks = []) {
  if (result.timedOut || result.truncated) return repo.failure(result, what);
  const output = tidy(result.output);
  const files = (await readStatus(repo)).entries.filter((e) => e.kind === 'unmerged').map((e) => e.path);
  if (files.length) {
    const operation = await detectOperation(repo.gitDir);
    const message = operation ? `${what} stopped on conflicts: resolve them, then continue or abort`
      : `${what} failed: resolve the conflicted files first`;
    return repo.fail(409, message, { conflicts: true, operation, files, output });
  }
  if (RE_IDENTITY.test(output)) {
    return repo.fail(422, 'git does not know who you are. In a terminal run: git config --global user.name "Your Name" && ' +
      'git config --global user.email "you@example.com"', { identity: true, output });
  }
  if (RE_SIGNING.test(output)) {
    return repo.fail(422, 'commit signing failed: the key or its agent is not available to ghostdev. Sign once from a ' +
      'terminal to unlock it, or set commit.gpgsign to false', { signing: true, output });
  }
  if (RE_DIRTY.test(output)) return repo.fail(409, 'commit or discard your local changes first', { dirty: true, output });
  if (/empty commit message/.test(output)) return repo.fail(400, 'the commit message is empty');
  if (/nothing to commit|nothing added to commit|no changes added to commit/.test(output)) {
    return repo.fail(409, 'there is nothing to commit', { nothingStaged: true });
  }
  if (!/index\.lock/.test(output) && await repo.hasHook(hooks)) {
    return repo.fail(422, `${what} failed: a git hook rejected it`, { hookOutput: output });
  }
  return repo.failure(result, what);
}

// The causes shared by push, pull and fetch; null when it was something else.
function networkFailure(repo, result, what) {
  const text = String(result.output);
  if (result.timedOut) return repo.fail(504, `git ${what} timed out after ${Math.round(repo.networkTimeout / 1000)} s`);
  if (RE_AUTH.test(text)) {
    return repo.fail(401, `the remote refused to authenticate. Run "git ${what}" once in a terminal of this workspace ` +
      'and sign in, then try again', { auth: true, output: tidy(text) });
  }
  if (RE_NETWORK.test(text)) return repo.fail(502, `cannot reach the remote: ${firstError(text)}`, { network: true, output: tidy(text) });
  return null;
}

module.exports = { commandFailure, networkFailure };
