'use strict';
// Pull requests through a fake `gh`, commit messages through a fake model. Nothing leaves the box.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');

const box = createSandbox();
let api, toolsOnly;
test.before(async () => {
  api = await box.boot();
  // A PATH with git and nothing else, so that "gh is not installed" can be tested.
  toolsOnly = box.path('tools');
  fs.mkdirSync(toolsOnly);
  const git = process.env.PATH.split(P.delimiter).map((d) => P.join(d, 'git')).find((p) => fs.existsSync(p));
  fs.symlinkSync(git, P.join(toolsOnly, 'git'));
});
test.after(() => box.cleanup());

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

const PR = {
  number: 12, title: 'Topic', state: 'OPEN', isDraft: false, url: 'https://github.com/acme/widgets/pull/12',
  headRefName: 'topic', baseRefName: 'main', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
  statusCheckRollup: [
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SKIPPED' },
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' },
    { __typename: 'StatusContext', state: 'PENDING' },
    { __typename: 'StatusContext', state: 'SUCCESS' },
    { __typename: 'StatusContext', state: 'ERROR' }
  ]
};
const viewCalls = () => box.calls('FAKE_GH_LOG').filter((c) => c.args[1] === 'view').length;

test('pull request: normalised, checks summarised, cached', async () => {
  const { ws } = githubRepo('view');
  box.ghReplies({ 'pr view': { stdout: JSON.stringify(PR) } });
  assert.strictEqual((await api.fetch('status', { ws })).github, true);
  const before = viewCalls();
  const pr = await api.fetch('pr', { ws });
  const { statusCheckRollup, ...fields } = PR;
  assert.deepStrictEqual(pr, { ...fields, checks: { passing: 3, failing: 2, pending: 2 } });
  await api.fetch('pr', { ws });
  assert.strictEqual(viewCalls(), before + 1);
  const call = box.calls('FAKE_GH_LOG').pop();
  assert.deepStrictEqual(call.args.slice(0, 3), ['pr', 'view', '--json']);
  assert.match(call.args[3], /statusCheckRollup/);
});

test('pull request: null when there is none or GitHub is not in play', async () => {
  const { ws, dir } = githubRepo('none');
  box.ghReplies({ 'pr view': { code: 1, stderr: 'no pull requests found for branch "topic"' } });
  assert.strictEqual(await api.fetch('pr', { ws }), null);

  const local = box.workspace(box.repo('not-github'));
  const before = viewCalls();
  assert.strictEqual(await api.fetch('pr', { ws: local }), null);
  assert.strictEqual((await api.fetch('status', { ws: local })).github, false);
  assert.strictEqual(viewCalls(), before, 'gh is not run without a GitHub remote');

  const noGh = await box.boot({ PATH: toolsOnly });
  assert.strictEqual(await noGh.fetch('pr', { ws }), null);
  assert.strictEqual((await noGh.fetch('status', { ws })).github, false);
  const create = await noGh.post('pr/create', { ws, title: 't' });
  assert.strictEqual(create.status, 503);
  assert.match(create.body.error, /gh\) is not installed/);
  box.git(dir, 'checkout', '-q', '--detach');
  assert.strictEqual(await api.fetch('pr', { ws }), null);
});

test('create a pull request: publishes the branch first', async () => {
  const { dir, bare, ws } = githubRepo('create');
  box.ghReplies({
    'pr create': { stdout: 'https://github.com/acme/widgets/pull/34\n' },
    'pr view': { stdout: JSON.stringify(PR) }
  });
  const result = await api.send('pr/create', { ws, title: '--fill this', body: 'line 1\nline 2', draft: true });
  assert.deepStrictEqual(result, { url: 'https://github.com/acme/widgets/pull/34', number: 34, pushed: true });
  assert.strictEqual(box.git(bare, 'rev-parse', 'topic'), box.git(dir, 'rev-parse', 'topic'));
  const call = box.calls('FAKE_GH_LOG').pop();
  assert.deepStrictEqual(call.args, ['pr', 'create', '--title=--fill this', '--body-file=-', '--head=topic', '--base=main', '--draft']);
  assert.strictEqual(call.stdin, 'line 1\nline 2');

  assert.strictEqual((await api.send('pr/create', { ws, title: 'again', base: 'main' })).pushed, false);
  box.write(dir, 'topic', 'more');
  box.commitAll(dir, 'more');
  assert.strictEqual((await api.send('pr/create', { ws, title: 'again' })).pushed, true);
});

test('create a pull request: refusals and gh errors', async () => {
  const { ws } = githubRepo('refusals');
  for (const body of [{}, { title: '  ' }, { title: 'x'.repeat(300) }, { title: 't', body: 5 }, { title: 't', base: '--repo=evil/x' }]) {
    assert.strictEqual((await api.post('pr/create', { ws, ...body })).status, 400, JSON.stringify(body));
  }
  const local = box.workspace(box.repo('refusals-local'));
  assert.strictEqual((await api.post('pr/create', { ws: local, title: 't' })).status, 409);

  box.ghReplies({ 'pr create': { code: 1, stderr: 'a pull request for branch "topic" into branch "main" already exists:\nhttps://github.com/acme/widgets/pull/7' } });
  const exists = await api.post('pr/create', { ws, title: 't' });
  assert.deepStrictEqual([exists.status, exists.body.url], [409, 'https://github.com/acme/widgets/pull/7']);
  box.ghReplies({ 'pr create': { code: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' } });
  const auth = await api.post('pr/create', { ws, title: 't' });
  assert.deepStrictEqual([auth.status, auth.body.auth], [401, true]);
  box.ghReplies({ 'pr create': { code: 1, stderr: 'something odd' } });
  const other = await api.post('pr/create', { ws, title: 't' });
  assert.deepStrictEqual([other.status, other.body.error], [500, 'gh pr create failed: something odd']);
});

function stagedRepo(name, files = { 'a.txt': 'changed\n' }) {
  const dir = box.repo(name);
  for (const [path, content] of Object.entries(files)) box.write(dir, path, content);
  box.git(dir, 'add', '-A');
  return { dir, ws: box.workspace(dir) };
}
const lastPrompt = () => box.calls('FAKE_AI_LOG').pop();

test('commit message: prompt carries the staged changes, reply is cleaned', async () => {
  const { dir, ws } = stagedRepo('ai', { 'a.txt': 'staged line\n', 'package-lock.json': '{"lock": "noise"}\n' });
  box.write(dir, 'a.txt', 'staged line\nunstaged line\n');
  box.aiReply({ stdout: 'Here is the commit message:\n```text\nfeat(a): say something\n\nBecause.\n```\n' });
  const result = await api.send('ai/commit-message', { ws });
  assert.deepStrictEqual(result, { message: 'feat(a): say something\n\nBecause.', truncated: false });
  const { args, prompt } = lastPrompt();
  assert.deepStrictEqual(args, ['--flag']);
  assert.match(prompt, /Recent commit subjects:\ninitial/);
  assert.match(prompt, /1\t0\tpackage-lock\.json/);
  assert.match(prompt, /\+staged line/);
  assert.ok(!prompt.includes('unstaged line') && !prompt.includes('"noise"'));
});

test('commit message: large diffs are cut', async () => {
  const { ws } = stagedRepo('ai-big', { 'big.txt': 'a line of text\n'.repeat(20000) });
  box.aiReply({ stdout: '"chore: add big file"' });
  const result = await api.send('ai/commit-message', { ws });
  assert.deepStrictEqual(result, { message: 'chore: add big file', truncated: true });
  const { prompt } = lastPrompt();
  assert.ok(prompt.length < 80 * 1024);
  assert.match(prompt, /\[diff truncated/);
});

test('commit message: failures and concurrent requests', async () => {
  const clean = box.workspace(box.repo('ai-clean'));
  const nothing = await api.post('ai/commit-message', { ws: clean });
  assert.deepStrictEqual([nothing.status, nothing.body.nothingStaged], [409, true]);

  const { ws } = stagedRepo('ai-fail');
  box.aiReply({ code: 1, stderr: 'Credit balance is too low' });
  const failed = await api.post('ai/commit-message', { ws });
  assert.deepStrictEqual([failed.status, failed.body.error], [503, 'the AI command failed: Credit balance is too low']);
  box.aiReply({ stdout: '   \n' });
  assert.strictEqual((await api.post('ai/commit-message', { ws })).status, 502);
  const missing = await box.boot({ GHOSTDEV_AI_CMD: box.path('no-such-command') });
  assert.strictEqual((await missing.post('ai/commit-message', { ws })).status, 503);

  box.aiReply({ stdout: 'one run', sleep: 400 });
  const before = box.calls('FAKE_AI_LOG').length;
  const both = await Promise.all([api.send('ai/commit-message', { ws }), api.send('ai/commit-message', { ws })]);
  assert.deepStrictEqual(both.map((r) => r.message), ['one run', 'one run']);
  assert.strictEqual(box.calls('FAKE_AI_LOG').length, before + 1);
});

test('commit message: Claude Code is called headless and without tools', async () => {
  const claude = P.join(box.bin, 'claude'); // first on PATH, so the real one is never reached
  fs.symlinkSync(P.join(box.bin, 'fake-ai'), claude);
  try {
    const real = await box.boot({ GHOSTDEV_AI_CMD: undefined });
    box.aiReply({ stdout: 'fix: something' });
    await real.send('ai/commit-message', { ws: stagedRepo('ai-claude').ws });
    assert.deepStrictEqual(lastPrompt().args, ['-p', '--model', 'haiku', '--strict-mcp-config', '--no-session-persistence',
      '--settings', '{"disableAllHooks":true}', '--tools', '']);
  } finally { fs.rmSync(claude); }
});
