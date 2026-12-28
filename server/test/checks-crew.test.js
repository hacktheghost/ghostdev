'use strict';
// Checks and crews: `ghostdev report` finishes a task only when the required checks pass.
const test = require('node:test');
const assert = require('node:assert');
const { createCrewBox, waitFor } = require('./helpers/orch-crew');

let t;
test.before(async () => { t = await createCrewBox('gdchc-', { GHOSTDEV_CHECK_DEBOUNCE_MS: '150' }); });
test.after(() => t.cleanup());

const runs = (ws) => t.get(`/checks/runs?ws=${ws}`);

test('a report is refused while a required check fails, and accepted once it passes', async () => {
  const crew = await t.squad();
  const { mission, lead } = await t.assign(crew);
  const { who: builder } = await t.hand(lead, 'builder', 'write the greeting');
  await t.ok(t.post('/checks/save', { project: t.project.id, name: 'greeting', command: 'test -f hello.js', when: 'beforeDone', required: true }));

  const refused = await t.report(builder, 'done');
  assert.deepStrictEqual([refused.status, refused.json.code, refused.json.blockedByChecks], [409, 'check.blocking', true], refused.text);
  await waitFor(async () => (await runs(builder.id)).some((r) => r.status === 'failed'), { what: 'failing run' });
  t.commit(builder, 'hello.js', 'console.log("hi");\n');
  const stale = await t.report(builder, 'done');
  assert.deepStrictEqual(stale.json.checks.map((c) => c.why), ['started']);
  await waitFor(async () => (await runs(builder.id))[0].status === 'passed', { what: 'passing run' });
  const done = await t.ok(t.report(builder, 'done'));
  assert.strictEqual(done.task.status, 'done');
  const activity = await t.activity(mission.id);
  assert.ok(activity.some((e) => e.type === 'refused' && e.reason === 'check.blocking'), 'the refusal is part of the mission');
  assert.ok(activity.some((e) => e.type === 'check' && e.state === 'passed'));
});
