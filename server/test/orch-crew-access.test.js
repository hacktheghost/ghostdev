'use strict';
// Which sessions may coordinate without a permission prompt: what is in their Claude settings.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { createCrewBox, refusal } = require('./helpers/orch-crew');
const { FAKE_AGENT } = require('./helpers/orch-harness');

const rules = (commands) => commands.flatMap((c) => [`Bash(ghostdev ${c})`, `Bash(ghostdev ${c}:*)`]);
// The same as tools of ghostdev's MCP server: free only where the command is.
const TOOLS = (names) => names.map((n) => `mcp__ghostdev__${n}`);
// What every session may do (reading), and what crew members may do on top of it.
const READING = rules(['status', 'peers', 'inbox', 'task list', 'task show', 'checks', 'machine status', 'artifact list', 'artifact show', 'artifact comments', 'files wait', 'files list', 'db list', 'db schema',
  // Only file something for the user to accept, or read what ghostdev offers.
  'help', 'capabilities', 'crew templates', 'crew proposals', 'crew propose', 'company propose']).concat('Bash(ghostdev crew)', 'Bash(ghostdev crew --json)', TOOLS(['ghostdev_help', 'crew_propose', 'crew_templates', 'crew_proposals', 'company_propose', 'status', 'list_agents', 'read_messages',
  'wait_for_file', 'list_files', 'page_comments', 'task_list', 'checks_list', 'check_result', 'machine_status', 'db_list', 'db_schema', 'crew_status']));
const CREW = rules(['delegate', 'spawn', 'report', 'crew say', 'crew release', 'task block', 'check', 'msg send']).concat(TOOLS(['ask_user', 'send_message', 'task_block', 'check_run', 'delegate', 'spawn_helper', 'report', 'crew_say', 'crew_release']));

let t;
const ok = (promise) => t.ok(promise);
const allow = async (session) => JSON.parse(fs.readFileSync((await t.box.fakeReport(session)).settings, 'utf8')).permissions.allow;
const same = (list, expected) => assert.deepStrictEqual([...list].sort(), [...expected].sort());

test.before(async () => {
  t = await createCrewBox('gdcac-', { GHOSTDEV_DELIVERY: 'off' });
  await ok(t.post('/agents/save', {
    id: 'hooked', name: 'Hooked', command: process.execPath, args: [FAKE_AGENT, '--agent'], promptArg: 'positional', detect: 'claude-hooks'
  }));
});
test.after(() => t.cleanup());

const hooked = () => ({ lead: { agent: 'hooked' }, builder: { agent: 'hooked' }, tester: { agent: 'hooked' } });
const terminal = async (id) => {
  const before = (await t.ws(id)).sessions;
  await ok(t.post('/workspaces/terminal', { id, agent: 'hooked' }));
  const after = (await t.ws(id)).sessions;
  return after.find((s) => !before.includes(s));
};

test('by default every mission member may coordinate; other sessions may only read', async () => {
  const crew = await t.squad({}, hooked());
  assert.strictEqual(crew.autoAllowCrewCommands, true);
  const { mission, lead } = await t.assign(crew);
  same(await allow(lead.session), READING.concat(CREW));
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  same(await allow(builder.session), READING.concat(CREW));
  const spawned = await ok(t.agent(builder, 'POST', '/agent/crew/spawn', { brief: 'a helper piece' }));
  same(await allow((await t.who(spawned.ws)).session), READING.concat(CREW));

  const plain = await t.make('plain', { agent: 'hooked' });
  same(await allow(plain.session), READING);

  // Nothing broad, nothing that could carry a second command, nothing that changes the board at will.
  const added = (await allow(lead.session)).filter((r) => !READING.includes(r));
  for (const rule of added.filter((r) => !r.startsWith('mcp__'))) {
    assert.match(rule, /^Bash\(ghostdev (delegate|spawn|report|crew say|crew release|task block|check|checks|msg send)(:\*)?\)$/);
  }

  // A mission that is over gives nothing to a session started afterwards.
  await ok(t.report(builder, 'done', { force: true, uncommitted: true }));
  await ok(t.report(lead, 'finished', { force: true }));
  assert.strictEqual((await t.mission(mission.id)).status, 'done');
  same(await allow(await terminal(lead.id)), READING);
});

test('autoAllowCrewCommands false leaves every command to the permission mode', async () => {
  const crew = await t.squad({ autoAllowCrewCommands: false }, hooked());
  assert.strictEqual(crew.autoAllowCrewCommands, false);
  const { lead } = await t.assign(crew);
  same(await allow(lead.session), READING);
  const builder = (await t.hand(lead, 'builder', 'a piece')).who;
  same(await allow(builder.session), READING);

  // Turning it on counts for sessions started from then on.
  const on = await ok(t.post('/crews/update', { id: crew.id, autoAllowCrewCommands: true }));
  assert.strictEqual(on.autoAllowCrewCommands, true);
  same(await allow(builder.session), READING);
  same(await allow(await terminal(lead.id)), READING.concat(CREW));
  // Another change leaves the setting as it is.
  await ok(t.post('/crews/update', { id: crew.id, autoAllowCrewCommands: false }));
  assert.strictEqual((await ok(t.post('/crews/update', { id: crew.id, name: 'Renamed' }))).autoAllowCrewCommands, false);
  refusal(await t.post('/crews/update', { id: crew.id, autoAllowCrewCommands: 'yes' }), 400, 'crew.boolean');
});
