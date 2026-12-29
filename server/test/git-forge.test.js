'use strict';
// Pull request status, prompts, merge and issues through a fake `gh`. Nothing reaches GitHub.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createSandbox, HttpError } = require('./helpers/git-harness');
const { PROVIDERS, openPath } = require('../modules/git/forge/index');
const github = require('../modules/git/forge/github');
const { checksPrompt, PROMPT_CHARS } = require('../modules/git/forge/prompts');

// Replies are rules, first match wins: every string of `when` must be an argument or the start
// of one; `after` holds only once a call matching it has been made since the rules were set.
const FAKE_GH = `
const fs = require('fs');
const args = process.argv.slice(2);
const has = (list, words) => words.every((w) => list.some((a) => a === w || a.startsWith(w)));
let earlier = [];
try { earlier = fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8').trim().split('\\n').map((l) => JSON.parse(l).args); } catch (e) {}
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args }) + '\\n');
const { from, rules } = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8'));
const reply = rules.find((r) => has(args, r.when) && (!r.after || earlier.slice(from).some((call) => has(call, r.after))))
  || { code: 1, stderr: 'no reply set for ' + args.join(' ') };
process.stdout.write(typeof reply.stdout === 'string' ? reply.stdout : JSON.stringify(reply.stdout === undefined ? '' : reply.stdout));
process.stderr.write(reply.stderr || '');
process.exit(reply.code || 0);
`;

const box = createSandbox();
const project = { id: 'p1', name: 'widgets', path: null, defaultBase: 'origin/main' };
const created = [];
let api, noGh;
test.before(async () => {
  fs.writeFileSync(P.join(box.bin, 'gh'), `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
  const projects = { get: (id) => (id === project.id && project.path ? project : null), list: () => [project] };
  // The core's part of creating a workspace: what it was asked is all these tests look at.
  const workspaces = {
    get: (id) => box.workspaces.get(id) || null, list: () => [...box.workspaces.values()], path: (id) => (box.workspaces.get(id) || {}).path,
    async create(request) {
      if (request.agent === 'nope') throw new HttpError(400, 'unknown agent', { code: 'agent.unknown', params: {} });
      created.push(request);
      return { id: `new${created.length}`, name: request.name, branch: request.branch, status: 'creating' };
    }
  };
  api = await box.boot({}, { projects, workspaces });
  // A PATH with git and nothing else.
  const tools = box.path('tools');
  fs.mkdirSync(tools);
  const git = process.env.PATH.split(P.delimiter).map((d) => P.join(d, 'git')).find((p) => fs.existsSync(p));
  fs.symlinkSync(git, P.join(tools, 'git'));
  noGh = await box.boot({ PATH: tools });
});
test.after(() => box.cleanup());

const calls = () => box.calls('FAKE_GH_LOG').map((c) => c.args);
const rules = (...list) => box.ghReplies({ from: calls().length, rules: list });
const callsOf = (...words) => calls().filter((args) => words.every((w) => args.some((a) => a === w || a.startsWith(w))));
// Runs `fn` and returns the gh calls it made.
async function during(fn) {
  const before = calls().length;
  const result = await fn();
  return { result, made: calls().slice(before) };
}

// A branch whose origin looks like GitHub but pushes to a local bare repository.
function githubRepo(name) {
  const dir = box.repo(name);
  const bare = box.remote(dir);
  box.git(dir, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  box.git(dir, 'remote', 'set-url', '--push', 'origin', bare);
  box.git(dir, 'checkout', '-q', '-b', 'topic');
  box.write(dir, 'topic', 't');
  box.commitAll(dir, 'topic work');
  return { dir, bare, ws: box.workspace(dir, { base: 'origin/main' }) };
}

const SHA = 'c888c790b470acd5b14043e30b093555316939cb';
const JOB = 'https://github.com/acme/widgets/actions/runs/900/job/901';
const run = (name, conclusion, extra = {}) => ({ __typename: 'CheckRun', name, workflowName: 'CI', status: 'COMPLETED', conclusion,
  detailsUrl: `https://github.com/acme/widgets/actions/runs/1/job/${name.length}`, startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z', ...extra });
const PR = {
  number: 12, title: 'Add the  topic', state: 'OPEN', isDraft: false, url: 'https://github.com/acme/widgets/pull/12',
  author: { login: 'ana' }, headRefName: 'topic', headRefOid: SHA, baseRefName: 'main', isCrossRepository: false,
  headRepositoryOwner: { login: 'acme' }, mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED',
  autoMergeRequest: null, updatedAt: '2026-01-02T00:00:00Z', body: 'What it does.',
  statusCheckRollup: [
    run('lint', 'SUCCESS'),
    run('unit', 'FAILURE', { startedAt: '2026-01-01T00:00:00Z' }),
    run('unit', 'SUCCESS', { startedAt: '2026-01-01T02:00:00Z' }), // the rerun counts
    run('build', 'FAILURE', { detailsUrl: JOB }),
    run('deploy', '', { status: 'IN_PROGRESS', completedAt: null }),
    { __typename: 'StatusContext', context: 'coverage', state: 'ERROR', targetUrl: 'https://ci.example/coverage', startedAt: '2026-01-01T00:00:00Z' }
  ],
  latestReviews: [
    { author: { login: 'bea' }, state: 'CHANGES_REQUESTED', body: 'Please split this.', submittedAt: '2026-01-02T00:00:00Z' },
    { author: { login: 'carl' }, state: 'APPROVED', body: '', submittedAt: '2026-01-02T01:00:00Z' }
  ]
};
const thread = (id, extra = {}) => ({ id, isResolved: false, isOutdated: false, path: 'src/a.js', line: 42, originalLine: 40, startLine: null, diffSide: 'RIGHT',
  comments: { totalCount: 2, nodes: [
    { author: { login: 'bea' }, body: `comment ${id}\nsecond line`, url: `https://github.com/acme/widgets/pull/12#discussion_${id}`, createdAt: '2026-01-02T00:00:00Z' },
    { author: { login: 'ana' }, body: `reply ${id}`, url: `https://github.com/acme/widgets/pull/12#discussion_${id}b`, createdAt: '2026-01-02T00:10:00Z' }] }, ...extra });
const THREADS = { data: { repository: { pullRequest: { reviewThreads: { totalCount: 3, nodes: [
  thread('t1'), thread('t2', { isResolved: true }), thread('t3', { isOutdated: true, line: null, path: 'docs/b.md' })] } } } } };
const view = (patch = {}, extra = {}) => ({ when: ['pr', 'view'], stdout: { ...PR, ...patch }, ...extra });
const threads = { when: ['api', 'graphql'], stdout: THREADS };

test('provider contract: every provider has what the routes call', () => {
  const functions = ['matches', 'cliPath', 'signedIn', 'pullRequest', 'pullRequests', 'reviewThreads', 'checkLog', 'merge', 'disableAutoMerge',
    'remoteOf', 'pullRequestRef', 'issueId', 'issues', 'issue'];
  for (const provider of PROVIDERS) {
    assert.match(provider.id, /^[a-z]+$/);
    for (const name of functions) assert.strictEqual(typeof provider[name], 'function', `${provider.id}.${name}`);
    for (const name of ['capabilities', 'mergeMethods', 'issueStates', 'pullRequestStates']) assert.ok(Array.isArray(provider[name]), name);
  }
});

test('forge: provider, availability and session', async () => {
  const { ws } = githubRepo('forge');
  const info = await api.fetch('forge', { ws });
  assert.deepStrictEqual([info.provider, info.name, info.cli, info.available], ['github', 'GitHub', 'gh', true]);
  assert.deepStrictEqual(info.mergeMethods, ['merge', 'squash', 'rebase']);
  assert.ok(info.capabilities.includes('merge') && info.capabilities.includes('issues'));
  assert.ok(!('signedIn' in info));

  rules({ when: ['auth', 'status'], stdout: 'Logged in' });
  const signed = await during(() => api.fetch('forge', { ws, session: '1' }));
  assert.strictEqual(signed.result.signedIn, true);
  assert.deepStrictEqual(signed.made, [['auth', 'status', '--hostname=github.com']]);
  rules({ when: ['auth', 'status'], code: 1, stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login' });
  assert.strictEqual((await api.fetch('forge', { ws, session: '1' })).signedIn, false);
  rules({ when: ['auth', 'status'], code: 1, stderr: 'error connecting to api.github.com' });
  assert.strictEqual((await api.fetch('forge', { ws, session: '1' })).signedIn, null);

  const missing = await noGh.fetch('forge', { ws, session: '1' });
  assert.deepStrictEqual([missing.provider, missing.available, missing.signedIn], ['github', false, null]);
  const local = box.workspace(box.repo('forge-local'));
  assert.deepStrictEqual(await api.fetch('forge', { ws: local }), { provider: null, name: null, cli: null, available: false, capabilities: [] });
});

test('pull request status: checks, reviews and threads, normalised and cached', async () => {
  const { ws } = githubRepo('status');
  rules(view(), threads);
  const first = await during(() => api.fetch('pr/status', { ws }));
  const { provider, pr, threads: found, partial } = first.result;
  assert.deepStrictEqual([provider, partial], ['github', []]);
  assert.deepStrictEqual({ ...pr, checks: null, reviews: null }, {
    number: 12, title: 'Add the  topic', state: 'open', draft: false, url: PR.url, author: 'ana', head: 'topic', headSha: SHA, base: 'main',
    crossRepository: false, headOwner: 'acme', mergeable: 'mergeable', mergeState: 'blocked', conflicts: false, review: 'changes_requested',
    autoMerge: null, updatedAt: PR.updatedAt, repo: { host: 'github.com', owner: 'acme', name: 'widgets' },
    body: 'What it does.', bodyTruncated: false, checks: null, reviews: null
  });
  assert.deepStrictEqual({ ...pr.checks, items: null }, { passing: 2, failing: 2, pending: 1, total: 5, truncated: false, items: null });
  assert.deepStrictEqual(pr.checks.items.map((c) => [c.name, c.state]), [['build', 'failing'], ['coverage', 'failing'], ['deploy', 'pending'], ['lint', 'passing'], ['unit', 'passing']]);
  assert.deepStrictEqual(pr.checks.items[0], { name: 'build', workflow: 'CI', kind: 'run', state: 'failing', status: 'completed', conclusion: 'failure',
    url: JOB, startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z', job: { run: '900', id: '901' } });
  assert.deepStrictEqual(pr.checks.items[1], { name: 'coverage', workflow: null, kind: 'status', state: 'failing', status: null, conclusion: 'error',
    url: 'https://ci.example/coverage', startedAt: '2026-01-01T00:00:00Z', completedAt: null, job: null });
  assert.deepStrictEqual(pr.reviews[0], { author: 'bea', state: 'changes_requested', body: 'Please split this.', truncated: false, at: '2026-01-02T00:00:00Z' });
  assert.deepStrictEqual([found.total, found.unresolved, found.truncated, found.items.length], [3, 2, false, 3]);
  assert.deepStrictEqual({ ...found.items[0], comments: null }, { id: 't1', path: 'src/a.js', line: 42, startLine: null, side: 'right', resolved: false,
    outdated: false, url: 'https://github.com/acme/widgets/pull/12#discussion_t1', truncated: false, comments: null });
  assert.deepStrictEqual(found.items[0].comments[1], { author: 'ana', body: 'reply t1', truncated: false, url: 'https://github.com/acme/widgets/pull/12#discussion_t1b', at: '2026-01-02T00:10:00Z' });
  assert.strictEqual(found.items[2].line, 40, 'an outdated thread keeps its original line');

  // What gh was asked: the branch's pull request, then its threads by owner, name and number.
  assert.deepStrictEqual(first.made[0].slice(0, 3), ['pr', 'view', '--json']);
  assert.match(first.made[0][3], /statusCheckRollup.*latestReviews/);
  const graphql = first.made[1];
  assert.deepStrictEqual(graphql.slice(0, 8), ['api', 'graphql', '-f', 'owner=acme', '-f', 'name=widgets', '-F', 'number=12']);
  assert.match(graphql[9], /^query=query\(.*reviewThreads/);

  assert.deepStrictEqual((await during(() => api.fetch('pr/status', { ws }))).made, [], 'answered from the cache');
  assert.strictEqual((await during(() => api.fetch('pr/status', { ws, fresh: '1' }))).made.length, 2);
  const numbered = await during(() => api.fetch('pr/status', { ws, number: '12' }));
  assert.deepStrictEqual(numbered.made[0].slice(0, 3), ['pr', 'view', '12']);
});

test('pull request status: none, not GitHub, gh missing or failing', async () => {
  const { ws, dir } = githubRepo('status-none');
  rules({ when: ['pr', 'view'], code: 1, stderr: 'no pull requests found for branch "topic"' });
  assert.deepStrictEqual(await api.fetch('pr/status', { ws }), { provider: 'github', pr: null, threads: null, partial: [] });

  const local = box.workspace(box.repo('status-local'));
  const off = await during(() => api.fetch('pr/status', { ws: local }));
  assert.deepStrictEqual([off.result, off.made], [{ provider: null, pr: null, threads: null, partial: [] }, []]);
  for (const route of ['prs', 'issues', 'pr/prompt/checks', 'pr/prompt/comments']) {
    const refused = await api.get(route, { ws: local });
    assert.deepStrictEqual([refused.status, refused.body.code], [409, 'forge.none'], route);
  }

  for (const route of ['pr/status', 'prs', 'issues', 'pr/prompt/checks']) {
    const missing = await noGh.get(route, { ws });
    assert.deepStrictEqual([missing.status, missing.body.code, missing.body.params], [503, 'forge.cliMissing', { cli: 'gh' }], route);
    assert.match(missing.body.error, /gh\) is not installed/);
  }
  assert.strictEqual((await noGh.fetch('status', { ws })).github, false, 'the rest of the panel still answers');

  const failures = [
    ['To get started with GitHub CLI, please run:  gh auth login', 401, 'forge.auth'],
    ['HTTP 401: Bad credentials (https://api.github.com/graphql)', 401, 'forge.auth'],
    ['GraphQL: API rate limit exceeded for user ID 1.', 429, 'forge.rateLimited'],
    ['error connecting to api.github.com\ncheck your internet connection', 502, 'forge.network'],
    ['GraphQL: Could not resolve to a PullRequest with the number of 99. (repository.pullRequest)', 404, 'pr.notFound'],
    ['GraphQL: Resource not accessible by personal access token (repository.pullRequest)', 403, 'forge.forbidden'],
    ['something odd', 502, 'forge.failed']
  ];
  for (const [stderr, status, code] of failures) {
    rules({ when: ['pr', 'view'], code: 1, stderr });
    const failed = await api.get('pr/status', { ws, number: '99', fresh: '1' });
    assert.deepStrictEqual([failed.status, failed.body.code], [status, code], stderr);
  }
  rules({ when: ['pr', 'view'], stdout: 'not json' });
  assert.strictEqual((await api.get('pr/status', { ws, fresh: '1' })).body.code, 'forge.badOutput');

  // The threads are a second request: when it fails the pull request is still shown.
  rules(view(), { when: ['api', 'graphql'], code: 1, stderr: 'GraphQL: API rate limit exceeded' });
  const partial = await api.fetch('pr/status', { ws, fresh: '1' });
  assert.strictEqual(partial.pr.number, 12);
  assert.deepStrictEqual([partial.threads, partial.partial.map((p) => [p.part, p.code])], [null, [['threads', 'forge.rateLimited']]]);

  box.git(dir, 'checkout', '-q', '--detach');
  const detached = await during(() => api.fetch('pr/status', { ws, fresh: '1' }));
  assert.deepStrictEqual([detached.result.pr, detached.made], [null, []]);
});

test('input is validated before gh runs', async () => {
  const { ws } = githubRepo('input');
  rules(view(), threads);
  const { made } = await during(async () => {
    for (const number of ['0', '-1', '1.5', '12abc', '--repo=evil/x', '99999999999', ' 12']) {
      for (const route of ['pr/status', 'pr/prompt/checks', 'pr/prompt/comments', 'pr/workspace']) {
        const refused = await api.get(route, { ws, number });
        assert.deepStrictEqual([refused.status, refused.body.code], [400, 'pr.badNumber'], `${route} ${number}`);
      }
    }
    assert.strictEqual((await api.get('pr/workspace', { ws })).body.code, 'pr.badNumber');
    for (const [query, code] of [[{ state: 'weird' }, 'forge.badState'], [{ limit: '0' }, 'forge.badLimit'], [{ limit: '101' }, 'forge.badLimit'],
      [{ limit: '-5' }, 'forge.badLimit'], [{ limit: 'x' }, 'forge.badLimit'], [{ q: 'a\nb' }, 'forge.badSearch'], [{ q: 'x'.repeat(257) }, 'forge.badSearch']]) {
      for (const route of ['issues', 'prs']) {
        const refused = await api.get(route, { ws, ...query });
        assert.deepStrictEqual([refused.status, refused.body.code], [400, code], `${route} ${JSON.stringify(query)}`);
      }
    }
    assert.strictEqual((await api.get('issues', { ws, state: 'merged' })).status, 400, 'issues are never merged');
    for (const id of ['', '0', 'abc', '--web', '1;ls', '12 13']) {
      for (const route of ['issue', 'issue/workspace']) {
        const refused = await api.get(route, { ws, id });
        assert.deepStrictEqual([refused.status, refused.body.code], [400, 'issue.badId'], `${route} ${id}`);
      }
    }
    for (const body of [{}, { method: 'fast-forward' }, { method: '--admin' }, { method: ['squash'] }, { method: 'squash', auto: 'yes' },
      { method: 'squash', sha: 'zzzzzzz' }, { method: 'squash', sha: 'abc' }, { method: 'squash', number: '--admin' }, { method: 'squash', number: 1.5 }]) {
      assert.strictEqual((await api.post('pr/merge', { ws, ...body })).status, 400, JSON.stringify(body));
    }
    assert.strictEqual((await api.post('pr/auto-merge/disable', { ws, number: 'x' })).status, 400);
  });
  assert.deepStrictEqual(made, []);

  assert.strictEqual((await api.get('pr/status', {})).status, 400);
  assert.strictEqual((await api.get('pr/status', { ws: 'nope' })).status, 404);
  assert.deepStrictEqual((await api.get('issues', { ws, project: 'p1' })).body.code, 'forge.badTarget');
  assert.deepStrictEqual((await api.get('issues', { project: 'nope' })).body.code, 'forge.noProject');
});

const LOG = [
  'build\tSet up job\t2026-01-01T00:00:01.0000000Z Preparing',
  ...Array.from({ length: 200 }, (_, i) => `build\tRun tests\t2026-01-01T00:00:02.0000000Z noise ${i}`),
  'build\tRun tests\t2026-01-01T00:00:03.0000000Z ##[group]Run npm test',
  'build\tRun tests\t2026-01-01T00:00:03.1000000Z ^[[36;1mnpm test^[[0m',
  'build\tRun tests\t2026-01-01T00:00:04.0000000Z \x1b[31mAssertionError: expected 1 to equal 2\x1b[0m',
  'build\tRun tests\t2026-01-01T00:00:04.1000000Z     at test/a.test.js:10:3',
  'build\tRun tests\t2026-01-01T00:00:05.0000000Z ##[error]Process completed with exit code 1.',
  'build\tPost checkout\t2026-01-01T00:00:06.0000000Z Post job cleanup.',
  'build\tPost checkout\t2026-01-01T00:00:07.0000000Z Cleaning up orphan processes', ''
].join('\n');

test('failing checks as a prompt, with the end of the job log', async () => {
  const { ws } = githubRepo('prompt-checks');
  rules(view(), { when: ['run', 'view'], stdout: LOG });
  const { result, made } = await during(() => api.fetch('pr/prompt/checks', { ws }));
  assert.deepStrictEqual(made[1], ['run', 'view', '900', '--job=901', '--log-failed', '--repo=github.com/acme/widgets']);
  assert.strictEqual(callsOf('run', 'view').length, 1, 'only checks with an Actions job have a log');
  assert.deepStrictEqual([result.provider, result.count, result.pending, result.truncated], ['github', 2, 1, false]);
  assert.deepStrictEqual(result.pr, { number: 12, title: 'Add the  topic', url: PR.url, head: 'topic', headSha: SHA });
  assert.deepStrictEqual(result.checks, [
    { name: 'build', workflow: 'CI', conclusion: 'failure', url: JOB, log: true },
    { name: 'coverage', workflow: null, conclusion: 'error', url: 'https://ci.example/coverage', log: false }]);
  const { text } = result;
  assert.match(text, /^2 CI checks are failing on GitHub pull request #12 \(Add the topic\)\.\nhttps:\/\/github\.com\/acme\/widgets\/pull\/12\nBranch topic at c888c790\./);
  assert.match(text, /\n1\. CI \/ build: failure\n {3}https:\/\/github\.com\/acme\/widgets\/actions\/runs\/900\/job\/901\n {3}End of the log of the failed job:\n/);
  assert.match(text, /\n {7}npm test\n {7}AssertionError: expected 1 to equal 2\n {11}at test\/a\.test\.js:10:3\n {7}error: Process completed with exit code 1\.\n/);
  assert.match(text, /\n2\. coverage: error\n {3}https:\/\/ci\.example\/coverage\n {3}\(no log available here/);
  assert.ok(!/Post job cleanup|orphan|2026-01-01T|noise 100\b|\x1b|\^\[/.test(text), 'no clean-up steps, timestamps, old lines or escape codes');
  assert.match(text, /noise 199/);

  assert.deepStrictEqual((await during(() => api.fetch('pr/prompt/checks', { ws }))).made, [], 'pull request and log are cached');
  const bare = await during(() => api.fetch('pr/prompt/checks', { ws, logs: '0', fresh: '1' }));
  assert.strictEqual(bare.made.length, 1);
  assert.ok(bare.result.checks.every((check) => !check.log) && !bare.result.text.includes('AssertionError'));

  // A log gh cannot read leaves the check without one.
  rules(view(), { when: ['run', 'view'], code: 1, stderr: 'log not found' });
  const unread = await api.fetch('pr/prompt/checks', { ws, fresh: '1' });
  assert.deepStrictEqual(unread.checks.map((check) => check.log), [false, false]);

  rules(view({ statusCheckRollup: [run('lint', 'SUCCESS')] }));
  const green = await api.fetch('pr/prompt/checks', { ws, fresh: '1' });
  assert.deepStrictEqual([green.count, green.text, green.checks], [0, '', []]);
  rules({ when: ['pr', 'view'], code: 1, stderr: 'no pull requests found for branch "topic"' });
  const none = await api.get('pr/prompt/checks', { ws, fresh: '1' });
  assert.deepStrictEqual([none.status, none.body.code], [404, 'pr.none']);
});

test('prompts and logs are bounded', () => {
  const tail = github.logTail(Array.from({ length: 5000 }, (_, i) => `job\tstep\t2026-01-01T00:00:00.0000000Z ${'x'.repeat(300)} ${i}`).join('\n'));
  assert.ok(tail.length <= 6000 && tail.endsWith(' 4999') && !tail.includes('\t'));
  assert.strictEqual(github.logTail(''), '');

  const pr = { number: 1, title: 't', url: 'u', head: 'h', headSha: SHA };
  const failing = Array.from({ length: 40 }, (_, i) => ({ name: `check ${i}`, workflow: null, conclusion: 'failure', url: `https://ci/${i}` }));
  const out = checksPrompt(github, pr, failing, failing.map(() => ({ text: 'y'.repeat(5000) })));
  assert.ok(out.truncated && out.text.length <= PROMPT_CHARS);
  assert.match(out.text, /more not shown: the prompt would be too long\]\n\n\[and 20 more failing checks\]$/);
});

test('unresolved review comments as a prompt', async () => {
  const { ws } = githubRepo('prompt-comments');
  rules(view(), threads);
  const result = await api.fetch('pr/prompt/comments', { ws });
  assert.deepStrictEqual([result.count, result.truncated, result.pr.number], [3, false, 12]);
  const { text } = result;
  assert.match(text, /^GitHub pull request #12 \(Add the topic\) has 3 unresolved review comments\.\nhttps:\/\/github\.com\/acme\/widgets\/pull\/12\n/);
  assert.match(text, /\n1\. Review as a whole \(changes requested\)\n {3}bea wrote:\n {3}> Please split this\./);
  assert.match(text, /\n2\. src\/a\.js:42\n {3}bea wrote:\n {3}> comment t1\n {3}> second line\n {3}ana wrote:\n {3}> reply t1\n {3}https:\/\/github\.com\/acme\/widgets\/pull\/12#discussion_t1/);
  assert.match(text, /\n3\. docs\/b\.md:40 \(the code changed since this was written\)\n/);
  assert.ok(!text.includes('comment t2'), 'resolved threads are left out');

  const resolved = { data: { repository: { pullRequest: { reviewThreads: { totalCount: 1, nodes: [thread('t2', { isResolved: true })] } } } } };
  rules(view({ latestReviews: [] }), { when: ['api', 'graphql'], stdout: resolved });
  const quiet = await api.fetch('pr/prompt/comments', { ws, fresh: '1' });
  assert.deepStrictEqual([quiet.count, quiet.text], [0, '']);
  rules(view(), { when: ['api', 'graphql'], code: 1, stderr: 'gh auth login' });
  assert.strictEqual((await api.get('pr/prompt/comments', { ws, fresh: '1' })).body.code, 'forge.auth');
});

const MERGE_REPO = '--repo=github.com/acme/widgets';

test('merge: method, head commit and what happened afterwards', async () => {
  const { ws } = githubRepo('merge');
  const merged = view({ state: 'MERGED' }, { after: ['pr', 'merge'] });
  rules(merged, view(), { when: ['pr', 'merge'], stdout: '✓ Squashed and merged pull request acme/widgets#12 (Add the topic)\n' });
  const emittedBefore = api.app.emitted.length;
  const { result, made } = await during(() => api.send('pr/merge', { ws, method: 'squash', sha: SHA.slice(0, 10) }));
  assert.deepStrictEqual(made.map((args) => args.slice(0, 2)), [['pr', 'view'], ['pr', 'merge'], ['pr', 'view']]);
  assert.deepStrictEqual(made[1], ['pr', 'merge', '12', MERGE_REPO, '--squash', `--match-head-commit=${SHA}`]);
  assert.deepStrictEqual({ ...result, pr: result.pr.state }, { provider: 'github', merged: true, auto: false, queued: false, already: false, method: 'squash', pr: 'merged' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(api.app.emitted.slice(emittedBefore).some((e) => e.type === 'git' && e.payload.ws === ws), 'the UI is told to refresh');

  // A retry of a merge that went through is a success, and nothing is merged twice.
  rules(view({ state: 'MERGED' }));
  const again = await during(() => api.send('pr/merge', { ws, method: 'squash' }));
  assert.deepStrictEqual([again.result.merged, again.result.already, again.made.length], [true, true, 1]);
  rules({ when: ['pr', 'view'], after: ['pr', 'merge'], code: 1, stderr: 'error connecting to api.github.com' }, view(),
    { when: ['pr', 'merge'], code: 1, stderr: '! Pull request acme/widgets#12 was already merged' });
  const unread = await api.send('pr/merge', { ws, method: 'merge' });
  assert.deepStrictEqual([unread.merged, unread.pr.state], [true, 'merged'], 'the read back failed, the merge did not');

  for (const method of ['merge', 'rebase']) {
    rules(view({ state: 'MERGED' }, { after: ['pr', 'merge'] }), view({ number: 7, url: 'https://github.com/acme/widgets/pull/7' }), { when: ['pr', 'merge'] });
    const numbered = await during(() => api.send('pr/merge', { ws, method, number: 7 }));
    assert.deepStrictEqual(numbered.made[0].slice(0, 3), ['pr', 'view', '7']);
    assert.deepStrictEqual(numbered.made[1].slice(0, 5), ['pr', 'merge', '7', MERGE_REPO, `--${method}`]);
  }
});

test('merge: auto-merge on and off', async () => {
  const { ws } = githubRepo('merge-auto');
  const waiting = { autoMergeRequest: { mergeMethod: 'SQUASH', enabledBy: { login: 'ana' }, enabledAt: '2026-01-03T00:00:00Z' } };
  rules(view(waiting, { after: ['pr', 'merge'] }), view({ mergeable: 'CONFLICTING' }),
    { when: ['pr', 'merge'], stdout: '✓ Pull request acme/widgets#12 will be automatically merged via squash when all requirements are met\n' });
  const { result, made } = await during(() => api.send('pr/merge', { ws, method: 'squash', auto: true }));
  assert.deepStrictEqual(made[1], ['pr', 'merge', '12', MERGE_REPO, '--squash', '--auto', `--match-head-commit=${SHA}`]);
  assert.deepStrictEqual([result.merged, result.auto, result.queued], [false, true, false]);
  assert.deepStrictEqual(result.pr.autoMerge, { method: 'squash', by: 'ana', at: '2026-01-03T00:00:00Z' });

  rules(view({}, { after: ['--disable-auto'] }), view(waiting), { when: ['pr', 'merge', '--disable-auto'] });
  const off = await during(() => api.send('pr/auto-merge/disable', { ws }));
  assert.deepStrictEqual(off.made[1], ['pr', 'merge', '12', MERGE_REPO, '--disable-auto']);
  assert.deepStrictEqual([off.result.auto, off.result.pr.autoMerge], [false, null]);
  rules(view());
  const nothing = await during(() => api.send('pr/auto-merge/disable', { ws }));
  assert.deepStrictEqual([nothing.made.length, nothing.result.auto], [1, false], 'nothing to turn off');

  rules(view({}, { after: ['pr', 'merge'] }), view(), { when: ['pr', 'merge'], stdout: '✓ Pull request acme/widgets#12 will be added to the merge queue for main when ready\n' });
  const queued = await api.send('pr/merge', { ws, method: 'squash' });
  assert.deepStrictEqual([queued.merged, queued.auto, queued.queued], [false, false, true]);
});

test('merge: refusals carry stable codes', async () => {
  const { ws } = githubRepo('merge-refusals');
  const refused = async (patch, body = {}) => {
    rules(view(patch));
    const { result, made } = await during(() => api.post('pr/merge', { ws, method: 'squash', ...body }));
    assert.strictEqual(made.length, 1, 'gh pr merge is not run');
    return [result.status, result.body.code];
  };
  assert.deepStrictEqual(await refused({ state: 'CLOSED' }), [409, 'pr.closed']);
  assert.deepStrictEqual(await refused({ isDraft: true }), [409, 'pr.draft']);
  assert.deepStrictEqual(await refused({ mergeable: 'CONFLICTING' }), [409, 'pr.conflicts']);
  assert.deepStrictEqual(await refused({}, { sha: 'abcdef1234' }), [409, 'pr.headChanged']);
  rules({ when: ['pr', 'view'], code: 1, stderr: 'no pull requests found for branch "topic"' });
  assert.deepStrictEqual((await api.post('pr/merge', { ws, method: 'squash' })).body.code, 'pr.none');

  const errors = [
    ['X Pull request acme/widgets#12 is not mergeable: the merge commit cannot be cleanly created.', 409, 'pr.conflicts'],
    ['X Pull request acme/widgets#12 is not mergeable: the base branch policy prohibits the merge.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.', 409, 'pr.blocked'],
    ['GraphQL: Required status check "build" is expected. (mergePullRequest)', 409, 'pr.blocked'],
    ['GraphQL: At least 1 approving review is required by reviewers with write access. (mergePullRequest)', 409, 'pr.blocked'],
    ['GraphQL: Squash merges are not allowed on this repository. (mergePullRequest)', 409, 'pr.methodNotAllowed'],
    ['GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)', 409, 'pr.headChanged'],
    ['GraphQL: Pull Request is still a draft (mergePullRequest)', 409, 'pr.draft'],
    ['GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)', 409, 'pr.autoMergeUnavailable'],
    ['GraphQL: Pull request Protected branch rules not configured for this branch (enablePullRequestAutoMerge)', 409, 'pr.autoMergeUnavailable'],
    ['GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)', 409, 'pr.autoMergeNotNeeded'],
    ['GraphQL: ana does not have the correct permissions to execute `MergePullRequest` (mergePullRequest)', 403, 'forge.forbidden'],
    ['To get started with GitHub CLI, please run:  gh auth login', 401, 'forge.auth'],
    ['GraphQL: API rate limit exceeded', 429, 'forge.rateLimited'],
    ['dial tcp: lookup api.github.com: no such host', 502, 'forge.network'],
    ['something odd', 502, 'forge.failed']
  ];
  for (const [stderr, status, code] of errors) {
    rules(view(), { when: ['pr', 'merge'], code: 1, stderr });
    const failed = await api.post('pr/merge', { ws, method: 'squash' });
    assert.deepStrictEqual([failed.status, failed.body.code], [status, code], stderr);
    if (status === 409) assert.deepStrictEqual(failed.body.params, { number: 12 });
  }
  const missing = await noGh.post('pr/merge', { ws, method: 'squash' });
  assert.deepStrictEqual([missing.status, missing.body.code], [503, 'forge.cliMissing']);
  const local = box.workspace(box.repo('merge-local'));
  assert.deepStrictEqual((await api.post('pr/merge', { ws: local, method: 'squash' })).body.code, 'forge.none');
});

const ISSUE = { number: 42, title: 'Login  crashes\ton  Ünicode names!', state: 'OPEN', stateReason: null, url: 'https://github.com/acme/widgets/issues/42',
  author: { login: 'dora' }, labels: [{ name: 'bug', color: 'd73a4a' }], assignees: [{ login: 'ana' }], updatedAt: '2026-01-04T00:00:00Z' };
const DETAIL = { ...ISSUE, body: 'Steps:\r\n1. log in as "Zoë"', createdAt: '2026-01-03T00:00:00Z',
  comments: Array.from({ length: 35 }, (_, i) => ({ author: { login: 'eli' }, body: `comment ${i}`, url: `https://github.com/acme/widgets/issues/42#c${i}`, createdAt: '2026-01-04T00:00:00Z' })) };

test('issues: list, search and view', async () => {
  const { ws } = githubRepo('issues');
  rules({ when: ['issue', 'list'], stdout: [ISSUE, { ...ISSUE, number: 43 }, { ...ISSUE, number: 44 }] });
  const list = await during(() => api.fetch('issues', { ws, limit: '2' }));
  assert.deepStrictEqual(list.made, [['issue', 'list', '--json', 'number,title,state,stateReason,url,author,labels,assignees,updatedAt', '--state=open', '--limit=3']]);
  assert.deepStrictEqual([list.result.provider, list.result.more, list.result.items.length], ['github', true, 2]);
  assert.deepStrictEqual(list.result.items[0], { id: '42', number: 42, key: '#42', title: ISSUE.title, state: 'open', stateReason: null, url: ISSUE.url,
    author: 'dora', labels: [{ name: 'bug', color: 'd73a4a' }], assignees: ['ana'], updatedAt: ISSUE.updatedAt });

  // The search text is one argument, whatever it holds.
  const q = '--web "crash" label:bug; rm -rf $(x)';
  const search = await during(() => api.fetch('issues', { ws, q, state: 'all' }));
  assert.deepStrictEqual(search.made[0].slice(4), ['--state=all', '--limit=31', `--search=${q}`]);
  assert.strictEqual(search.result.more, false);
  assert.deepStrictEqual((await during(() => api.fetch('issues', { ws, q, state: 'all' }))).made, [], 'cached');

  rules({ when: ['issue', 'view'], stdout: DETAIL });
  const one = await during(() => api.fetch('issue', { ws, id: '#42' }));
  assert.deepStrictEqual(one.made[0].slice(0, 4), ['issue', 'view', '42', '--json']);
  const { issue } = one.result;
  assert.deepStrictEqual([issue.id, issue.body, issue.bodyTruncated, issue.createdAt, issue.commentsTotal, issue.comments.length],
    ['42', 'Steps:\n1. log in as "Zoë"', false, DETAIL.createdAt, 35, 30]);
  assert.deepStrictEqual(issue.comments[29], { author: 'eli', body: 'comment 34', truncated: false, url: 'https://github.com/acme/widgets/issues/42#c34', at: '2026-01-04T00:00:00Z' });

  rules({ when: ['issue', 'view'], stdout: { ...DETAIL, number: 50, body: 'b'.repeat(70000) } });
  const long = (await api.fetch('issue', { ws, id: '50' })).issue;
  assert.deepStrictEqual([long.body.length, long.bodyTruncated], [65536, true]);

  rules({ when: ['issue', 'view'], code: 1, stderr: 'GraphQL: Could not resolve to an issue or pull request with the number of 999. (repository.issue)' });
  const missing = await api.get('issue', { ws, id: '999' });
  assert.deepStrictEqual([missing.status, missing.body.code, missing.body.params], [404, 'issue.notFound', { id: '999' }]);
  rules({ when: ['issue', 'list'], code: 1, stderr: "the 'acme/widgets' repository has disabled issues" });
  const disabled = await api.get('issues', { ws, fresh: '1' });
  assert.deepStrictEqual([disabled.status, disabled.body.code], [409, 'issues.disabled']);
});

test('pull requests: list', async () => {
  const { ws } = githubRepo('prs');
  const row = { number: 12, title: 'Topic', state: 'OPEN', isDraft: true, url: PR.url, author: { login: 'ana' }, headRefName: 'topic', baseRefName: 'main',
    isCrossRepository: true, reviewDecision: '', updatedAt: PR.updatedAt };
  rules({ when: ['pr', 'list'], stdout: [row] });
  const { result, made } = await during(() => api.fetch('prs', { ws, state: 'merged', q: 'author:@me' }));
  assert.deepStrictEqual(made[0].slice(4), ['--state=merged', '--limit=31', '--search=author:@me']);
  assert.deepStrictEqual([result.more, result.items.length], [false, 1]);
  assert.deepStrictEqual([result.items[0].number, result.items[0].draft, result.items[0].head, result.items[0].crossRepository, result.items[0].review],
    [12, true, 'topic', true, null]);
  assert.ok(!('checks' in result.items[0]));
});

test('workspace from an issue: name, free branch, base and first prompt', async () => {
  const { dir, ws } = githubRepo('seed-issue');
  rules({ when: ['issue', 'view'], stdout: DETAIL });
  const seed = await api.fetch('issue/workspace', { ws, id: '42' });
  assert.deepStrictEqual(seed.source, { type: 'issue', id: '42', key: '#42', title: ISSUE.title, url: ISSUE.url, state: 'open' });
  assert.deepStrictEqual([seed.provider, seed.promptTruncated], ['github', false]);
  assert.deepStrictEqual({ ...seed.create, prompt: null }, { name: '#42 Login crashes on Ünicode names!', branch: 'issue-42-login-crashes-on-unicode-names', base: 'origin/main', prompt: null });
  assert.match(seed.create.prompt, /^Work on GitHub issue #42: Login crashes on Ünicode names!\nhttps:\/\/github\.com\/acme\/widgets\/issues\/42\n\n/);
  assert.match(seed.create.prompt, /--- issue description ---\nSteps:\n1\. log in as "Zoë"\n--- end of issue description ---$/);

  // A taken branch name, or one git could not hold next to an existing one, is not suggested.
  box.git(dir, 'branch', 'issue-42-login-crashes-on-unicode-names');
  box.git(dir, 'branch', 'issue-42-login-crashes-on-unicode-names-2/x');
  assert.strictEqual((await api.fetch('issue/workspace', { ws, id: '42' })).create.branch, 'issue-42-login-crashes-on-unicode-names-3');

  // From a project, before any workspace exists.
  project.path = dir;
  const fromProject = await api.fetch('issue/workspace', { project: 'p1', id: '42' });
  assert.deepStrictEqual([fromProject.create.branch, fromProject.create.base], ['issue-42-login-crashes-on-unicode-names-3', 'origin/main']);
  assert.strictEqual((await api.fetch('issues', { project: 'p1', fresh: '1' }).catch((e) => e.message)).includes('no reply set'), true, 'the project route reaches gh');

  rules({ when: ['issue', 'view'], stdout: { ...DETAIL, number: 51, title: '!!!', body: 'x'.repeat(30000) } });
  const odd = await api.fetch('issue/workspace', { ws, id: '51' });
  assert.deepStrictEqual([odd.create.branch, odd.create.name, odd.promptTruncated], ['issue-51', '#51 !!!', true]);
  assert.ok(odd.create.prompt.length < 26000 && /\[cut: 6000 more characters\]/.test(odd.create.prompt));
});

test('workspace from a pull request: branch at its head, base kept, fetched from the forge', async () => {
  const { dir, bare, ws } = githubRepo('seed-pr');
  box.workspaces.get(ws).projectId = 'p9';
  // The pull request's branch exists on the remote only.
  box.git(dir, 'push', '-q', bare, 'topic:feature');
  box.git(dir, 'fetch', '-q', bare, '+refs/heads/*:refs/remotes/origin/*');
  const head = box.git(dir, 'rev-parse', 'topic').trim();
  rules(view({ headRefName: 'feature', headRefOid: head, body: 'Does things.' }));
  const { result: seed, made } = await during(() => api.fetch('pr/workspace', { ws, number: '12' }));
  assert.deepStrictEqual(made[0].slice(0, 3), ['pr', 'view', '12']);
  assert.deepStrictEqual(seed.source, { type: 'pr', id: '12', key: '#12', title: PR.title, url: PR.url, state: 'open' });
  const wanted = { name: '#12 Add the topic', branch: 'feature', base: 'origin/main', prompt: null,
    fetch: { remote: 'origin', ref: 'refs/pull/12/head' }, start: head, upstream: 'origin/feature' };
  assert.deepStrictEqual({ ...seed.create, prompt: null }, wanted);
  assert.match(seed.create.prompt, /^Continue the work on GitHub pull request #12: Add the topic\nhttps:\/\/github\.com\/acme\/widgets\/pull\/12\nBranch feature into main\.\n/);
  assert.match(seed.create.prompt, /--- pull request description ---\nDoes things\.\n/);
  assert.strictEqual(seed.blocked, null);
  assert.deepStrictEqual(seed.checkout, { head: 'feature', headSha: head, base: 'main', crossRepository: false, headOwner: 'acme', remote: 'origin',
    ref: 'refs/pull/12/head', trackingRef: 'origin/feature', headPresent: true, branchExists: false, branchAtHead: false, branchCheckedOut: false });

  // One call creates it: the seed's body, plus what the caller chose.
  const before = created.length;
  const made1 = await api.send('pr/workspace', { ws, number: 12, agent: 'fake', permission: 'auto', model: 'm1', branch: 'ignored', base: 'ignored' });
  assert.deepStrictEqual([made1.provider, made1.source.key, made1.workspace.id, made1.workspace.branch], ['github', '#12', `new${before + 1}`, 'feature']);
  assert.deepStrictEqual({ ...created[before], prompt: null }, { projectId: 'p9', ...wanted, agent: 'fake', permission: 'auto', model: 'm1' });
  assert.strictEqual(created[before].prompt, seed.create.prompt);
  await api.send('pr/workspace', { ws, number: '12', name: 'Mine', prompt: 'Just review it.' });
  assert.deepStrictEqual([created[before + 1].name, created[before + 1].prompt, 'agent' in created[before + 1]], ['Mine', 'Just review it.', false]);
  const refused = await api.post('pr/workspace', { ws, number: 12, agent: 'nope' });
  assert.deepStrictEqual([refused.status, refused.body.code], [400, 'agent.unknown'], 'the core\'s refusal is passed on');

  // A local branch nobody uses is taken over; one that is checked out blocks.
  box.git(dir, 'branch', 'feature', 'main');
  const reuse = await api.fetch('pr/workspace', { ws, number: '12', fresh: '1' });
  assert.deepStrictEqual([reuse.create.reuseBranch, reuse.blocked, reuse.checkout.branchExists, reuse.checkout.branchAtHead], [true, null, true, false]);
  rules(view({ headRefOid: head }));
  const own = await api.fetch('pr/workspace', { ws, number: '12', fresh: '1' });
  assert.deepStrictEqual([own.checkout.branchExists, own.checkout.branchAtHead, own.checkout.branchCheckedOut], [true, true, true]);
  assert.deepStrictEqual(own.blocked, { code: 'pr.branchCheckedOut', message: 'branch "topic" is already checked out in a workspace or folder', params: { branch: 'topic' } });
  const count = created.length;
  const blocked = await api.post('pr/workspace', { ws, number: 12 });
  assert.deepStrictEqual([blocked.status, blocked.body.code, blocked.body.params, created.length], [409, 'pr.branchCheckedOut', { branch: 'topic' }, count]);

  // From a fork: a branch name of its own, no upstream, commits only in the forge's ref.
  rules(view({ headRefName: 'main', headRefOid: 'a'.repeat(40), isCrossRepository: true, headRepositoryOwner: { login: 'mallory' }, baseRefName: 'gone' }));
  const fork = await api.fetch('pr/workspace', { ws, number: '12', fresh: '1' });
  assert.deepStrictEqual({ ...fork.create, prompt: null, name: null }, { name: null, branch: 'pr-12-main', base: 'origin/main', prompt: null,
    fetch: { remote: 'origin', ref: 'refs/pull/12/head' }, start: 'a'.repeat(40) });
  assert.deepStrictEqual([fork.checkout.trackingRef, fork.checkout.headPresent, fork.checkout.crossRepository, fork.checkout.headOwner, fork.blocked],
    [null, false, true, 'mallory', null]);
  // A branch name git would not take never reaches it.
  rules(view({ headRefName: '-evil', headRefOid: 'not-a-sha' }));
  const odd = await api.fetch('pr/workspace', { ws, number: '12', fresh: '1' });
  assert.deepStrictEqual([odd.create.branch, 'start' in odd.create, 'upstream' in odd.create], ['pr-12-evil', false, false]);

  // No remote points at the pull request's repository and its commits are not here.
  rules(view({ url: 'https://github.com/other/place/pull/12', headRefName: 'elsewhere', headRefOid: 'b'.repeat(40) }));
  const lost = await api.post('pr/workspace', { ws, number: 12 });
  assert.deepStrictEqual([lost.status, lost.body.code], [409, 'pr.noRemote']);
  rules({ when: ['pr', 'view'], code: 1, stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 12.' });
  assert.strictEqual((await api.post('pr/workspace', { ws, number: 12 })).body.code, 'pr.notFound');
  for (const number of [undefined, 0, '--web', 1.5]) assert.strictEqual((await api.post('pr/workspace', { ws, number })).body.code, 'pr.badNumber');
});

test('workspace from an issue in one call', async () => {
  const { ws } = githubRepo('create-issue');
  project.path = box.workspaces.get(ws).path;
  rules({ when: ['issue', 'view'], stdout: DETAIL });
  const before = created.length;
  const { result, made } = await during(() => api.send('issue/workspace', { project: 'p1', id: '#42', agent: 'fake' }));
  assert.deepStrictEqual(made[0].slice(0, 3), ['issue', 'view', '42']);
  assert.deepStrictEqual([result.source.type, result.source.key, result.workspace.branch], ['issue', '#42', 'issue-42-login-crashes-on-unicode-names']);
  assert.deepStrictEqual({ ...created[before], prompt: null }, { projectId: 'p1', name: '#42 Login crashes on Ünicode names!',
    branch: 'issue-42-login-crashes-on-unicode-names', base: 'origin/main', prompt: null, agent: 'fake' });
  assert.match(created[before].prompt, /^Work on GitHub issue #42/);

  // A workspace that belongs to no project cannot create another.
  const loose = await api.post('issue/workspace', { ws, id: '42' });
  assert.deepStrictEqual([loose.status, loose.body.code], [409, 'forge.noProject']);
  for (const id of [undefined, 'abc', '--web']) assert.strictEqual((await api.post('issue/workspace', { project: 'p1', id })).body.code, 'issue.badId');
  assert.strictEqual((await noGh.post('issue/workspace', { ws, id: '42' })).body.code, 'forge.cliMissing');
  assert.strictEqual(created.length, before + 1);
});

test('openPath: the forge of a folder, for callers outside the git module', async () => {
  const { dir } = githubRepo('open-path');
  const app = { cfg: { env: box.env }, HttpError, resolvePath: async () => box.env.PATH };
  const handle = await openPath(app, dir);
  assert.deepStrictEqual([handle.provider.id, handle.remotes.map((r) => r.name)], ['github', ['origin']]);
  rules({ when: ['pr', 'list'], stdout: [{ number: 5, title: 'Five', state: 'OPEN', url: 'https://github.com/acme/widgets/pull/5', headRefName: 'five' }] });
  const list = await handle.provider.pullRequests(handle.repo, { state: 'open', search: '', limit: 10 });
  assert.deepStrictEqual(list.items.map((pr) => [pr.number, pr.head]), [[5, 'five']]);
  await assert.rejects(openPath(app, box.repo('open-path-local')), (e) => e.status === 409 && e.extra.code === 'forge.none');
  await assert.rejects(openPath({ ...app, resolvePath: async () => box.path('tools') }, dir), (e) => e.status === 503 && e.extra.code === 'forge.cliMissing');
});
