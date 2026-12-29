// node --test web/js/orch/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STATUSES, changedFields, columnsOf, compareMatrix, deliveryState, describeCron, describeInterval, elapsedMs, fanoutProblem, firstFree, forgeState,
  groupName, hookAddress, inThread, lastLines, memberNames, mergeEdit, moveRefusal, neighbourStatus, parseHookEvents, sameChange, threadList, threadMessages, totalsOf,
  unfinishedDeps, unreadForHuman, wouldCycle,
} from '../model.js';

const task = (id, over = {}) => ({ id, status: 'todo', dependsOn: [], gate: 'none', createdAt: 0, updatedAt: 0, ...over });
const byId = (...list) => new Map(list.map((t) => [t.id, t]));

test('columns keep the oldest first, finished ones newest first', () => {
  const columns = columnsOf([
    task('b', { createdAt: 2 }), task('a', { createdAt: 1 }),
    task('old', { status: 'done', updatedAt: 1 }), task('new', { status: 'done', updatedAt: 9 }),
    task('odd', { status: 'nonsense' }),
  ]);
  assert.deepEqual(Object.keys(columns), STATUSES);
  assert.deepEqual(columns.todo.map((t) => t.id), ['a', 'b']);
  assert.deepEqual(columns.done.map((t) => t.id), ['new', 'old']);
  assert.deepEqual(columnsOf([task('a'), task('b')], (t) => t.id === 'b').todo.map((t) => t.id), ['b']);
});

test('a dependency that would close a loop is found, however long the chain', () => {
  const tasks = byId(task('a'), task('b', { dependsOn: ['a'] }), task('c', { dependsOn: ['b'] }), task('d'));
  assert.equal(wouldCycle(tasks, 'a', 'c'), true);
  assert.equal(wouldCycle(tasks, 'a', 'b'), true);
  assert.equal(wouldCycle(tasks, 'a', 'a'), true);
  assert.equal(wouldCycle(tasks, 'c', 'a'), false);
  assert.equal(wouldCycle(tasks, 'a', 'd'), false);
  assert.equal(wouldCycle(tasks, null, 'c'), false);
  // A loop already in the data must not hang the walk.
  assert.equal(wouldCycle(byId(task('x', { dependsOn: ['y'] }), task('y', { dependsOn: ['x'] })), 'z', 'x'), false);
});

test('moves are refused for unfinished dependencies and for the human gate', () => {
  const tasks = byId(task('a'), task('done', { status: 'done' }), task('b', { dependsOn: ['a', 'done', 'gone'] }), task('g', { gate: 'human' }));
  assert.deepEqual(unfinishedDeps(tasks, tasks.get('b')), ['a']);
  for (const status of ['doing', 'review', 'done']) assert.deepEqual(moveRefusal(tasks, tasks.get('b'), status), { reason: 'dependencies', ids: ['a'] });
  assert.equal(moveRefusal(tasks, tasks.get('b'), 'blocked'), null);
  assert.deepEqual(moveRefusal(tasks, tasks.get('g'), 'done'), { reason: 'gate' });
  assert.equal(moveRefusal(tasks, tasks.get('g'), 'review'), null);
  assert.equal(moveRefusal(tasks, tasks.get('g'), 'todo'), null);
});

test('neighbouring columns stop at both ends', () => {
  assert.equal(neighbourStatus('todo', -1), null);
  assert.equal(neighbourStatus('todo', 1), 'doing');
  assert.equal(neighbourStatus('done', 1), null);
  assert.equal(neighbourStatus('unknown', 1), null);
});

test('merging a newer version keeps what the user typed and reports clashes', () => {
  const fields = ['title', 'body', 'dependsOn'];
  const base = { title: 'T', body: '', dependsOn: ['a'] };
  const mine = { title: 'T', body: 'mine', dependsOn: ['a'] };
  const theirs = { title: 'T2', body: 'theirs', dependsOn: ['a', 'b'] };
  assert.deepEqual(mergeEdit(base, mine, theirs, fields), { values: { title: 'T2', body: 'mine', dependsOn: ['a', 'b'] }, clashes: ['body'] });
  // Both wrote the same thing: nothing to resolve.
  assert.deepEqual(mergeEdit(base, mine, { ...base, body: 'mine' }, fields).clashes, []);
  assert.deepEqual(changedFields(base, mine, fields), ['body']);
});

test('group and member names match the server', () => {
  assert.equal(groupName('  Login   fix ', 'ignored'), 'Login fix');
  assert.equal(groupName('', 'Add rate limiting\nwith tests'), 'Add rate limiting');
  const long = groupName('', 'x'.repeat(60));
  assert.equal(Array.from(long).length, 40);
  assert.ok(long.endsWith('…'));
  assert.deepEqual(memberNames('Fix', [{ agent: 'claude' }, { agent: 'codex' }]), ['Fix 1 claude', 'Fix 2 codex']);
  assert.equal(firstFree('fix', new Set()), 'fix');
  assert.equal(firstFree('fix', new Set(['fix', 'fix-2'])), 'fix-3');
});

test('a fan-out form says what is missing', () => {
  const ok = { project: 'p', prompt: 'do it', name: '', variants: [{}, {}] };
  assert.equal(fanoutProblem(ok), null);
  assert.equal(fanoutProblem({ ...ok, project: '' }).field, 'project');
  assert.equal(fanoutProblem({ ...ok, prompt: '  ' }).field, 'prompt');
  assert.equal(fanoutProblem({ ...ok, prompt: 'é'.repeat(33000) }).key, 'or_promptTooLong');
  assert.equal(fanoutProblem({ ...ok, name: 'n'.repeat(61) }).field, 'name');
  assert.equal(fanoutProblem({ ...ok, variants: [{}] }).field, 'variants');
  assert.equal(fanoutProblem({ ...ok, variants: Array(9).fill({}) }).field, 'variants');
});

test('the comparison matrix says who touched each file', () => {
  const matrix = compareMatrix([
    { id: 'a', files: [{ path: 'z.js' }, { path: 'a.js' }] },
    { id: 'b', files: [{ path: 'a.js' }] },
    { id: 'c', files: null },
  ]);
  assert.deepEqual(matrix.map((r) => [r.path, [...r.touched.keys()]]), [['a.js', ['a', 'b']], ['z.js', ['a']]]);
  assert.deepEqual(totalsOf([{ insertions: 2, deletions: 1 }, { binary: true }]), { files: 2, insertions: 2, deletions: 1 });
  assert.deepEqual(totalsOf(null), { files: 0, insertions: 0, deletions: 0 });
});

test('identical changes are recognised, and nothing is claimed about what cannot be read', () => {
  const diff = (text, over = {}) => ({ status: 'modified', hunks: [{ oldStart: 1, newStart: 1, lines: [{ t: '+', text }] }], ...over });
  assert.equal(sameChange(diff('x'), diff('x')), true);
  assert.equal(sameChange(diff('x'), diff('y')), false);
  assert.equal(sameChange(diff('x'), diff('x', { status: 'added' })), false);
  assert.equal(sameChange(diff('x', { binary: true }), diff('x', { binary: true })), false);
  assert.equal(sameChange(diff('x', { tooLarge: true }), diff('x')), false);
  assert.equal(sameChange(null, diff('x')), false);
});

test('a peek keeps the last lines that say something', () => {
  assert.equal(lastLines('one\ntwo\n\n\nthree\n\n\n   \n', 3), 'two\n\nthree'.replace('two\n\n', 'two\n\n'));
  assert.equal(lastLines('a\nb\nc', 2), 'b\nc');
  assert.equal(lastLines('', 4), '');
  assert.equal(lastLines(undefined), '');
});

test('elapsed time runs while working and stops when the agent stops', () => {
  const created = 1_700_000_000_000;
  assert.equal(elapsedMs({ created, state: 'busy', since: created / 1000, now: created + 5000 }), 5000);
  assert.equal(elapsedMs({ created, state: 'input', since: created / 1000 + 3, now: created + 60000 }), 3000);
  assert.equal(elapsedMs({ created, state: 'done', since: created + 4000, now: created + 60000 }), 4000);
  assert.equal(elapsedMs({ created: null, now: 1 }), null);
  assert.equal(elapsedMs({ created, state: 'input', since: created / 1000 - 10, now: created }), 0);
});

const message = (id, from, to, recipients, createdAt = 1) => ({ id, project: 'p', from, createdAt, recipients: recipients.map((r) => (typeof r === 'string' ? { id: r } : r)), to, body: id });

test('delivery is reported as queued, partial, delivered or read', () => {
  const of = (...recipients) => deliveryState(message('m', 'human', 'all', recipients));
  assert.equal(of({ id: 'a' }).state, 'queued');
  assert.deepEqual(of({ id: 'a', deliveredAt: 5 }, { id: 'b' }), { state: 'partial', total: 2, delivered: 1, read: 0, at: 5 });
  assert.equal(of({ id: 'a', deliveredAt: 5 }, { id: 'b', deliveredAt: 9 }).at, 9);
  assert.equal(of({ id: 'a', deliveredAt: 5, readAt: 7 }).state, 'read');
  assert.equal(of({ id: 'a', deliveredAt: 5, readAt: 7 }).at, 7);
  // Read from the inbox before it could be typed: it has arrived.
  assert.equal(of({ id: 'a', readAt: 7 }).state, 'read');
  const mixed = of({ id: 'a', readAt: 7 }, { id: 'b', deliveredAt: 5 });
  assert.deepEqual([mixed.state, mixed.at], ['delivered', 7]);
  assert.equal(of({ id: 'human' }), null);
  assert.equal(deliveryState(message('m', 'human', 'all', [{ id: 'a', readAt: 1 }, { id: 'b' }]), 'b').state, 'queued');
});

test('threads: everyone first, then by latest message, with unread and queued counts', () => {
  const messages = [
    message('1', 'a', 'human', ['human'], 1),
    message('2', 'human', 'b', ['b'], 5),
    message('3', 'gone', 'a', ['a'], 3),
    { ...message('x', 'z', 'human', ['human'], 9), project: 'other' },
  ];
  const workspaces = [
    { id: 'a', projectId: 'p', status: 'ready' }, { id: 'b', projectId: 'p', status: 'ready' },
    { id: 'quiet', projectId: 'p', status: 'ready' }, { id: 'old', projectId: 'p', status: 'archived' },
    { id: 'z', projectId: 'other', status: 'ready' },
  ];
  const threads = threadList(messages, workspaces, 'p');
  assert.deepEqual(threads.map((t) => t.id), ['all', 'b', 'a', 'gone', 'quiet']);
  assert.equal(threads[0].unread, 1);
  assert.equal(threads.find((t) => t.id === 'b').queued, 1);
  assert.equal(threads.find((t) => t.id === 'quiet').last, null);
  assert.deepEqual(threadMessages(messages, 'p', 'a').map((m) => m.id), ['1', '3']);
  assert.equal(inThread(messages[1], 'a'), false);
  assert.equal(unreadForHuman(messages[0]), true);
  assert.equal(unreadForHuman(message('r', 'a', 'human', [{ id: 'human', readAt: 2 }])), false);
});

test('cron expressions are read only when the wording is exact', () => {
  assert.deepEqual(describeCron('* * * * *'), { kind: 'everyMinutes', n: 1 });
  assert.deepEqual(describeCron('*/15 * * * *'), { kind: 'everyMinutes', n: 15 });
  assert.deepEqual(describeCron('30 * * * *'), { kind: 'hourly', minute: 30 });
  assert.deepEqual(describeCron('0 */2 * * *'), { kind: 'everyHours', n: 2, minute: 0 });
  assert.deepEqual(describeCron('5 9 * * *'), { kind: 'daily', hour: 9, minute: 5 });
  assert.deepEqual(describeCron(' 0  9 * * 1-5 '), { kind: 'weekdays', hour: 9, minute: 0 });
  assert.deepEqual(describeCron('0 9 * * MON-FRI'), { kind: 'weekdays', hour: 9, minute: 0 });
  assert.deepEqual(describeCron('0 9 * * mon,7,0'), { kind: 'weekly', days: [1, 0], hour: 9, minute: 0 });
  assert.deepEqual(describeCron('0 9 1 * *'), { kind: 'monthly', day: 1, hour: 9, minute: 0 });
  for (const raw of ['0 9 1 1 *', '0 9 1 * 1', '0,30 9 * * *', '0 9-17 * * *', '*/5 9 * * *', '61 * * * *', '@daily', '0 9 * *', '0 9 * * 2-4']) {
    assert.equal(describeCron(raw).kind, 'raw', raw);
  }
});

test('intervals use the largest whole unit', () => {
  assert.deepEqual(describeInterval(5), { unit: 'minute', n: 5 });
  assert.deepEqual(describeInterval(90), { unit: 'minute', n: 90 });
  assert.deepEqual(describeInterval(120), { unit: 'hour', n: 2 });
  assert.deepEqual(describeInterval(2880), { unit: 'day', n: 2 });
});

test('webhook event names as typed: separated, lowercased, checked as the server checks', () => {
  assert.deepEqual(parseHookEvents(' push, Pull_Request ;workflow_run\npush '), { events: ['push', 'pull_request', 'workflow_run'], bad: [] });
  assert.deepEqual(parseHookEvents(''), { events: [], bad: [] });
  assert.deepEqual(parseHookEvents('push 9lives <script> ' + 'x'.repeat(51)), { events: ['push'], bad: ['9lives', '<script>', 'x'.repeat(51)] });
});

test('the address of a webhook is the API under the page, whatever prefix it is served at', () => {
  assert.equal(hookAddress('/automations/webhook?id=ab12cd34', 'http://127.0.0.1:7680/'), 'http://127.0.0.1:7680/api/automations/webhook?id=ab12cd34');
  assert.equal(hookAddress('/automations/webhook?id=ab12cd34', 'https://dev.example/ghost/#tab'), 'https://dev.example/ghost/api/automations/webhook?id=ab12cd34');
});

test('what a GitHub trigger last said', () => {
  assert.equal(forgeState({ trigger: { type: 'forge' } }), 'waiting');
  assert.equal(forgeState({ forge: { checkedAt: 5, error: null } }), 'ok');
  assert.equal(forgeState({ forge: { checkedAt: 5, error: { code: 'forge.auth', message: 'x' } } }), 'error');
});
