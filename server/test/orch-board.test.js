'use strict';
// The task board: validation, dependencies, claims, the human gate, events and restarts.
const test = require('node:test');
const assert = require('node:assert');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');

let t, a, b, pid, stream;
const post = (path, body) => t.app().post(path, body);
const ok = (promise) => t.ok(promise);
const create = (title, fields) => ok(post('/tasks/create', Object.assign({ project: pid, title }, fields)));
const task = async (id) => (await t.app().get(`/tasks/get?id=${id}`));
const agent = (who, path, body) => t.agent(who, 'POST', `/agent/tasks/${path}`, body);

test.before(async () => {
  t = await createProjectBox('gdorb-', { GHOSTDEV_DELIVERY: 'off' });
  pid = t.project.id;
  [a, b] = [await t.make('alpha'), await t.make('beta')];
  stream = t.app().subscribe();
  await stream.wait('sessions');
});
test.after(async () => {
  stream.close();
  await t.cleanup();
});

test('creating validates every field and announces the task', async () => {
  const bad = [
    [{ title: 'x' }, 404], [{ project: 'nope', title: 'x' }, 404], [{ project: pid }, 400], [{ project: pid, title: '  ' }, 400],
    [{ project: pid, title: 'x'.repeat(201) }, 400], [{ project: pid, title: 'x', body: 'y'.repeat(8001) }, 400],
    [{ project: pid, title: 'x', body: 5 }, 400], [{ project: pid, title: 'x', gate: 'robot' }, 400],
    [{ project: pid, title: 'x', dependsOn: 'abc' }, 400], [{ project: pid, title: 'x', dependsOn: ['nope'] }, 400],
    [{ project: pid, title: 'x', assignee: 'nope' }, 404]
  ];
  for (const [body, status] of bad) assert.strictEqual((await post('/tasks/create', body)).status, status, JSON.stringify(body).slice(0, 80));
  assert.deepStrictEqual(await t.app().get(`/tasks?project=${pid}`), []);

  const made = await create(' Write\n the\u001b[31m docs ', { body: 'line one\nline two\u0007' });
  assert.strictEqual(made.title, 'Write the [31m docs');
  assert.strictEqual(made.body, 'line one\nline two');
  assert.deepStrictEqual([made.status, made.gate, made.assignee, made.createdBy, made.version, made.blockedBy], ['todo', 'none', null, 'human', 1, []]);
  await stream.wait('task', (x) => x.id === made.id);
  assert.strictEqual((await post('/tasks/delete', { id: made.id })).status, 200);
  await stream.wait('task-removed', (x) => x.id === made.id && x.project === pid);
  assert.strictEqual((await t.app().api('GET', `/tasks/get?id=${made.id}`)).status, 404);
});

test('dependencies block work, cycles are refused, finishing frees the dependents', async () => {
  const first = await create('first');
  const second = await create('second', { dependsOn: [first.id, first.id] });
  const third = await create('third', { dependsOn: [second.id] });
  assert.deepStrictEqual(second.dependsOn, [first.id]);
  assert.deepStrictEqual(second.blockedBy, [first.id]);

  let res = await post('/tasks/update', { id: first.id, dependsOn: [third.id] });
  assert.deepStrictEqual([res.status, res.json.cycle], [400, true]);
  res = await post('/tasks/update', { id: first.id, dependsOn: [first.id] });
  assert.deepStrictEqual([res.status, res.json.cycle], [400, true]);

  res = await agent(a, 'claim', { id: second.id });
  assert.deepStrictEqual([res.status, res.json.dependencies], [409, [first.id]]);
  for (const status of ['doing', 'review', 'done']) {
    res = await post('/tasks/update', { id: second.id, status });
    assert.deepStrictEqual([res.status, res.json.dependencies], [409, [first.id]], status);
  }
  // Assigned in advance: the assignee hears when its dependency is finished.
  await ok(post('/tasks/update', { id: second.id, assignee: b.id }));
  await ok(agent(a, 'claim', { id: first.id }));
  await ok(agent(a, 'done', { id: first.id, result: 'all good' }));
  assert.deepStrictEqual((await task(second.id)).blockedBy, []);
  const notes = await t.app().get(`/messages?ws=${b.id}`);
  const ready = notes.find((m) => m.kind === 'task' && m.from === a.id && m.body.includes(`ghostdev task claim ${second.id}`));
  assert.deepStrictEqual([ready.code, ready.params], ['task.ready', { task: second.id, title: 'second' }]);
  const assigned = notes.find((m) => m.code === 'task.assigned');
  assert.deepStrictEqual([assigned.from, assigned.params], ['human', { task: second.id, title: 'second' }]);
  await ok(agent(b, 'claim', { id: second.id }));
  // Deleting a dependency removes it from those that had it.
  await ok(post('/tasks/delete', { id: second.id }));
  assert.deepStrictEqual((await task(third.id)).dependsOn, []);
});

test('two agents cannot claim the same task, and stale edits are refused', async () => {
  const made = await create('contested');
  const results = await Promise.all([agent(a, 'claim', { id: made.id }), agent(b, 'claim', { id: made.id })]);
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [200, 409]);
  const lost = results.find((r) => r.status === 409).json;
  const winner = results.find((r) => r.status === 200).json;
  assert.strictEqual(lost.claimed, true);
  assert.strictEqual(lost.assignee, winner.assignee);
  const [mine, other] = winner.assignee === a.id ? [a, b] : [b, a];
  assert.strictEqual((await ok(agent(mine, 'claim', { id: made.id }))).version, winner.version, 'claiming again changes nothing');

  let res = await post('/tasks/update', { id: made.id, version: 1, title: 'stale' });
  assert.deepStrictEqual([res.status, res.json.conflict, res.json.task.version], [409, true, winner.version]);
  res = await ok(post('/tasks/update', { id: made.id, version: winner.version, title: 'fresh' }));
  assert.strictEqual(res.version, winner.version + 1);

  for (const path of ['done', 'release', 'block']) {
    res = await agent(other, path, { id: made.id, reason: 'x' });
    assert.deepStrictEqual([res.status, res.json.notAssignee], [403, true], path);
  }
  assert.strictEqual((await agent(mine, 'block', { id: made.id })).status, 400, 'a reason is required');
  res = await ok(agent(mine, 'block', { id: made.id, reason: 'need the API key' }));
  assert.deepStrictEqual([res.status, res.result], ['blocked', 'need the API key']);
  const blocked = await stream.wait('notice', (n) => n.title === 'Blocked: fresh' && n.workspaceId === mine.id);
  assert.deepStrictEqual([blocked.data.code, blocked.data.params], ['task.blocked', { task: made.id, title: 'fresh', reason: 'need the API key' }]);
  res = await ok(agent(mine, 'release', { id: made.id }));
  assert.deepStrictEqual([res.status, res.assignee], ['todo', null]);
  res = await agent(mine, 'done', { id: made.id });
  assert.deepStrictEqual([res.status, res.json.notClaimed], [409, true]);
  assert.strictEqual((await ok(post('/tasks/claim', { id: made.id, ws: other.id }))).assignee, other.id);
  const notes = await t.app().get(`/messages?ws=${other.id}`);
  const told = notes.find((m) => m.from === 'human' && m.body.includes(`Task ${made.id} "fresh" is now yours`));
  assert.deepStrictEqual([told.code, told.params], ['task.claimed', { task: made.id, title: 'fresh' }]);
  assert.strictEqual((await post('/tasks/claim', { id: made.id, ws: 'nope' })).status, 404);
  assert.strictEqual((await ok(post('/tasks/release', { id: made.id }))).assignee, null, 'the user may release any task');
  assert.strictEqual((await ok(post('/tasks/complete', { id: made.id }))).status, 'done');
  res = await agent(a, 'claim', { id: made.id });
  assert.deepStrictEqual([res.status, res.json.taskStatus], [409, 'done']);
});

test('a gated task waits in review until a human approves it', async () => {
  const made = await create('ship it', { gate: 'human' });
  await ok(agent(a, 'claim', { id: made.id }));
  let res = await post('/tasks/approve', { id: made.id });
  assert.deepStrictEqual([res.status, res.json.notReview], [409, true]);
  res = await post('/tasks/update', { id: made.id, status: 'done' });
  assert.deepStrictEqual([res.status, res.json.gate], [409, true]);

  res = await ok(agent(a, 'done', { id: made.id, result: 'deployed to staging' }));
  assert.strictEqual(res.status, 'review');
  const review = await stream.wait('notice', (n) => n.title === 'Review: ship it');
  assert.deepStrictEqual([review.data.code, review.data.params], ['task.review', { task: made.id, title: 'ship it', result: 'deployed to staging' }]);
  assert.strictEqual((await ok(t.agent(a, 'GET', '/agent/status'))).tasks.find((x) => x.id === made.id).status, 'review');
  res = await agent(a, 'done', { id: made.id });
  assert.deepStrictEqual([res.status, res.json.taskStatus], [409, 'review']);
  // There is no agent route to approve, and the token is no key to the user's one.
  assert.strictEqual((await agent(a, 'approve', { id: made.id })).status, 403);
  assert.strictEqual((await t.agent(a, 'POST', '/tasks/approve', { id: made.id })).status, 403);

  res = await ok(post('/tasks/approve', { id: made.id, reject: true, note: 'add a test' }));
  assert.strictEqual(res.status, 'doing');
  const back = (await t.app().get(`/messages?ws=${a.id}`)).find((m) => m.body.includes('was sent back: add a test'));
  assert.deepStrictEqual([back.code, back.params], ['task.rejected', { task: made.id, title: 'ship it', note: 'add a test' }]);
  await ok(agent(a, 'done', { id: made.id, result: 'test added' }));
  res = await ok(post('/tasks/approve', { id: made.id }));
  assert.strictEqual(res.status, 'done');
  const approved = (await t.app().get(`/messages?ws=${a.id}`)).find((m) => m.code === 'task.approved');
  assert.deepStrictEqual(approved.params, { task: made.id, title: 'ship it', note: '' });
  assert.ok(res.approvedAt > 0);
  res = await ok(post('/tasks/update', { id: made.id, status: 'todo' }));
  assert.strictEqual(res.approvedAt, null, 'reopening takes the approval back');
});

test('agents add tasks to their own project only', async () => {
  const made = await ok(agent(a, 'add', { title: 'found a bug', body: 'in the parser', gate: 'human' }));
  assert.deepStrictEqual([made.createdBy, made.project, made.gate, made.assignee], [a.id, pid, 'human', null]);
  assert.strictEqual((await agent(a, 'add', { title: '' })).status, 400);

  const project = await t.addProject('other');
  const foreign = await ok(post('/tasks/create', { project: project.id, title: 'secret plan' }));
  const list = await ok(t.agent(a, 'GET', '/agent/tasks'));
  assert.ok(list.some((x) => x.id === made.id) && list.every((x) => x.project === pid));
  assert.strictEqual((await t.agent(a, 'GET', `/agent/tasks/get?id=${foreign.id}`)).status, 404);
  for (const path of ['claim', 'done', 'release', 'block']) assert.strictEqual((await agent(a, path, { id: foreign.id })).status, 404, path);
  assert.strictEqual((await agent(a, 'add', { title: 'x', dependsOn: [foreign.id] })).status, 400);
  assert.strictEqual((await post('/tasks/create', { project: project.id, title: 'x', assignee: a.id })).status, 404);
});

test('a workspace that is archived or deleted gives its tasks back', async () => {
  const c = await t.make('gamma');
  const doing = await create('half done');
  const finished = await create('already done');
  await ok(agent(c, 'claim', { id: doing.id }));
  await ok(agent(c, 'claim', { id: finished.id }));
  await ok(agent(c, 'done', { id: finished.id }));
  await ok(post('/workspaces/archive', { id: c.id }));
  await waitFor(async () => (await task(doing.id)).assignee === null);
  assert.strictEqual((await task(doing.id)).status, 'todo');
  assert.strictEqual((await task(finished.id)).assignee, c.id, 'history keeps who did it');
  const res = await post('/tasks/claim', { id: doing.id, ws: c.id });
  assert.deepStrictEqual([res.status, res.json.archived], [409, true]);
});

test('the board and the tokens survive a restart; removing a project empties it', async () => {
  const made = await create('persist me', { gate: 'human' });
  await ok(agent(a, 'claim', { id: made.id }));
  await t.restart();
  const again = await task(made.id);
  assert.deepStrictEqual([again.status, again.assignee, again.gate], ['doing', a.id, 'human']);
  assert.strictEqual((await ok(t.agent(a, 'GET', '/agent/status'))).workspace.id, a.id);

  stream.close();
  stream = t.app().subscribe();
  await stream.wait('sessions');
  await ok(post('/projects/remove', { id: pid, force: true }));
  await stream.wait('task-removed', (x) => x.id === made.id);
  assert.deepStrictEqual(await t.app().get(`/tasks?project=${pid}`), []);
  assert.strictEqual((await t.agent(a, 'GET', '/agent/status')).status, 401, 'its workspace is gone');
});
