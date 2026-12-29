'use strict';
// GET /git/log, /git/commit and /git/branches.
const { parseLog, parseNameStatus, parseNumstat, LOG_FORMAT } = require('./parse');
const { nativePath } = require('../../lib/git');

const SHA_RE = /^[0-9a-f]{4,64}$/i;

function clampInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  return Number.isNaN(n) ? fallback : Math.min(Math.max(n, min), max);
}

async function log(repo, query) {
  const limit = clampInt(query.get('limit'), 50, 1, 500);
  const skip = clampInt(query.get('skip'), 0, 0, 1e7);
  const all = query.get('all') === '1';
  const head = await repo.head();
  if (!head && !all) return [];
  // Stashes, notes and checkpoint snapshots (refs/ghostdev) are not part of the history graph.
  const range = all ? ['--exclude=refs/stash', '--exclude=refs/notes/*', '--exclude=refs/ghostdev/*', '--all'] : [];
  return parseLog(await repo.text(['log', '--date-order', '-z', '--decorate=short', `--format=${LOG_FORMAT}`,
    `--max-count=${limit}`, `--skip=${skip}`, ...range, ...(head ? ['HEAD'] : []), '--']));
}

// [first parent (or the empty tree), commit]: what a commit changed.
async function commitRange(repo, sha) {
  const commit = SHA_RE.test(sha || '') ? await repo.resolveCommit(sha) : null;
  if (!commit) throw repo.fail(404, 'no such commit');
  return [(await repo.resolveCommit(`${commit}^1`)) || (await repo.emptyTree()), commit];
}

async function commitDetail(repo, query) {
  const [parent, sha] = await commitRange(repo, query.get('sha'));
  const [entry, names, counts] = await Promise.all([
    repo.text(['log', '-1', '-z', '--decorate=short', `--format=${LOG_FORMAT}%x00%b`, sha, '--']),
    repo.text(['diff', '--name-status', '-z', '-M', parent, sha, '--']),
    repo.text(['diff', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', parent, sha, '--'])
  ]);
  const stats = parseNumstat(counts);
  const files = parseNameStatus(names).map((change) => Object.assign(
    { path: change.path, status: change.status },
    stats.get(change.path) || { insertions: 0, deletions: 0, binary: false },
    change.origPath && { origPath: change.origPath }));
  return Object.assign(parseLog(entry)[0], { body: entry.split('\0')[7].trim(), files });
}

async function branches(repo) {
  const format = '--format=%(refname)%00%(upstream:short)%00%(worktreepath)%00%(symref)';
  const out = await repo.text(['for-each-ref', '--sort=-committerdate', format, 'refs/heads', 'refs/remotes']);
  const local = [], remotes = [], upstreams = [], checkedOut = [];
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref, upstream, worktree, symref] = line.split('\0');
    if (symref) continue; // origin/HEAD is only an alias
    if (!ref.startsWith('refs/heads/')) { remotes.push(ref.slice('refs/remotes/'.length)); continue; }
    const name = ref.slice('refs/heads/'.length);
    local.push(name);
    if (upstream) upstreams.push([name, upstream]);
    // git prints the path with "/" on Windows too: compared and shown the way the system writes it.
    if (worktree && nativePath(worktree) !== repo.root) checkedOut.push([name, nativePath(worktree)]);
  }
  return {
    current: await repo.branch(), base: repo.ws.base || null, branches: local, remotes,
    upstreams: Object.fromEntries(upstreams), checkedOut: Object.fromEntries(checkedOut)
  };
}

module.exports = { log, commitDetail, commitRange, branches };
