'use strict';
// Automations against the real server: real workspaces, git worktrees, tmux and the fake agent.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');

const box = createHarness('gdaute-');
test.after(box.cleanup);

test('run, event trigger without chains, limits, and a missed schedule after a restart', async () => {
  let app = await box.boot();
  const dir = box.repo('demo');
  const project = (await app.post('/projects/add', { path: 'demo' })).json;
  assert.ok(project.id, JSON.stringify(project));
  const save = async (body) => {
    const r = await app.post('/automations/save', Object.assign({ project: project.id, agent: 'fake', prompt: 'hello from an automation' }, body));
    assert.strictEqual(r.status, 200, r.text);
    return r.json;
  };
  const runs = async (a) => app.get(`/automations/runs?id=${a.id}`);
  const stream = app.subscribe();
  await stream.wait('sessions');

  const nightly = await save({ name: 'Nightly check', trigger: { type: 'schedule', cron: '0 3 * * *' }, permission: 'manual' });
  const review = await save({
    name: 'Review', prompt: 'review it', trigger: { type: 'event', on: 'workspace-ready' }, limits: { maxConcurrent: 3 }
  });

  const run = (await app.post('/automations/run', { id: nightly.id })).json;
  assert.strictEqual(run.status, 'started', run.reason);
  const ws = await app.status(run.workspace, 'ready');
  assert.match(ws.name, /^Nightly check \d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.match(ws.branch, /^nightly-check-/);
  assert.strictEqual(ws.kind, 'worktree');
  assert.ok(ws.path.includes('worktrees') && !ws.path.startsWith(dir));
  const report = await box.fakeReport(ws.sessions[0]);
  assert.strictEqual(report.prompt, 'hello from an automation');
  assert.strictEqual(report.mode, 'manual');
  await stream.wait('automation-run', (r) => r.id === run.id);

  // Its own workspace becoming ready does not start the event automation.
  await new Promise((r) => setTimeout(r, 1000));
  assert.deepStrictEqual(await runs(review), []);

  // A user's workspace does, once; the workspace that starts does not chain.
  const mine = (await app.post('/workspaces/create', { projectId: project.id, name: 'by hand', agent: 'fake' })).json;
  await app.status(mine.id, 'ready');
  const [triggered] = await waitFor(async () => { const r = await runs(review); return r.length && r; }, { what: 'event run' });
  assert.strictEqual(triggered.status, 'started');
  await app.status(triggered.workspace, 'ready');
  await new Promise((r) => setTimeout(r, 1000));
  assert.strictEqual((await runs(review)).length, 1);
  assert.strictEqual((await app.get('/workspaces')).length, 3);

  // The first run still counts while its agent is young: a limit, with a notice.
  const again = (await app.post('/automations/run', { id: nightly.id })).json;
  assert.deepStrictEqual([again.status, again.reason], ['skipped', 'concurrency limit reached (1 still working)']);
  const notice = await stream.wait('notice', (n) => n.title === 'Nightly check' && n.level === 'attention');
  assert.match(notice.data.body, /^Automation run skipped/);
  stream.close();

  // Stop, pretend the schedule came due 10 minutes ago, start again.
  await app.close();
  const file = P.join(box.tmp, 'state', 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stored = state.data['mod:automations:automations'];
  assert.strictEqual(stored[nightly.id].lastRun.id, again.id);
  stored[nightly.id].nextRun = Date.now() - 10 * 60000;
  stored[nightly.id].trigger = { type: 'interval', minutes: 600 };
  stored[nightly.id].limits.maxConcurrent = 3;
  stored[review.id].trigger = { type: 'interval', minutes: 600 };
  stored[review.id].nextRun = Date.now() - 5 * 3600000;
  fs.writeFileSync(file, JSON.stringify(state));

  app = await box.boot();
  const missed = await waitFor(async () => (await runs(nightly)).find((r) => r.trigger === 'interval'), { what: 'the missed run' });
  assert.strictEqual(missed.status, 'started', missed.reason);
  await app.status(missed.workspace, 'ready');
  const [skipped] = await waitFor(async () => { const r = await runs(review); return r.length === 2 && r; }, { what: 'the skipped run' });
  assert.deepStrictEqual([skipped.status, skipped.workspace], ['skipped', null]);
  assert.match(skipped.reason, /^missed: due /);
  assert.ok((await app.get('/automations')).every((a) => a.nextRun > Date.now()));
  await app.close();
});
