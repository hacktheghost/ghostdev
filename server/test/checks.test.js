'use strict';
// The checks module: CRUD, the runner, the loop after a turn, the gate on finishing a task.
const test = require('node:test');
const assert = require('node:assert');
const { WIN, gitPath } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { execFile } = require('child_process');
const { createProjectBox, waitFor, FAKE_AGENT } = require('./helpers/orch-harness');

let ctx, app;
test.before(async () => {
  ctx = await createProjectBox('gdchk-', { GHOSTDEV_CHECK_DEBOUNCE_MS: '150' });
  app = ctx.app();
  // The fake agent reporting through hooks, as Claude Code does.
  await ctx.ok(app.post('/agents/save', { id: 'claudish', name: 'Claudish', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks' }));
});
test.after(() => ctx.cleanup());

const ok = (p) => ctx.ok(p);
const project = () => ctx.project.id;
const save = async (fields) => ok(app.post('/checks/save', Object.assign({ project: project() }, fields)));
const clear = async () => {
  const { checks } = await app.get(`/checks?project=${project()}`);
  for (const c of checks) await ok(app.post('/checks/delete', { project: project(), id: c.id }));
  await ok(app.post('/checks/settings', { project: project(), feedback: false }));
};
const runs = (ws, check) => app.get(`/checks/runs?ws=${ws}${check ? `&check=${check}` : ''}&limit=100`);
const finished = (ws, id) => waitFor(async () => {
  const run = await app.get(`/checks/run?ws=${ws}&id=${id}`);
  return run && !['queued', 'running'].includes(run.status) && run;
}, { what: `check run ${id}` });
const runOne = async (ws, name) => {
  const res = await ok(app.post('/checks/run', { ws, name }));
  return finished(ws, res.runs[0].id);
};
const wsPath = async (id) => (await app.workspace(id)).path;
const turn = (session, text = 'go') => ok(app.post('/sessions/send', { s: session, text, enter: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The fake agent reads a line only once its prompt is up.
const prompted = (session) => waitFor(async () => String((await app.get(`/sessions/peek?s=${session}&lines=50`)).text).includes('fake>'),
  { what: 'fake prompt', timeout: 30000 });
const make = async (name) => {
  const ws = await ctx.make(name, { agent: 'claudish' });
  await app.session(ws.session, (s) => s.state === 'input' && s.source === 'hooks', { timeout: 30000 });
  await prompted(ws.session);
  return ws;
};

test('checks are validated and saved per project', async () => {
  assert.deepStrictEqual(await app.get(`/checks?project=${project()}`), { project: project(), feedback: false, checks: [] });
  for (const [fields, code] of [
    [{ name: '', command: 'true' }, 'check.name'],
    [{ name: 'a\nb', command: 'true' }, 'check.name'],
    [{ name: 'x', command: '  ' }, 'check.command'],
    [{ name: 'x', command: 'true', timeoutSec: 0 }, 'check.timeoutSec'],
    [{ name: 'x', command: 'true', timeoutSec: 3601 }, 'check.timeoutSec'],
    [{ name: 'x', command: 'true', when: 'always' }, 'check.when'],
    [{ name: 'x', command: 'true', required: 'yes' }, 'check.required']
  ]) {
    const res = await app.post('/checks/save', Object.assign({ project: project() }, fields));
    assert.strictEqual(res.status, 400, `${code}: ${res.text}`);
    assert.strictEqual(res.json.code, code);
  }
  const lint = await save({ name: 'lint', command: 'true' });
  assert.deepStrictEqual(Object.assign({}, lint, { id: '' }), { id: '', name: 'lint', command: 'true', timeoutSec: 300, when: 'manual', required: false });
  const again = await app.post('/checks/save', { project: project(), name: 'LINT', command: 'false' });
  assert.deepStrictEqual([again.status, again.json.code], [409, 'check.duplicate']);
  const changed = await save({ id: lint.id, command: 'echo 2', required: true, when: 'onStop' });
  assert.deepStrictEqual([changed.name, changed.command, changed.required, changed.when], ['lint', 'echo 2', true, 'onStop']);
  await ok(app.post('/checks/settings', { project: project(), feedback: true }));
  const view = await app.get(`/checks?project=${project()}`);
  assert.strictEqual(view.feedback, true);
  assert.deepStrictEqual(view.checks, [changed]);
  const missing = await app.post('/checks/delete', { project: project(), id: 'nope' });
  assert.deepStrictEqual([missing.status, missing.json.code], [404, 'check.notFound']);
  const unknown = await app.api('GET', '/checks?project=nope');
  assert.deepStrictEqual([unknown.status, unknown.json.code], [404, 'project.notFound']);
  await clear();
});

test('a run happens in the workspace, without server secrets, with its output and exit status', async () => {
  const ws = await make('runner');
  const dir = await wsPath(ws.id);
  await save({ name: 'pass', command: 'printf "%s|%s|%s\\n" "$TELEGRAM_BOT_TOKEN" "$GHOSTDEV_BASIC_AUTH" "$GHOSTDEV_WORKSPACE"; ' + (WIN ? 'pwd -W' : 'pwd') }); // Git Bash has names of its own for folders; -W is the real one
  await save({ name: 'fail', command: 'printf "\\033[31mboom\\033[0m\\n" >&2; exit 3' });
  await save({ name: 'slow', command: 'echo started; sleep 30', timeoutSec: 1 });
  const stream = app.subscribe();
  await stream.wait('sessions');

  const pass = await runOne(ws.id, 'pass');
  assert.deepStrictEqual([pass.status, pass.exitCode, pass.trigger], ['passed', 0, 'manual']);
  assert.strictEqual(pass.outputTail, `||${ws.id}\n${gitPath(dir)}\n`);
  assert.ok(pass.startedAt >= pass.queuedAt && pass.endedAt >= pass.startedAt);
  assert.strictEqual(pass.truncated, false);
  const failed = await runOne(ws.id, 'fail');
  assert.deepStrictEqual([failed.status, failed.exitCode, failed.outputTail, failed.lastLine], ['failed', 3, 'boom\n', 'boom']);
  const slow = await runOne(ws.id, 'slow');
  assert.deepStrictEqual([slow.status, slow.outputTail], ['timeout', 'started\n']);
  await stream.wait('check-run', (r) => r.ws === ws.id && r.status === 'running');
  await stream.wait('check-run', (r) => r.id === slow.id && r.status === 'timeout');
  stream.close();

  const history = await runs(ws.id);
  assert.deepStrictEqual(history.map((r) => r.name), ['slow', 'fail', 'pass'], 'newest first');
  const status = await app.get(`/checks/status?ws=${ws.id}`);
  assert.deepStrictEqual(status.checks.map((c) => [c.name, c.last.status, c.fresh, c.pending]),
    [['pass', 'passed', true, null], ['fail', 'failed', true, null], ['slow', 'timeout', true, null]]);
  fs.writeFileSync(P.join(dir, 'new.txt'), 'x');
  await waitFor(async () => (await app.get(`/checks/status?ws=${ws.id}`)).checks[0].fresh === false, { what: 'stale result', timeout: 20000 });
  await clear();
});

test('output is trimmed, leftover processes die, a run can be cancelled', async () => {
  const ws = await make('limits');
  const dir = await wsPath(ws.id);
  await save({ name: 'big', command: 'for i in $(seq 1 3000); do printf "line %05d ................................\\n" $i; done' });
  const big = await runOne(ws.id, 'big');
  assert.strictEqual(big.truncated, true);
  assert.ok(big.outputTail.length <= 16 * 1024);
  assert.ok(big.outputTail.startsWith('line '), 'starts at a line');
  assert.ok(big.outputTail.includes('line 03000'));

  // Under Git Bash $! is a number of its own, which may be some other program's in Windows: the Windows one is asked for.
  await save({ name: 'orphan', command: 'sleep 37 & p=$!; cat /proc/$p/winpid > ../orphan.pid 2>/dev/null || echo $p > ../orphan.pid; echo done' });
  const orphan = await runOne(ws.id, 'orphan');
  assert.strictEqual(orphan.status, 'passed');
  const pid = Number(fs.readFileSync(P.join(dir, '..', 'orphan.pid'), 'utf8'));
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch (e) { return true; } }, { what: 'orphan killed', timeout: 10000 });

  await save({ name: 'wait', command: 'sleep 29' });
  const { runs: [first] } = await ok(app.post('/checks/run', { ws: ws.id, name: 'wait' }));
  const { runs: [second] } = await ok(app.post('/checks/run', { ws: ws.id, name: 'wait' }));
  assert.strictEqual(second.id, first.id, 'the same check does not run twice at once');
  const queued = await ok(app.post('/checks/run', { ws: ws.id, name: 'big' }));
  assert.strictEqual(queued.runs[0].status, 'queued', 'one at a time in a workspace');
  await waitFor(async () => (await app.get(`/checks/run?ws=${ws.id}&id=${first.id}`)).status === 'running', { what: 'running' });
  await ok(app.post('/checks/cancel', { ws: ws.id, run: first.id }));
  const cancelled = await finished(ws.id, first.id);
  assert.deepStrictEqual([cancelled.status, cancelled.canceled], ['error', true]);
  assert.strictEqual((await finished(ws.id, queued.runs[0].id)).status, 'passed');
  const again = await app.post('/checks/cancel', { ws: ws.id, run: first.id });
  assert.deepStrictEqual([again.status, again.json.code], [409, 'check.notActive']);
  await clear();
});

test('after a turn the onStop checks run, once per change', async () => {
  const ws = await make('loop');
  const dir = await wsPath(ws.id);
  const check = await save({ name: 'tests', command: 'test -f fixed', when: 'onStop' });
  await save({ name: 'manual', command: 'true' });
  const stream = app.subscribe();
  await turn(ws.session);
  const event = await stream.wait('check-run', (r) => r.ws === ws.id && r.status === 'failed');
  assert.deepStrictEqual([event.data.trigger, event.data.session], ['onStop', ws.session]);
  const notice = await stream.wait('notice', (n) => n.code === 'check.failed' && n.workspaceId === ws.id);
  assert.strictEqual(notice.data.params.name, 'tests');
  assert.strictEqual((await runs(ws.id)).length, 1, 'manual checks stay manual');

  await turn(ws.session, 'again');
  await sleep(900);
  assert.strictEqual((await runs(ws.id, check.id)).length, 1, 'nothing changed: not run again');
  fs.writeFileSync(P.join(dir, 'fixed'), '');
  await turn(ws.session, 'fixed it');
  await stream.wait('check-run', (r) => r.ws === ws.id && r.status === 'passed');
  stream.close();
  await clear();
});

test('agents without hooks: the checks run when their screen goes quiet', async () => {
  const ws = await ctx.make('quiet');
  await save({ name: 'quiet', command: 'echo seen', when: 'onStop' });
  await prompted(ws.session);
  await app.session(ws.session, (s) => s.state === 'input', { timeout: 30000 });
  await turn(ws.session, 'busy:3');
  await app.session(ws.session, (s) => s.state === 'busy');
  const run = await waitFor(async () => (await runs(ws.id)).find((r) => r.status === 'passed'), { what: 'run after quiet', timeout: 30000 });
  assert.deepStrictEqual([run.trigger, run.session], ['onStop', ws.session]);
  await clear();
});

test('a task cannot be marked done while a required check fails or is out of date', async () => {
  const ws = await make('gate');
  const dir = await wsPath(ws.id);
  await save({ name: 'tests', command: 'test -f fixed || { echo "1 failing test"; exit 1; }', when: 'beforeDone', required: true });
  const task = await ok(app.post('/tasks/create', { project: project(), title: 'Fix it', assignee: ws.id }));
  await ok(ctx.agent(ws, 'POST', '/agent/tasks/claim', { id: task.id }));

  const first = await ctx.agent(ws, 'POST', '/agent/tasks/done', { id: task.id, result: 'done' });
  assert.strictEqual(first.status, 409, first.text);
  assert.deepStrictEqual([first.json.blockedByChecks, first.json.code, first.json.params], [true, 'check.blocking', { checks: ['tests'] }]);
  assert.deepStrictEqual(first.json.checks.map((c) => [c.name, c.why]), [['tests', 'started']]);
  assert.match(first.json.error, /has been started: wait for it with `ghostdev check tests`/);
  const started = await waitFor(async () => (await runs(ws.id)).find((r) => r.status === 'failed'), { what: 'started run' });
  assert.strictEqual(started.trigger, 'beforeDone');

  const second = await ctx.agent(ws, 'POST', '/agent/tasks/done', { id: task.id, result: 'done' });
  assert.deepStrictEqual(second.json.checks.map((c) => [c.why, c.exitCode]), [['failing', 1]]);
  assert.match(second.json.error, /"tests" failed \(exit 1\).*`ghostdev checks tests`.*mark the task done again/s);

  // The user is held to it too, and can overrule it.
  const user = await app.post('/tasks/complete', { id: task.id, result: 'ok' });
  assert.deepStrictEqual([user.status, user.json.blockedByChecks], [409, true]);
  const update = await app.post('/tasks/update', { id: task.id, status: 'done' });
  assert.deepStrictEqual([update.status, update.json.blockedByChecks], [409, true]);

  fs.writeFileSync(P.join(dir, 'fixed'), '');
  const stale = await ctx.agent(ws, 'POST', '/agent/tasks/done', { id: task.id, result: 'done' });
  assert.deepStrictEqual(stale.json.checks.map((c) => c.why), ['started']);
  await waitFor(async () => (await runs(ws.id))[0].status === 'passed', { what: 'passing run' });
  const done = await ok(ctx.agent(ws, 'POST', '/agent/tasks/done', { id: task.id, result: 'done' }));
  assert.strictEqual(done.status, 'done');

  const other = await ok(app.post('/tasks/create', { project: project(), title: 'Forced', assignee: ws.id }));
  fs.writeFileSync(P.join(dir, 'later.txt'), 'x');
  const forced = await ok(app.post('/tasks/complete', { id: other.id, result: 'ok', force: true }));
  assert.strictEqual(forced.status, 'done');
  await clear();
});

test('agents see and run checks; a pass on the same code is reused', async () => {
  const ws = await make('agent');
  await save({ name: 'ok', command: 'echo fine', required: true });
  const listed = await ok(ctx.agent(ws, 'GET', '/agent/checks'));
  assert.deepStrictEqual(listed.checks.map((c) => [c.name, c.last, c.required]), [['ok', null, true]]);
  const started = await ok(ctx.agent(ws, 'POST', '/agent/checks/run', {}));
  const run = await waitFor(async () => {
    const r = await ok(ctx.agent(ws, 'GET', `/agent/checks/run?id=${started.runs[0].id}`));
    return r.status === 'passed' && r;
  }, { what: 'agent run' });
  assert.deepStrictEqual([run.trigger, run.outputTail], ['agent', 'fine\n']);
  const again = await ok(ctx.agent(ws, 'POST', '/agent/checks/run', { name: 'ok' }));
  assert.deepStrictEqual([again.runs[0].id, again.runs[0].reused], [run.id, true]);
  assert.strictEqual((await ok(ctx.agent(ws, 'GET', '/agent/checks'))).checks[0].last.outputTail, undefined);
  const byName = await ok(ctx.agent(ws, 'GET', '/agent/checks/run?name=ok'));
  assert.strictEqual(byName.id, run.id);
  const unknown = await ctx.agent(ws, 'POST', '/agent/checks/run', { name: 'nope' });
  assert.deepStrictEqual([unknown.status, unknown.json.code], [404, 'check.notFound']);
  const outside = await app.api('POST', '/agent/checks/run', { body: {} });
  assert.strictEqual(outside.status, 401);
  await clear();
});

test('ghostdev check and ghostdev checks, and what task done says', async () => {
  const ws = await make('cli');
  await save({ name: 'unit tests', command: 'echo 2 failing; exit 1', required: true });
  const task = await ok(app.post('/tasks/create', { project: project(), title: 'Ship it', assignee: ws.id }));
  const env = { PATH: process.env.PATH, GHOSTDEV_URL: ctx.envFile(ws.session, 'GHOSTDEV_URL'), GHOSTDEV_WS: ws.id, GHOSTDEV_TOKEN: ws.token };
  const cli = (...args) => new Promise((resolve) => execFile(process.execPath, [P.join(__dirname, '..', '..', 'bin', 'ghostdev'), ...args], { env },
    (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));

  const failed = await cli('check', 'unit tests');
  assert.strictEqual(failed.code, 5, failed.stderr);
  assert.match(failed.stdout, /^unit tests: failed \(exit 1\)\n {4}2 failing/);
  const listed = await cli('checks');
  assert.match(listed.stdout, /unit tests {2}failed {2}\[required to finish a task\]/);
  assert.match((await cli('checks', 'unit', 'tests')).stdout, /2 failing/);
  assert.strictEqual((await cli('task', 'claim', task.id)).code, 0);
  const done = await cli('task', 'done', task.id, 'all good');
  assert.strictEqual(done.code, 5);
  assert.match(done.stderr, /required check "unit tests" failed \(exit 1\): read the output with `ghostdev checks "unit tests"`/);
  await clear();
});

test('with feedback on, a failure after a turn is typed back to the agent, once', async () => {
  const ws = await ctx.make('feedback', { agent: 'boxed' });
  await save({ name: 'unit tests', command: 'echo "expected 2, got 3"; exit 1', when: 'onStop' });
  await ok(app.post('/checks/settings', { project: project(), feedback: true }));
  await app.session(ws.session, (s) => s.state === 'input');
  await turn(ws.session, 'work');
  const told = await waitFor(() => ctx.typed(ws.session).find((l) => l.includes('[ghostdev] The check')), { what: 'feedback', timeout: 30000 });
  assert.match(told, /^'\[ghostdev\] The check "unit tests" failed after your turn \(exit 1\)\. Fix it, then run: ghostdev check "unit tests"/);
  await sleep(1500);
  assert.strictEqual(ctx.typed(ws.session).filter((l) => l.includes('[ghostdev] The check')).length, 1, 'nothing changed: no loop');
  assert.ok(ctx.typed(ws.session).join('\n').includes('expected 2, got 3'));
  await clear();
});

test('runs survive a restart as errors; deleting a workspace drops its history', async () => {
  const ws = await make('restart');
  await save({ name: 'hang', command: 'sleep 31' });
  const { runs: [run] } = await ok(app.post('/checks/run', { ws: ws.id, name: 'hang' }));
  await waitFor(async () => (await app.get(`/checks/run?ws=${ws.id}&id=${run.id}`)).status === 'running', { what: 'running' });
  app = await ctx.restart();
  const after = await app.get(`/checks/run?ws=${ws.id}&id=${run.id}`);
  assert.deepStrictEqual([after.status, after.error], ['error', 'interrupted by a server restart']);
  const file = P.join(app.server.config.stateDir, 'checks', `${ws.id}.jsonl`);
  assert.ok(fs.existsSync(file));
  await ok(app.post('/workspaces/delete', { id: ws.id, force: true, deleteBranch: true }));
  await waitFor(() => !fs.existsSync(file), { what: 'history removed' });
  await clear();
});
