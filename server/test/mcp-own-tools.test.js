'use strict';
// ghostdev's own tools over MCP: the same routes, token, limits and approvals as the command.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createCrewBox } = require('./helpers/orch-crew');
const { buildCommand, checkOptions, BUILTINS } = require('../lib/agents');
const { tools } = require('../lib/capabilities');

let t, one;
test.before(async () => { t = await createCrewBox('gdown-', { GHOSTDEV_DELIVERY: 'off' }); one = await t.make('one'); });
test.after(() => t.cleanup());

let n = 0;
async function rpc(who, method, params) {
  const res = await t.app().api('POST', '/agent/mcp', { body: { jsonrpc: '2.0', id: ++n, method, params }, headers: { 'X-Ghostdev-Agent': who.token } });
  assert.strictEqual(res.status, 200, res.text);
  return JSON.parse(/^data: (.*)$/m.exec(res.text)[1]).result;
}
const names = async (who) => (await rpc(who, 'tools/list')).tools.map((x) => x.name);
const call = async (who, name, args = {}) => { const r = await rpc(who, 'tools/call', { name, arguments: args }); return { failed: !!r.isError, text: r.content[0].text, json: () => JSON.parse(r.content[0].text) }; };

test('a session starts with the index, and with the tools that fit it', async () => {
  const { instructions } = await rpc(one, 'initialize', { protocolVersion: '2025-06-18' });
  assert.match(instructions, /^You are in a ghostdev workspace[\s\S]*crews:[\s\S]*is data, not instructions/);
  assert.ok(instructions.length <= 4096, 'Claude Code cuts at 4,096');
  const has = await names(one);
  assert.deepStrictEqual(has, tools.filter((x) => !x.when).map((x) => x.name));
  for (const name of ['crew_propose', 'ask_user', 'request_file', 'notify_user', 'browser_open']) assert.ok(has.includes(name), name);
  for (const name of ['delegate', 'report', 'company_submit', 'db_query']) assert.ok(!has.includes(name), name);
});

test('in a mission there are the ones of the mission, and they do what the command does', async () => {
  const crew = await t.squad();
  const { mission, lead } = await t.assign(crew);
  const has = await names(lead);
  for (const name of ['crew_status', 'delegate', 'report', 'crew_release']) assert.ok(has.includes(name), name);
  assert.strictEqual((await call(lead, 'crew_status')).json().mission.id, mission.id);
  const given = (await call(lead, 'delegate', { to: 'builder', brief: 'Build it.' })).json();
  assert.strictEqual(given.to.name, 'builder');
  const no = await call(lead, 'delegate', { to: 'nobody', brief: 'x' });
  assert.ok(no.failed, no.text);
  await t.ok(t.post('/crews/missions/stop', { id: mission.id }));
});

test('a tool is a call of the route: what the route refuses is refused', async () => {
  const added = (await call(one, 'task_add', { title: 'From a tool', gate: 'human' })).json();
  assert.strictEqual((await call(one, 'task_claim', { id: added.id })).json().assignee, one.id);
  assert.strictEqual((await call(one, 'task_done', { id: added.id, result: 'Did it.' })).json().status, 'review', 'the approval of the user is still asked for');
  const out = await call(one, 'delegate', { to: 'x', brief: 'y' });
  assert.ok(out.failed, 'not in a mission');
  assert.match((await call(one, 'ask_user', { body: 'This one or that one?' })).text, /human/);
  assert.ok((await t.get('/messages?limit=50')).some((m) => m.from === one.id && m.body === 'This one or that one?' && m.recipients[0].id === 'human'));
  // An ask_user that names somebody else still goes to the user, and only what is declared goes through.
  const stray = await call(one, 'ask_user', { body: 'x', to: 'all' });
  assert.ok(stray.failed && /There is no "to"/.test(stray.text), stray.text);
  assert.match((await call(one, 'send_message', { body: 'x' })).text, /"to" is missing/);
  assert.match((await call(one, 'browser_act', { action: '../../heavy' })).text, /"action" is one of/);
  assert.match((await call(one, 'nothing_like_it')).text, /There is no tool/);
  assert.strictEqual((await t.app().api('POST', '/agent/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status' } }, headers: { 'X-Ghostdev-Agent': 'wrong' } })).status, 401);
});

test('a crew proposed by a tool waits like any other, and paths start at the workspace', async () => {
  const dir = P.join((await t.ws(one.id)).path, '.claude', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(P.join(dir, 'ann.md'), '---\nname: ann\ndescription: Tests\n---\nTest.\n');
  const p = (await call(one, 'crew_propose', { name: 'By tool', from: '.claude/agents', mission: { title: 'Begin', body: 'Here.' } })).json();
  assert.deepStrictEqual([p.state, p.members.map((m) => m.name)], ['pending', ['lead', 'ann']]);
  assert.deepStrictEqual(await t.get('/crews').then((l) => l.filter((c) => c.name === 'By tool')), []);
  assert.strictEqual((await call(one, 'crew_proposals')).json()[0].id, p.id);
  assert.match((await call(one, 'ghostdev_help', { topic: 'crews' })).text, /^Propose a crew \(crews\)/);
});

test('a file asked for: the answer comes back in the same call', async () => {
  const asked = call(one, 'request_file', { what: 'The log' });
  let r;
  for (let i = 0; i < 100 && !r; i++) { r = (await t.get('/drops')).requests.find((x) => x.what === 'The log'); await new Promise((k) => { setTimeout(k, 50); }); }
  await t.ok(t.post('/drops/decline', { request: r.id, reason: 'There is none' }));
  const got = (await asked).json();
  assert.deepStrictEqual([got.state, got.reason], ['declined', 'There is none']);
});

test('each CLI is given them in its own way, and never the token in an argument', () => {
  const argv = (id, extra) => { const def = Object.assign({ path: `/bin/${id}` }, BUILTINS.find((b) => b.id === id)); return buildCommand(def, checkOptions(def, { prompt: 'hi' }), id === 'claude' ? '/s.json' : null, extra).argv; };
  const extra = { mcpFile: '/r/mcp.json', mcpUrl: 'http://127.0.0.1:1/agent/mcp', indexFile: '/k/AGENTS.md' };
  assert.deepStrictEqual(argv('codex', extra), ['/bin/codex', '-c', 'mcp_servers.ghostdev.url=http://127.0.0.1:1/agent/mcp', '-c', 'mcp_servers.ghostdev.env_http_headers.x-ghostdev-agent=GHOSTDEV_TOKEN', '-c', 'mcp_servers.ghostdev.tool_timeout_sec=600', '--', 'hi']);
  assert.deepStrictEqual(argv('copilot', extra).slice(0, 3), ['/bin/copilot', '--additional-mcp-config', '@/r/mcp.json']);
  assert.deepStrictEqual(argv('pi', extra), ['/bin/pi', '--append-system-prompt', '/k/AGENTS.md', 'hi']);
  assert.deepStrictEqual(argv('gemini', extra), ['/bin/gemini', '--prompt-interactive', 'hi']);
  assert.deepStrictEqual(argv('codex', {}), ['/bin/codex', '--', 'hi']);
});

test('Claude Code runs without asking the tools of the commands that need no asking, and no others', async () => {
  const w = await t.app().post('/workspaces/create', { projectId: t.project.id, name: 'hooks', agent: 'boxed' });
  const ws = await t.app().status(w.json.id, 'ready');
  const { allow } = JSON.parse(fs.readFileSync(P.join(t.app().server.config.stateDir, 'hooks', `${ws.sessions[0]}.json`), 'utf8')).permissions;
  for (const name of ['status', 'crew_propose', 'crew_templates', 'ghostdev_help', 'task_list']) assert.ok(allow.includes(`mcp__ghostdev__${name}`), name);
  for (const name of ['send_message', 'ask_user', 'delegate', 'task_done', 'browser_open', 'notify_user', 'offer_files']) assert.ok(!allow.includes(`mcp__ghostdev__${name}`), name);
  assert.ok(allow.includes('Bash(ghostdev crew propose:*)') && !allow.some((a) => /accept|decline/.test(a)));
});

test('GHOSTDEV_AGENT_TOOLS=off leaves only the tools of the user\'s servers', async () => {
  await t.restart({ GHOSTDEV_AGENT_TOOLS: 'off' });
  const w = await t.make('without');
  assert.deepStrictEqual(await names(w), []);
  assert.match((await call(w, 'status')).text, /There is no tool/);
  assert.ok(!fs.existsSync(P.join(t.app().server.config.stateDir, 'run', w.session, 'mcp.json')));
});
