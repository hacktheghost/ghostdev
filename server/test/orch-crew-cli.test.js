'use strict';
// Crew and check commands of the `ghostdev` CLI, and what an agent's hooks say about it.
const test = require('node:test');
const assert = require('node:assert');
const P = require('path');
const { spawn } = require('child_process');
const { createCrewBox, waitFor } = require('./helpers/orch-crew');
const { createPresence } = require('../modules/orchestration/presence');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
let t;
const ok = (promise) => t.ok(promise);

test.before(async () => { t = await createCrewBox('gdccl-', { GHOSTDEV_DELIVERY: 'off' }); });
test.after(() => t.cleanup());

// Run the CLI as the agent in `who`: -> { code, stdout, stderr, json }.
function cli(who, args, input) {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, GHOSTDEV_URL: `http://127.0.0.1:${t.app().port}`, GHOSTDEV_WS: who.id, GHOSTDEV_TOKEN: who.token };
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout || stderr); } catch (e) { /* text */ }
      resolve({ code, stdout, stderr, json });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
const run = async (who, args, input) => {
  const out = await cli(who, args, input);
  assert.strictEqual(out.code, 0, `${args.join(' ')}: ${out.stderr}`);
  return out;
};

test('crew release: who is idle, who was released, and what is refused', async () => {
  const crew = await t.squad();
  const { mission, lead } = await t.assign(crew);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  let out = await cli(lead, ['crew', 'release', 'builder']);
  assert.strictEqual(out.code, 5);
  assert.match(out.stderr, /builder has unfinished work\. --force releases it anyway/);
  assert.strictEqual((await cli(lead, ['crew', 'release'])).code, 2);
  assert.strictEqual((await cli(lead, ['crew', 'release', 'builder', '--all'])).code, 2);
  assert.strictEqual((await cli(builder, ['crew', 'release', '--all'])).code, 5);
  await ok(t.report(builder, 'done', { uncommitted: true }));
  await waitFor(async () => (await t.row(mission.id, 'builder')).releaseAt, { what: 'idle' });
  assert.match((await run(lead, ['crew'])).stdout, /builder \(builder\) {2}[^\n]*, idle for less than a minute, released in \d+ min/);
  out = await run(lead, ['crew', 'release', '--finished']);
  assert.match(out.stdout, new RegExp(`released builder \\(branch ${builder.branch} stays\\)`));
  assert.match((await run(lead, ['crew'])).stdout, /builder \(builder\) {2}released less than a minute ago \(delegate to it to wake it\)/);
  assert.match((await run(lead, ['crew', 'release', '--all'])).stdout, /nobody was released/);
});

test('crew, delegate, spawn, say and report, from the lead to the finished mission', async () => {
  const crew = await t.squad();
  const { mission, lead } = await t.assign(crew);
  let out = await run(lead, ['crew']);
  assert.match(out.stdout, new RegExp(`^mission ${mission.id}  Add a greeting  \\(planning\\)`));
  assert.match(out.stdout, /you: lead \(lead\), lead; delegate: yes, spawn: yes/);
  assert.match(out.stdout, /limits: 1\/6 agents at work, 0\/8 started, you are at depth 0\/2/);
  assert.match(out.stdout, /builder \(builder\) {2}not started/);
  assert.match((await run(lead, ['status'])).stdout, new RegExp(`crew mission ${mission.id} "Add a greeting" \\(planning\\): you are lead, the lead`));

  t.commit(lead, 'base.txt');
  out = await run(lead, ['delegate', 'builder', 'Write the greeting.', '--title', 'Greeting']);
  assert.match(out.stdout, /^task \w+ "Greeting": given to builder \(branch /);
  assert.match(out.stdout, /do not wait or poll/);
  const first = await run(lead, ['delegate', 'tester', '-', '--json'], 'Check it,\nfrom stdin.\n');
  assert.strictEqual(first.json.state, 'open');
  const builder = await t.who((await t.row(mission.id, 'builder')).ws);
  const tester = await t.who((await t.row(mission.id, 'tester')).ws);
  out = await run(lead, ['delegate', 'builder', 'Document it.', '--depends', first.json.task.id, '--from-base']);
  assert.match(out.stdout, new RegExp(`queued for builder: it starts when ${first.json.task.id} is done`));
  assert.match((await run(lead, ['crew'])).stdout, /you are waiting for:\n {2}task \w+ from builder \(open\): Greeting/);

  out = await run(builder, ['spawn', 'Look up the greeting of the day.']);
  assert.match(out.stdout, /given to builder-helper1/);
  const helper = await t.who((await t.row(mission.id, 'builder-helper1')).ws);
  assert.match((await run(tester, ['crew', 'say', 'tests live in test/'])).stdout, /sent to 3 crew member/);
  assert.match((await run(helper, ['inbox', '--peek'])).stdout, /tests live in test\//);

  // Refusals: what to do instead, with the exit status to branch on.
  let refused = await cli(lead, ['delegate', 'nobody', 'x']);
  assert.deepStrictEqual([refused.code, /The crew: builder \(Builder\), tester \(Tester\)/.test(refused.stderr)], [4, true], refused.stderr);
  refused = await cli(tester, ['spawn', 'x']);
  assert.deepStrictEqual([refused.code, /not allowed to start helpers/.test(refused.stderr)], [5, true], refused.stderr);
  refused = await cli(lead, ['report', 'done', '--json']);
  assert.deepStrictEqual([refused.code, refused.json.code], [5, 'crew.openDelegations']);
  refused = await cli(lead, ['delegate', 'builder', '']);
  assert.strictEqual(refused.code, 2, refused.stderr);
  assert.strictEqual((await cli(lead, ['delegate'])).code, 2);
  assert.strictEqual((await cli(lead, ['report'])).code, 2);
  t.commit(helper, 'h.txt');
  assert.match((await run(helper, ['report', 'hello'])).stdout, /reported task \w+ "Look up the greeting of the day\." to builder/);

  require('fs').writeFileSync(P.join(tester.path, 'scratch.log'), 'x');
  refused = await cli(tester, ['report', 'checked']);
  assert.deepStrictEqual([refused.code, /commit them and report again/.test(refused.stderr)], [5, true], refused.stderr);
  await run(tester, ['report', 'checked', '--uncommitted']);
  // What waited for the tester now reaches the builder, with the branch to merge.
  await waitFor(async () => (await t.row(mission.id, 'builder')).tasks.length === 2, { what: 'queued task' });
  const note = await t.message(builder, 'crew.task');
  assert.match(note.body, new RegExp(`git merge ${tester.branch} first`));
  t.commit(builder, 'g.txt');
  out = await run(builder, ['report', 'greeting written']);
  assert.match(out.stdout, /to lead\nyou still have: /);
  await run(builder, ['report', '-'], 'documented');
  assert.match((await run(lead, ['report', 'all of it is there'])).stdout, /to the user\nthe mission is complete/);
  assert.strictEqual((await t.mission(mission.id)).status, 'done');
});

test('--force and the usage text', async () => {
  const crew = await t.squad();
  const { lead } = await t.assign(crew);
  await run(lead, ['delegate', 'builder', 'never mind']);
  assert.match((await run(lead, ['report', 'did it myself', '--force'])).stdout, /the mission is complete/);
  const help = (await run(lead, ['--help'])).stdout;
  for (const word of ['crew', 'crew say', 'delegate <member|role>', 'spawn <BRIEF>', 'report <TEXT>', 'checks [NAME]', 'check [NAME]']) {
    assert.ok(help.includes(word), word);
  }
  const outside = await t.make('outsider');
  assert.strictEqual((await cli(outside, ['crew'])).code, 5);
  assert.strictEqual((await cli(outside, ['wait'])).code, 2);
});

test('check and checks', async () => {
  const who = await t.make('checked');
  who.path = (await t.ws(who.id)).path;
  assert.match((await run(who, ['checks'])).stdout, /this project has no checks/);
  await ok(t.post('/checks/save', { project: t.project.id, name: 'unit tests', command: 'echo looking; test -f passes', required: true }));
  assert.match((await run(who, ['checks'])).stdout, /unit tests {2}never run {2}\[required to finish a task\]/);
  let out = await cli(who, ['check', 'unit', 'tests']);
  assert.strictEqual(out.code, 5, out.stdout + out.stderr);
  assert.match(out.stdout, /unit tests: failed \(exit 1\)[\s\S]*looking/);
  t.commit(who, 'passes');
  out = await run(who, ['check']);
  assert.match(out.stdout, /unit tests: passed \(exit 0\)/);
  assert.match((await run(who, ['checks', 'unit tests'])).stdout, /unit tests: passed/);
  assert.strictEqual((await run(who, ['check', '--json'])).json.runs[0].status, 'passed');
  assert.strictEqual((await cli(who, ['check', 'nope'])).code, 4);
  assert.strictEqual((await cli(who, ['check', '--timeout', 'soon'])).code, 2);
});

test('presence: states and the tool in use come from the hooks, and only from them', async () => {
  const session = { name: 's1', workspaceId: 'w1', agent: 'claude', state: 'busy', source: 'hooks', detail: '', background: 0, activity: 100 };
  let alive = [{ session: 's1', workspaceId: 'w1' }], hook = null;
  const logged = [];
  const app = {
    workspaces: { get: () => ({ id: 'w1', status: 'ready' }) },
    sessions: { list: async () => [Object.assign({}, session)], running: async () => alive },
    hooks: { on: (fn) => { hook = fn; } }
  };
  const presence = createPresence({
    app, tracked: () => new Set(['w1']), changed: () => {},
    logState: (ws, facts) => logged.push(facts.state), logTool: (ws, tool) => logged.push(`tool ${tool.name} ${tool.summary}`)
  });
  const now = async (fields) => {
    Object.assign(session, fields);
    await presence.refresh();
    return presence.of('w1');
  };
  assert.deepStrictEqual([presence.of('w1').state, presence.of('w1').toolSource], [null, null], 'nothing observed yet');
  hook({ session: 's1', workspaceId: 'w1' }, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } });
  let facts = await now({});
  assert.deepStrictEqual([facts.state, facts.stateSource, facts.toolSource, facts.tool.name, facts.lastActivitySource], ['busy', 'hooks', 'hooks', 'Bash', 'hooks']);
  assert.match(facts.tool.summary, /npm test/);
  hook({ session: 's1', workspaceId: 'w1' }, { hook_event_name: 'PostToolUse', tool_name: 'Bash' });
  assert.strictEqual(presence.of('w1').tool, null);
  assert.strictEqual((await now({ state: 'perms' })).state, 'permission');
  assert.strictEqual((await now({ state: 'input' })).state, 'waiting');
  facts = await now({ state: 'input', background: 2 });
  assert.deepStrictEqual([facts.state, facts.background], ['background', 2]);
  facts = await now({ state: 'input', source: 'activity', background: 0 });
  assert.deepStrictEqual([facts.state, facts.background], ['quiet', null]);
  assert.strictEqual((await now({ state: 'error', source: 'screen' })).state, 'error');
  alive = [];
  facts = await now({ state: 'shell' });
  assert.deepStrictEqual([facts.state, facts.stateSource, facts.agentRunning, facts.tool, facts.toolSource], ['ended', 'process', false, null, null]);
  presence.stop();
  assert.ok(logged.includes('permission') && logged.includes('waiting') && logged.some((x) => x.startsWith('tool Bash')), logged.join());
  await waitFor(() => true);
});
