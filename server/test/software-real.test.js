'use strict';
// The real thing, only on a throwaway machine of CI: PowerShell 7, Git and one agent downloaded
// from their makers, installed into a temporary folder, started and removed. Never by the ordinary
// suite, and never on somebody's computer: it needs CI=true and GHOSTDEV_REAL_SOFTWARE=1.
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { WIN } = require('./helpers/platform');

const skip = process.env.CI === 'true' && process.env.GHOSTDEV_REAL_SOFTWARE === '1' ? false : 'only in CI, where it is asked for';

test('real programs, from their makers to a first answer', { skip, timeout: 900000 }, async (t) => {
  const h = createHarness('gdreal-');
  const app = await h.boot({ GHOSTDEV_AGENT_UPDATES: 'on' });
  t.after(async () => { await app.close(); await h.cleanup(); });
  const item = async (id) => (await app.get('/software?refresh=1')).items.find((i) => i.id === id);
  for (const id of [...(WIN ? ['pwsh', 'git'] : []), 'pi', 'antigravity']) {
    await t.test(id, { timeout: 420000 }, async () => {
      const plan = await app.get(`/software/plan?id=${id}`);
      console.log(`${id}: ${plan.method} from ${plan.from}, ${plan.version}, ${Math.round((plan.size || 0) / 1e6)} MB`);
      const r = await app.post('/software/install', { id, method: 'managed' });
      assert.strictEqual(r.status, 200, r.text);
      const job = await waitFor(async () => { const j = (await app.get('/software')).jobs.find((x) => x.id === id); return ['done', 'failed', 'cancelled'].includes(j.state) && j; }, { timeout: 400000, interval: 1000, what: id });
      for (const f of job.facts) console.log(`  ${f.kind}: ${f.text || f.url} ${f.sha256 || f.sha512 || ''}`);
      assert.strictEqual(job.state, 'done', JSON.stringify({ cause: job.cause, params: job.params, detail: job.detail, output: job.output.slice(-3000) }, null, 2));
      const now = await item(id);
      console.log(`  ${now.version} at ${now.path}, by ${now.by}`);
      assert.deepStrictEqual([now.available, now.version, now.by, now.problem], [true, plan.version, 'ghostdev', null]);
      if (id === 'git' || id === 'pwsh') assert.match(execFileSync(now.path, ['--version'], { encoding: 'utf8', shell: /\.cmd$/i.test(now.path) }), /\d+\.\d+/);
    });
  }
  if (WIN) {
    const { shell, git } = await app.get('/setup?refresh=1');
    console.log(JSON.stringify({ shell, git }, null, 2));
    const mine = shell.shells.find((s) => s.id === 'pwsh');
    assert.deepStrictEqual([mine.by, mine.recommended, git.ok], ['ghostdev', true, true]);
  }
  for (const id of [...(WIN ? ['pwsh', 'git'] : []), 'pi', 'antigravity']) assert.strictEqual((await app.post('/software/remove', { id })).status, 200, id);
});
