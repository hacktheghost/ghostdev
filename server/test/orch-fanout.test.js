'use strict';
// Fan-out: several agents on one prompt, compared, one picked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');

let t, pid, stream, group;
const post = (path, body) => t.app().post(path, body);
const ok = (promise) => t.ok(promise);
const variants = [{ agent: 'fake' }, { agent: 'fake', model: 'm2' }];
const fan = (fields) => post('/fanout/create', Object.assign({ project: pid, prompt: 'add a health check', variants }, fields));
const detail = (id) => ok(t.app().api('GET', `/fanout/get?id=${id}`));
const ready = (g) => Promise.all(g.members.map((m) => t.app().status(m.ws, 'ready')));

test.before(async () => {
  t = await createProjectBox('gdorf-', { GHOSTDEV_DELIVERY: 'off' });
  pid = t.project.id;
  stream = t.app().subscribe();
  await stream.wait('sessions');
});
test.after(async () => {
  stream.close();
  await t.cleanup();
});

test('a bad request creates nothing', async () => {
  const bad = [
    [{ project: 'nope' }, 404], [{ prompt: '' }, 400], [{ prompt: 'x'.repeat(70000) }, 400], [{ variants: [variants[0]] }, 400],
    [{ variants: Array(9).fill(variants[0]) }, 400], [{ variants: 'fake' }, 400], [{ variants: [{ agent: 'fake' }, {}] }, 400],
    [{ variants: [{ agent: 'fake' }, { agent: 'nope' }] }, 400], [{ variants: [{ agent: 'fake' }, { agent: 'shell' }] }, 400],
    [{ variants: [{ agent: 'fake' }, { agent: 'fake', model: 'bad model!' }] }, 400], [{ permission: 'all' }, 400],
    [{ base: 'no-such-branch' }, 400], [{ name: 'x'.repeat(61) }, 400]
  ];
  for (const [fields, status] of bad) assert.strictEqual((await fan(fields)).status, status, JSON.stringify(fields).slice(0, 60));
  assert.deepStrictEqual(await t.app().get('/workspaces'), []);
  assert.deepStrictEqual(await t.app().get('/fanout'), []);
});

test('one workspace per variant, same prompt and base, tagged with the group', async () => {
  group = await ok(fan({ name: 'health', permission: 'auto', variants: variants.concat({ agent: 'fake', permission: 'yolo' }) }));
  assert.deepStrictEqual([group.project, group.name, group.base, group.winner, group.members.length], [pid, 'health', 'main', null, 3]);
  await stream.wait('fanout', (g) => g.id === group.id);
  await ready(group);
  const list = await t.app().get('/workspaces');
  const members = group.members.map((m) => list.find((w) => w.id === m.ws));
  assert.ok(members.every((w) => w.groupId === group.id && w.base === 'main'));
  assert.strictEqual(new Set(members.map((w) => w.branch)).size, 3);
  assert.deepStrictEqual(members.map((w) => w.name), ['health 1 fake', 'health 2 fake', 'health 3 fake']);
  const reports = await Promise.all(members.map((w) => t.box.fakeReport(w.sessions[0])));
  assert.deepStrictEqual(reports.map((r) => [r.prompt, r.mode, r.model]),
    [['add a health check', 'auto', null], ['add a health check', 'auto', 'm2'], ['add a health check', 'yolo', null]]);
  assert.strictEqual((await t.app().get('/fanout'))[0].id, group.id);
  assert.deepStrictEqual(await t.app().get(`/fanout?project=nope`), []);
});

test('a group cannot be picked or dissolved while it is being created', async () => {
  const making = fan({ name: 'slow', variants: Array(6).fill({ agent: 'fake' }) });
  const half = await waitFor(async () => (await t.app().get('/fanout')).find((g) => g.name === 'slow' && g.members.length), { interval: 2, what: 'a member' });
  const [picked, removed] = await Promise.all([post('/fanout/pick', { id: half.id, ws: half.members[0].ws }), post('/fanout/remove', { id: half.id })]);
  const made = await ok(making);
  for (const res of [picked, removed]) assert.deepStrictEqual([res.status, res.json.creating], [409, true]);
  await ready(made);
  await ok(post('/fanout/remove', { id: made.id }));
  for (const m of made.members) await ok(post('/workspaces/delete', { id: m.ws, force: true, deleteBranch: true }));
});

test('the comparison view shows what each member is doing and has changed', async () => {
  const first = await t.app().workspace(group.members[0].ws);
  fs.writeFileSync(`${first.path}/health.js`, 'module.exports = 1;\n');
  const view = await waitFor(async () => {
    const v = await detail(group.id);
    return v.members.every((m) => m.state === 'input') && v.members[0].git && v.members[0].git.changed === 1 && v;
  }, { timeout: 30000, what: 'idle members with stats' });
  assert.ok(view.members.every((m) => m.workspace.status === 'ready' && m.step === null && m.winner === false));
  assert.strictEqual((await t.app().api('GET', '/fanout/get?id=nope')).status, 404);
});

test('picking a winner archives the others and keeps their work', async () => {
  const [a, b, c] = group.members.map((m) => m.ws);
  let res = await post('/fanout/pick', { id: 'nope', ws: a });
  assert.strictEqual(res.status, 404);
  res = await post('/fanout/pick', { id: group.id, ws: 'nope' });
  assert.deepStrictEqual([res.status, res.json.member], [404, false]);

  const loser = await t.app().workspace(a);
  const picks = await Promise.all([post('/fanout/pick', { id: group.id, ws: b }), post('/fanout/pick', { id: group.id, ws: c })]);
  assert.deepStrictEqual(picks.map((p) => p.status), [200, 409]);
  assert.deepStrictEqual([picks[1].json.picked, picks[1].json.winner], [true, b]);
  assert.strictEqual(picks[0].json.winner, b);
  assert.deepStrictEqual(picks[0].json.archived.sort(), [a, c].sort());
  assert.deepStrictEqual(picks[0].json.failed, []);
  await stream.wait('fanout', (g) => g.id === group.id && g.winner === b);
  assert.strictEqual((await t.app().workspace(a)).status, 'archived');
  assert.strictEqual((await t.app().workspace(b)).status, 'ready');
  assert.ok(fs.existsSync(`${loser.path}/health.js`), 'the uncommitted work of a loser is still there');
  assert.ok(t.box.git(`${t.box.root}/demo`, 'branch', '--list').includes(loser.branch));
  // Deleting it goes through the usual guard.
  res = await post('/workspaces/delete', { id: a });
  assert.deepStrictEqual([res.status, res.json.dirty], [409, true]);
  await ok(post('/workspaces/delete', { id: a, force: true }));
  await waitFor(async () => (await detail(group.id)).members.length === 2);
});

test('groups survive a restart, and can be dissolved', async () => {
  await t.restart({ GHOSTDEV_DELIVERY: 'off' });
  stream.close();
  stream = t.app().subscribe();
  await stream.wait('sessions');
  const view = await detail(group.id);
  assert.strictEqual(view.winner, group.members[1].ws);
  assert.deepStrictEqual(view.members.map((m) => [m.ws, m.winner]), [[group.members[1].ws, true], [group.members[2].ws, false]]);
  const res = await post('/fanout/remove', { id: 'nope' });
  assert.strictEqual(res.status, 404);
  await ok(post('/fanout/remove', { id: group.id }));
  await stream.wait('fanout-removed', (x) => x.id === group.id);
  assert.deepStrictEqual(await t.app().get('/fanout'), []);
  const left = await t.app().get('/workspaces');
  assert.strictEqual(left.length, 2, 'the workspaces stay');
  assert.ok(left.every((w) => w.groupId === null));
});

test('a group goes when its last workspace or its project does', async () => {
  const one = await ok(fan({ name: 'one' }));
  await ready(one);
  for (const m of one.members) await ok(post('/workspaces/delete', { id: m.ws, force: true, deleteBranch: true }));
  await stream.wait('fanout-removed', (x) => x.id === one.id);

  const two = await ok(fan({ name: 'two' }));
  await ready(two);
  await ok(post('/projects/remove', { id: pid, force: true }));
  await stream.wait('fanout-removed', (x) => x.id === two.id);
  assert.deepStrictEqual(await t.app().get('/fanout'), []);
});
