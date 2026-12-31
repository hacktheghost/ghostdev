'use strict';
// The GitHub provider: pull requests, checks, review threads, merge and issues through `gh`.
// Everything gh prints is normalised here; nothing GitHub specific leaves this file but `raw`
// identifiers (URLs, node ids). See index.js for the provider contract.
const { run, which } = require('../run');
const { tidy, firstError } = require('../repo');

const READ_MS = 20 * 1000;
const LOG_MS = 30 * 1000;
const MERGE_MS = 60 * 1000;
const SESSION_MS = 10 * 1000;
const JSON_BYTES = 8 << 20;
const LOG_BYTES = 8 << 20;

const MAX_CHECKS = 200;
const MAX_REVIEWS = 30;
const MAX_THREADS = 100;
const MAX_THREAD_COMMENTS = 20;
const MAX_ISSUE_COMMENTS = 30;
const TEXT_CHARS = 8000; // one review, review comment or issue comment
const BODY_CHARS = 64 * 1024; // the description of an issue or pull request
const LOG_LINES = 80;
const LOG_CHARS = 6000;

const PR_FIELDS = ['number', 'title', 'state', 'isDraft', 'url', 'author', 'headRefName', 'headRefOid', 'baseRefName',
  'isCrossRepository', 'headRepositoryOwner', 'mergeable', 'mergeStateStatus', 'reviewDecision', 'autoMergeRequest', 'updatedAt'];
const PR_DETAIL = [...PR_FIELDS, 'body', 'statusCheckRollup', 'latestReviews'].join(',');
const PR_LIST = ['number', 'title', 'state', 'isDraft', 'url', 'author', 'headRefName', 'baseRefName', 'isCrossRepository',
  'reviewDecision', 'updatedAt'].join(',');
const ISSUE_LIST = 'number,title,state,stateReason,url,author,labels,assignees,updatedAt';
const ISSUE_DETAIL = `${ISSUE_LIST},body,createdAt,comments`;

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){` +
  `pullRequest(number:$number){reviewThreads(first:${MAX_THREADS}){totalCount nodes{id isResolved isOutdated path line ` +
  `originalLine startLine diffSide comments(first:${MAX_THREAD_COMMENTS}){totalCount nodes{author{login} body url createdAt}}}}}}}`;

const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const WAITING = new Set(['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED']);
const MERGE_FLAGS = { merge: '--merge', squash: '--squash', rebase: '--rebase' };

// ---- hosts and remotes -----------------------------------------------------------------------

const hostsOf = (env) => ['github.com', 'ssh.github.com', env.GH_HOST].filter(Boolean).map((h) => h.toLowerCase());
const remoteHost = (url) => {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[/:]/i.exec(url);
  return match ? match[1].toLowerCase() : null;
};
// "owner/name" of a remote URL, in lower case.
const remoteSlug = (url) => {
  const match = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
};

function matches(repo, remotes) {
  const hosts = hostsOf(repo.env);
  return remotes.some((r) => r.urls.some((url) => hosts.includes(remoteHost(url))));
}

// The API host gh talks to for this repository.
function hostOf(repo, remotes) {
  const hosts = hostsOf(repo.env);
  for (const remote of remotes) {
    for (const url of remote.urls) {
      const host = remoteHost(url);
      if (hosts.includes(host)) return host === 'ssh.github.com' ? 'github.com' : host;
    }
  }
  return 'github.com';
}

// The local remote that points at a repository of the forge, or null.
function remoteOf(remotes, target) {
  const slug = `${target.owner}/${target.name}`.toLowerCase();
  const hit = remotes.find((r) => r.urls.some((url) => remoteSlug(url) === slug));
  return hit ? hit.name : null;
}

// { host, owner, name } from the URL of a pull request or an issue.
function repoOfUrl(url) {
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/(?:pull|issues)\/\d+/.exec(String(url || ''));
  if (!match || !/^[\w.-]+(:\d+)?$/.test(match[1]) || !/^[\w.-]+$/.test(match[2]) || !/^[\w.-]+$/.test(match[3])) return null;
  return { host: match[1], owner: match[2], name: match[3] };
}

// ---- running gh ------------------------------------------------------------------------------

const cliPath = (repo) => which('gh', repo.env);

function gh(repo, args, options) {
  const bin = cliPath(repo);
  if (!bin) throw repo.fail(503, 'the GitHub CLI (gh) is not installed', { code: 'forge.cliMissing', params: { cli: 'gh' } });
  return run(bin, args, { cwd: repo.root, env: repo.env, timeout: READ_MS, maxBytes: JSON_BYTES, ...options });
}

const RE_AUTH = /gh auth login|not logged in|authentication (?:failed|required)|HTTP 401|Bad credentials|GH_TOKEN|token (?:is )?(?:invalid|expired)/i;
const RE_RATE = /rate limit|abuse detection|HTTP 429/i;
const RE_NETWORK = /error connecting to|dial tcp|no such host|Could not resolve host|connection (?:refused|reset|timed out)|i\/o timeout|TLS handshake|network is unreachable|context deadline exceeded/i;
const RE_MISSING = /Could not resolve to an? |HTTP 404|not found/i;
const RE_FORBIDDEN = /HTTP 403|Resource not accessible|SAML|does not have the correct permissions|must have (?:push|write|admin) access|permission to/i;
const RE_NO_REPO = /none of the git remotes|not a git repository|no git remotes found/i;

// The HttpError for a gh run that failed. `missing` names what a 404 is about.
function failure(repo, result, what, missing) {
  if (result.timedOut) return repo.fail(504, `${what} timed out`, { code: 'forge.timeout', params: {} });
  if (result.truncated) return repo.fail(502, `${what} produced too much output`, { code: 'forge.tooLarge', params: {} });
  const output = tidy(result.output);
  if (RE_AUTH.test(output)) {
    return repo.fail(401, 'gh is not signed in: run "gh auth login" in a terminal', { auth: true, code: 'forge.auth', params: { cli: 'gh' }, output });
  }
  if (RE_RATE.test(output)) return repo.fail(429, 'GitHub is rate limiting requests: try again in a minute', { code: 'forge.rateLimited', params: {}, output });
  if (RE_NETWORK.test(output)) return repo.fail(502, `cannot reach GitHub: ${firstError(output)}`, { network: true, code: 'forge.network', params: {}, output });
  if (RE_NO_REPO.test(output)) return repo.fail(409, 'gh does not see a GitHub repository here', { code: 'forge.none', params: {}, output });
  if (/disabled issues/i.test(output)) return repo.fail(409, 'issues are disabled for this repository', { code: 'issues.disabled', params: {} });
  if (missing && RE_MISSING.test(output)) return repo.fail(404, `no such ${missing.what}`, { code: missing.code, params: missing.params || {} });
  if (RE_FORBIDDEN.test(output)) return repo.fail(403, `GitHub refused: ${firstError(output)}`, { code: 'forge.forbidden', params: {}, output });
  return repo.fail(502, `${what} failed: ${firstError(output)}`, { code: 'forge.failed', params: {}, output });
}

function parse(repo, result, what) {
  try { return JSON.parse(result.stdout.toString('utf8')); }
  catch (e) { throw repo.fail(502, `${what} did not answer with JSON`, { code: 'forge.badOutput', params: {} }); }
}

async function json(repo, args, what, missing) {
  const result = await gh(repo, args);
  if (result.code !== 0 || result.truncated) throw failure(repo, result, what, missing);
  return parse(repo, result, what);
}

// ---- normalising -----------------------------------------------------------------------------

const lower = (value) => (typeof value === 'string' && value ? value.toLowerCase() : null);
const login = (user) => (user && typeof user.login === 'string' ? user.login : null);
function clip(text, max) {
  const value = typeof text === 'string' ? text.replace(/\r\n?/g, '\n') : '';
  return value.length > max ? { text: value.slice(0, max), truncated: true } : { text: value, truncated: false };
}

// Check runs carry status and conclusion, commit statuses only a state.
function normaliseCheck(raw) {
  const run_ = raw.__typename !== 'StatusContext';
  const status = run_ ? raw.status || null : null;
  const conclusion = (run_ ? raw.conclusion : raw.state) || null;
  const result = status && status !== 'COMPLETED' ? status : conclusion;
  const state = PASSED.has(result) ? 'passing' : !result || WAITING.has(result) ? 'pending' : 'failing';
  const url = (run_ ? raw.detailsUrl : raw.targetUrl) || null;
  const job = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(url || '');
  return {
    name: String((run_ ? raw.name : raw.context) || '').slice(0, 200), workflow: run_ && raw.workflowName ? String(raw.workflowName).slice(0, 200) : null,
    kind: run_ ? 'run' : 'status', state, status: lower(status), conclusion: lower(conclusion), url,
    startedAt: raw.startedAt || null, completedAt: (run_ && raw.completedAt) || null,
    job: job ? { run: job[1], id: job[2] } : null
  };
}

// A rerun adds a second entry with the same name: the newest one counts.
function normaliseChecks(rollup) {
  const latest = new Map();
  for (const raw of Array.isArray(rollup) ? rollup : []) {
    const check = normaliseCheck(raw);
    const key = `${check.kind}\0${check.workflow || ''}\0${check.name}`;
    const seen = latest.get(key);
    if (!seen || String(check.startedAt || '') >= String(seen.startedAt || '')) latest.set(key, check);
  }
  const all = [...latest.values()];
  const count = (state) => all.filter((c) => c.state === state).length;
  // Failing first: they are what the reader came for, and what survives the cap.
  const order = { failing: 0, pending: 1, passing: 2 };
  all.sort((a, b) => order[a.state] - order[b.state]);
  return { passing: count('passing'), failing: count('failing'), pending: count('pending'), total: all.length,
    truncated: all.length > MAX_CHECKS, items: all.slice(0, MAX_CHECKS) };
}

function normalisePr(raw, detail) {
  const repoRef = repoOfUrl(raw.url);
  const merge = raw.autoMergeRequest;
  const pr = {
    number: raw.number, title: String(raw.title || ''), state: lower(raw.state), draft: raw.isDraft === true, url: raw.url || null,
    author: login(raw.author), head: raw.headRefName || null, headSha: raw.headRefOid || null, base: raw.baseRefName || null,
    crossRepository: raw.isCrossRepository === true, headOwner: login(raw.headRepositoryOwner),
    mergeable: lower(raw.mergeable) || 'unknown', mergeState: lower(raw.mergeStateStatus) || 'unknown',
    conflicts: raw.mergeable === 'CONFLICTING', review: lower(raw.reviewDecision),
    autoMerge: merge ? { method: lower(merge.mergeMethod), by: login(merge.enabledBy), at: merge.enabledAt || null } : null,
    updatedAt: raw.updatedAt || null, repo: repoRef
  };
  if (!detail) return pr;
  const body = clip(raw.body, BODY_CHARS);
  pr.body = body.text;
  pr.bodyTruncated = body.truncated;
  pr.checks = normaliseChecks(raw.statusCheckRollup);
  pr.reviews = (Array.isArray(raw.latestReviews) ? raw.latestReviews : []).slice(0, MAX_REVIEWS).map((review) => {
    const text = clip(review.body, TEXT_CHARS);
    return { author: login(review.author), state: lower(review.state), body: text.text, truncated: text.truncated, at: review.submittedAt || null };
  });
  return pr;
}

function normaliseThread(raw) {
  const comments = (raw.comments && raw.comments.nodes) || [];
  const first = comments[0] || {};
  return {
    id: raw.id, path: raw.path || null, line: raw.line || raw.originalLine || null, startLine: raw.startLine || null,
    side: lower(raw.diffSide), resolved: raw.isResolved === true, outdated: raw.isOutdated === true, url: first.url || null,
    truncated: ((raw.comments && raw.comments.totalCount) || 0) > comments.length,
    comments: comments.map((comment) => {
      const text = clip(comment.body, TEXT_CHARS);
      return { author: login(comment.author), body: text.text, truncated: text.truncated, url: comment.url || null, at: comment.createdAt || null };
    })
  };
}

function normaliseIssue(raw, detail) {
  const issue = {
    id: String(raw.number), number: raw.number, key: `#${raw.number}`, title: String(raw.title || ''), state: lower(raw.state),
    stateReason: lower(raw.stateReason), url: raw.url || null, author: login(raw.author),
    labels: (raw.labels || []).slice(0, 50).map((label) => ({ name: String(label.name || ''), color: label.color || null })),
    assignees: (raw.assignees || []).slice(0, 50).map(login).filter(Boolean), updatedAt: raw.updatedAt || null
  };
  if (!detail) return issue;
  const body = clip(raw.body, BODY_CHARS);
  const comments = Array.isArray(raw.comments) ? raw.comments : [];
  return Object.assign(issue, {
    body: body.text, bodyTruncated: body.truncated, createdAt: raw.createdAt || null, commentsTotal: comments.length,
    // The newest comments say where the discussion stands.
    comments: comments.slice(-MAX_ISSUE_COMMENTS).map((comment) => {
      const text = clip(comment.body, TEXT_CHARS);
      return { author: login(comment.author), body: text.text, truncated: text.truncated, url: comment.url || null, at: comment.createdAt || null };
    })
  });
}

// ---- pull requests ---------------------------------------------------------------------------

const noSuchPr = (number) => ({ what: 'pull request', code: 'pr.notFound', params: { number } });

// The pull request `number`, or the one of the checked out branch (null when it has none).
async function pullRequest(repo, number) {
  const args = ['pr', 'view', ...(number ? [String(number)] : []), '--json', PR_DETAIL];
  const result = await gh(repo, args);
  if (result.code !== 0 && !number && /no pull requests found|no open pull requests|could not determine current branch|not on any branch/i.test(String(result.output))) return null;
  if (result.code !== 0 || result.truncated) throw failure(repo, result, 'gh pr view', number ? noSuchPr(number) : null);
  return normalisePr(parse(repo, result, 'gh pr view'), true);
}

async function reviewThreads(repo, pr) {
  if (!pr.repo) throw repo.fail(502, 'gh did not report the repository of the pull request', { code: 'forge.badOutput', params: {} });
  const args = ['api', 'graphql', ...(pr.repo.host === 'github.com' ? [] : [`--hostname=${pr.repo.host}`]),
    '-f', `owner=${pr.repo.owner}`, '-f', `name=${pr.repo.name}`, '-F', `number=${pr.number}`, '-f', `query=${THREADS_QUERY}`];
  const data = await json(repo, args, 'gh api graphql', noSuchPr(pr.number));
  const found = data && data.data && data.data.repository && data.data.repository.pullRequest;
  if (!found || !found.reviewThreads) throw repo.fail(502, 'gh api graphql did not return the review threads', { code: 'forge.badOutput', params: {} });
  const items = (found.reviewThreads.nodes || []).filter(Boolean).map(normaliseThread);
  const total = found.reviewThreads.totalCount || items.length;
  return { items, total, unresolved: items.filter((t) => !t.resolved).length, truncated: total > items.length };
}

const STATES = ['open', 'closed', 'merged', 'all'];
const listArgs = (kind, fields, { state, search, limit }) => [kind, 'list', '--json', fields, `--state=${state}`, `--limit=${limit + 1}`,
  ...(search ? [`--search=${search}`] : [])];

async function pullRequests(repo, options) {
  const rows = await json(repo, listArgs('pr', PR_LIST, options), 'gh pr list');
  const items = (Array.isArray(rows) ? rows : []).map((row) => normalisePr(row, false));
  return { items: items.slice(0, options.limit), more: items.length > options.limit };
}

// The end of what a failed job printed: up to its last error, without the clean-up steps after it.
function logTail(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
    // "job<TAB>step<TAB>2026-01-01T00:00:00.0000000Z message"
    .map((line) => line.replace(/^[^\t\n]*\t[^\t\n]*\t/, '').replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ''))
    .map((line) => line.replace(/(?:\x1b|\^\[)\[[0-9;?]*[A-Za-z]/g, '').replace(/[\0-\x08\x0b-\x1f\x7f]/g, '')); // gh prints ESC as ^[
  let end = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes('##[error]')) { end = i + 1; break; }
  }
  const kept = lines.slice(Math.max(0, end - LOG_LINES), end).filter((line) => !/^##\[(?:end)?group\]/.test(line) || line.length > 12)
    .map((line) => line.replace(/^##\[error\]/, 'error: ').replace(/^##\[(?:end)?group\]/, '').slice(0, 400));
  let tail = kept.join('\n').trim();
  if (tail.length > LOG_CHARS) tail = tail.slice(-LOG_CHARS).replace(/^[^\n]*\n/, '');
  return tail;
}

// The end of the log of a failed GitHub Actions job; null for checks gh cannot read a log of.
async function checkLog(repo, pr, check) {
  if (!check.job || !pr.repo) return null;
  const args = ['run', 'view', check.job.run, `--job=${check.job.id}`, '--log-failed', `--repo=${pr.repo.host}/${pr.repo.owner}/${pr.repo.name}`];
  const result = await gh(repo, args, { timeout: LOG_MS, maxBytes: LOG_BYTES });
  // A log cut at the size limit has lost its end, which is the part that matters.
  if (result.code !== 0 && !result.truncated) return null;
  if (result.truncated || result.timedOut) return null;
  const text = logTail(result.stdout.toString('utf8'));
  return text ? { text } : null;
}

const RE_ALREADY_MERGED = /already merged/i;

function mergeFailure(repo, result, pr) {
  const output = tidy(result.output);
  const params = { number: pr.number };
  const refuse = (code, message, extra) => repo.fail(409, message, Object.assign({ code, params, output }, extra));
  if (result.timedOut || result.truncated || RE_AUTH.test(output)) return failure(repo, result, 'gh pr merge');
  if (/cannot be cleanly created|merge conflict|conflicts? (?:must|need to) be resolved/i.test(output)) {
    return refuse('pr.conflicts', 'the pull request has conflicts with its base branch', { conflicts: true });
  }
  if (/Head branch was modified|head (?:sha|commit|ref) (?:did not|didn't|does not) match|expected head/i.test(output)) {
    return refuse('pr.headChanged', 'the pull request has new commits: look at them, then merge again');
  }
  if (/(?:merge commits|squash merges|rebase merges|merge method)[^\n]*not (?:allowed|permitted|enabled)|not allowed on this repository/i.test(output)) {
    return refuse('pr.methodNotAllowed', 'this repository does not allow that merge method');
  }
  if (/still a draft|is in draft|draft pull request/i.test(output)) return refuse('pr.draft', 'the pull request is a draft: mark it as ready first');
  if (/auto[- ]?merge is not (?:allowed|enabled)|auto[- ]?merge[^\n]*not (?:allowed|enabled|supported)|Protected branch rules not configured/i.test(output)) {
    return refuse('pr.autoMergeUnavailable', 'auto-merge is not available for this pull request: the repository must allow it and the base branch needs required checks or reviews');
  }
  if (/in (?:clean|unstable|has_hooks) status/i.test(output)) {
    return refuse('pr.autoMergeNotNeeded', 'the pull request can be merged now: merge it without auto-merge');
  }
  if (/closed/i.test(output) && /pull request/i.test(output)) return refuse('pr.closed', 'the pull request is closed');
  if (/base branch policy prohibits|is not mergeable|required status check|approving review|review is required|changes (?:were )?requested|protected branch|merge queue/i.test(output)) {
    return refuse('pr.blocked', 'the pull request cannot be merged yet: required checks or reviews are missing', { blocked: true });
  }
  return failure(repo, result, 'gh pr merge', noSuchPr(pr.number));
}

// Merges `pr` (as returned by pullRequest) at the commit it was read at. With `auto` GitHub
// merges once the requirements are met. --repo keeps gh away from the local checkout.
async function merge(repo, pr, { method, auto }) {
  if (!pr.repo) throw repo.fail(502, 'gh did not report the repository of the pull request', { code: 'forge.badOutput', params: {} });
  const args = ['pr', 'merge', String(pr.number), `--repo=${pr.repo.host}/${pr.repo.owner}/${pr.repo.name}`, MERGE_FLAGS[method],
    ...(auto ? ['--auto'] : []), ...(pr.headSha ? [`--match-head-commit=${pr.headSha}`] : [])];
  const result = await gh(repo, args, { timeout: MERGE_MS });
  const output = tidy(result.output);
  // A retry of a merge that went through must not look like a failure.
  if (result.code !== 0 && !RE_ALREADY_MERGED.test(output)) throw mergeFailure(repo, result, pr);
  return { queued: /merge queue/i.test(output), output };
}

async function disableAutoMerge(repo, pr) {
  if (!pr.repo) throw repo.fail(502, 'gh did not report the repository of the pull request', { code: 'forge.badOutput', params: {} });
  const args = ['pr', 'merge', String(pr.number), `--repo=${pr.repo.host}/${pr.repo.owner}/${pr.repo.name}`, '--disable-auto'];
  const result = await gh(repo, args, { timeout: MERGE_MS });
  if (result.code !== 0) throw mergeFailure(repo, result, pr);
  return { output: tidy(result.output) };
}

// Where the forge keeps the head of a pull request, forks included.
const pullRequestRef = (pr) => `refs/pull/${pr.number}/head`;

// ---- issues ----------------------------------------------------------------------------------

// "42" or "#42" -> "42"; null when it is not an issue of this provider.
function issueId(value) {
  const match = /^#?([1-9]\d{0,9})$/.exec(String(value === undefined || value === null ? '' : value).trim());
  return match ? match[1] : null;
}

async function issues(repo, options) {
  const rows = await json(repo, listArgs('issue', ISSUE_LIST, options), 'gh issue list');
  const items = (Array.isArray(rows) ? rows : []).map((row) => normaliseIssue(row, false));
  return { items: items.slice(0, options.limit), more: items.length > options.limit };
}

async function issue(repo, id) {
  const raw = await json(repo, ['issue', 'view', id, '--json', ISSUE_DETAIL], 'gh issue view',
    { what: 'issue', code: 'issue.notFound', params: { id } });
  return normaliseIssue(raw, true);
}

// ---- session ---------------------------------------------------------------------------------

// Whether gh has a working login for the host: true, false, or null when it could not be told.
async function signedIn(repo, remotes) {
  const result = await gh(repo, ['auth', 'status', `--hostname=${hostOf(repo, remotes)}`], { timeout: SESSION_MS, maxBytes: 64 * 1024 });
  if (result.timedOut || result.truncated) return null;
  if (result.code === 0) return true;
  return RE_NETWORK.test(String(result.output)) ? null : false;
}

module.exports = {
  id: 'github', name: 'GitHub', cli: 'gh',
  capabilities: ['pullRequests', 'checks', 'checkLogs', 'reviewThreads', 'merge', 'autoMerge', 'issues', 'issueSearch'],
  mergeMethods: Object.keys(MERGE_FLAGS), issueStates: ['open', 'closed', 'all'], pullRequestStates: STATES,
  matches, cliPath, hostOf, remoteOf, signedIn,
  pullRequest, reviewThreads, pullRequests, checkLog, merge, disableAutoMerge, pullRequestRef,
  issueId, issues, issue,
  // For tests.
  logTail, normaliseChecks
};
