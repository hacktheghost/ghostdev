'use strict';
// The timeline: what hooks, status line and screens turn into, what is never stored, and the
// journal and redaction underneath.
const test = require('node:test');
const assert = require('node:assert');
const { assertMode } = require('./helpers/platform');
const fs = require('fs');
const os = require('os');
const http = require('http');
const P = require('path');
const { runHook } = require('./helpers/programs');
const { createProjectBox, waitFor, FAKE_AGENT } = require('./helpers/orch-harness');
const { createJournal } = require('../modules/shared/journal');
const { redact, summaryLine } = require('../modules/shared/redact');

let ctx, app;
test.before(async () => {
  ctx = await createProjectBox('gdtl-');
  app = ctx.app();
  await ctx.ok(app.post('/agents/save', { id: 'claudish', name: 'Claudish', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks' }));
});
test.after(() => ctx.cleanup());

const ok = (p) => ctx.ok(p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A session's hooks and status line, called the way Claude Code calls them.
async function claude(session) {
  const report = await ctx.box.fakeReport(session);
  const settings = JSON.parse(fs.readFileSync(report.argv[report.argv.indexOf('--settings') + 1], 'utf8'));
  const send = (event, fields) => new Promise((resolve, reject) => {
    const hook = settings.hooks[event][0].hooks[0];
    if (!hook.url) {
      runHook(hook.command, JSON.stringify(Object.assign({ hook_event_name: event, session_id: 's1' }, fields)), { stateDir: app.server.config.stateDir });
      return resolve();
    }
    const req = http.request(hook.url, { method: 'POST', headers: hook.headers }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(JSON.stringify(Object.assign({ hook_event_name: event, session_id: 's1' }, fields)));
  });
  send.statusline = (data) => runHook(settings.statusLine.command, JSON.stringify(data), { stateDir: app.server.config.stateDir });
  return send;
}

// The fake agent reads a line only once its prompt is up.
const prompted = (session) => waitFor(async () => String((await app.get(`/sessions/peek?s=${session}&lines=50`)).text).includes('fake>'),
  { what: 'fake prompt', timeout: 30000 });
async function make(name) {
  const ws = await ctx.make(name, { agent: 'claudish' });
  await app.session(ws.session, (s) => s.state === 'input' && s.source === 'hooks', { timeout: 30000 });
  await prompted(ws.session);
  ws.dir = (await app.workspace(ws.id)).path;
  return ws;
}
const entries = (ws, extra = '') => app.get(`/timeline?ws=${ws}&limit=1000${extra}`);

test('secrets are cut out of what is kept', () => {
  for (const [text, gone] of [
    ['curl -H "Authorization: Bearer abc123def456" https://x', 'abc123def456'],
    ['psql --password hunter2 db', 'hunter2'],
    ['export API_KEY=zzz999 && run', 'zzz999'],
    ['{"client_secret": "s3cr3t-value"}', 's3cr3t-value'],
    ['git clone https://me:pa55w0rd@example.com/r.git', 'pa55w0rd'],
    ['curl -u admin:topsecret http://y', 'topsecret'],
    ['echo ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'ghp_abcdefghij'],
    ['token is 123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQr', 'AAbbCCdd'],
    ['sshpass -p letmein ssh host', 'letmein']
  ]) assert.ok(!redact(text).includes(gone), `${text} -> ${redact(text)}`);
  assert.strictEqual(redact('npm test -- --grep tokenizer'), 'npm test -- --grep tokenizer');
  assert.strictEqual(summaryLine('a\n\tb\u202e c', 20), 'a b c');
  assert.strictEqual(Array.from(summaryLine('x'.repeat(50), 10)).length, 10);
});

test('a journal keeps a bounded, updatable list on disk', async (t) => {
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdjr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { keep: 5, group: { field: 'g', max: 3 }, maxAgeMs: 60000 };
  const journal = createJournal(dir, options);
  const log = await journal.open('k1');
  const at = Date.now();
  log.put({ id: 'old', at: at - 120000, g: 'b' });
  for (let i = 1; i <= 4; i++) log.put({ id: `a${i}`, at: at + i, g: 'a' });
  assert.deepStrictEqual(log.items.map((r) => r.id), ['a2', 'a3', 'a4'], 'too old and over the group cap go');
  for (let i = 1; i <= 3; i++) log.put({ id: `b${i}`, at: at + 10 + i, g: 'b' });
  assert.strictEqual(log.items.length, 5);
  log.put({ id: 'b3', at: at + 13, g: 'b', v: 2 });
  await journal.flush();
  const again = await createJournal(dir, options).open('k1');
  assert.deepStrictEqual(again.items.map((r) => r.id), ['a3', 'a4', 'b1', 'b2', 'b3']);
  assert.strictEqual(again.get('b3').v, 2);
  assertMode(P.join(dir, 'k1.jsonl'), 0o600);
  await journal.drop('k1');
  assert.ok(!fs.existsSync(P.join(dir, 'k1.jsonl')));
});

test('a turn with tools, a permission, a subagent and usage becomes a timeline without contents', async () => {
  const ws = await make('story');
  const hook = await claude(ws.session);
  const stream = app.subscribe();
  await stream.wait('sessions');
  const bash = { command: 'curl -H "Authorization: Bearer abc123def456" http://x' };
  const write = { file_path: P.join(ws.dir, 'src/new.js'), content: 'SECRET-CONTENT' };
  const since = Date.now() - 1;

  await hook('UserPromptSubmit', { prompt: 'add a file --password=hunter2' });
  await hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: P.join(ws.dir, 'README.md') }, tool_use_id: 't1' });
  await hook('PostToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't1', tool_response: { content: 'SECRET-CONTENT' }, duration_ms: 7 });
  await hook('PreToolUse', { tool_name: 'Write', tool_input: write, tool_use_id: 't2' });
  await hook('PermissionRequest', { tool_name: 'Write', tool_input: write });
  await sleep(120);
  await hook('PostToolUse', { tool_name: 'Write', tool_input: write, tool_use_id: 't2' });
  await hook('PreToolUse', { tool_name: 'Bash', tool_input: bash, tool_use_id: 't3' });
  await hook('PostToolUseFailure', { tool_name: 'Bash', tool_input: bash, tool_use_id: 't3', error: 'Exit code 7\nSECRET-CONTENT' });
  await hook('SubagentStart', { agent_id: 'sub1', agent_type: 'Explore' });
  await hook('PreToolUse', { tool_name: 'Grep', tool_input: { pattern: 'TODO' }, tool_use_id: 't4', agent_id: 'sub1', agent_type: 'Explore' });
  await hook('PostToolUse', { tool_name: 'Grep', tool_input: { pattern: 'TODO' }, tool_use_id: 't4', agent_id: 'sub1' });
  await hook('SubagentStop', { agent_id: 'sub1', agent_type: 'Explore' });
  await hook('PreToolUse', { tool_name: 'Edit', tool_input: write, tool_use_id: 't5' });
  await hook('PermissionDenied', { tool_name: 'Edit', tool_input: write, tool_use_id: 't5', reason: 'no' });
  await hook('Stop', { last_assistant_message: 'done', background_tasks: [] });
  hook.statusline({ session_id: 's1', model: { display_name: 'Fake 2' }, cost: { total_cost_usd: 0.5 }, context_window: { used_percentage: 31, total_input_tokens: 1000, total_output_tokens: 200 } });

  const fed = await stream.wait('timeline', (e) => e.ws === ws.id && e.entry.type === 'turn' && e.entry.outcome === 'finished');
  assert.strictEqual(fed.data.s, ws.session);
  stream.close();

  const all = await entries(ws.id, `&since=${since}`);
  assert.ok(!JSON.stringify(all).includes('SECRET-CONTENT'), 'no contents or output');
  assert.ok(!JSON.stringify(all).includes('abc123def456') && !JSON.stringify(all).includes('hunter2'), 'no secrets');
  const of = (type) => all.filter((e) => e.type === type);
  const [turn] = of('turn');
  assert.deepStrictEqual([turn.outcome, turn.waiting, turn.tools, turn.failed, turn.auto, turn.background], ['finished', null, 4, 1, false, 0]);
  assert.match(turn.prompt, /^add a file --password=\*\*\*/);
  assert.ok(turn.waitedMs >= 100 && turn.durationMs >= turn.waitedMs);
  assert.deepStrictEqual(of('tool').map((e) => [e.id, e.name, e.ok, e.summary, e.file, e.denied || false]), [
    ['t1', 'Read', true, 'README.md', null, false],
    ['t2', 'Write', true, 'src/new.js', 'src/new.js', false],
    ['t3', 'Bash', false, 'curl -H "Authorization: ***" http://x', null, false],
    ['t4', 'Grep', true, 'TODO', null, false],
    ['t5', 'Edit', false, 'src/new.js', 'src/new.js', true]
  ]);
  assert.strictEqual(of('tool')[0].durationMs, 7, 'as Claude Code measured it');
  assert.strictEqual(of('tool')[2].error, 'Exit code 7');
  assert.deepStrictEqual(of('permission').map((e) => [e.tool, e.kind, e.answer]), [['Write', 'permission', 'allowed'], ['Edit', 'permission', 'auto-denied']]);
  assert.deepStrictEqual(of('subagent').map((e) => [e.agentId, e.agentType, e.end !== null]), [['sub1', 'Explore', true]]);
  assert.ok(of('usage').some((e) => e.costUsd === 0.5 && e.contextPct === 31 && e.model === 'Fake 2'));

  const summary = await app.get(`/timeline/summary?ws=${ws.id}`);
  assert.deepStrictEqual([summary.ws, summary.source], [ws.id, 'hooks']);
  assert.deepStrictEqual(summary.turns, { total: 1, finished: 1, interrupted: 0, error: 0, running: 0 });
  assert.deepStrictEqual(summary.tools, { total: 5, failed: 1, denied: 1, byName: { Read: 1, Write: 1, Bash: 1, Grep: 1, Edit: 1 } });
  assert.deepStrictEqual([summary.permissions.total, summary.permissions.allowed, summary.permissions.denied], [2, 1, 1]);
  assert.deepStrictEqual(summary.subagents, { total: 1, byType: { Explore: 1 } });
  assert.deepStrictEqual(summary.files.map((f) => [f.path, f.edits]), [['src/new.js', 1]]);
  assert.ok(summary.waitingMs.permission >= 100 && summary.busyMs >= 0);
  assert.strictEqual(summary.usage.costUsd, 0.75, 'the latest of each Claude session, added up');

  const overview = await app.get(`/timeline/overview?project=${ctx.project.id}`);
  const row = overview.find((r) => r.ws === ws.id);
  assert.deepStrictEqual([row.name, row.turns, row.failures, row.filesTouched, row.costUsd], ['story', 1, 1, 1, 0.75]);
  assert.ok((await app.get('/timeline/overview?project=all')).some((r) => r.ws === ws.id));

  const bySession = await app.get(`/timeline?s=${ws.session}&types=turn`);
  assert.deepStrictEqual(bySession.map((e) => e.type), ['turn']);
  const last = Math.max(...(await entries(ws.id)).map((e) => e.updated));
  assert.deepStrictEqual(await entries(ws.id, `&since=${last}`), []);
  assert.strictEqual((await app.get(`/timeline?ws=${ws.id}&limit=2`)).length, 2);
});

test('interruptions, questions, errors and waiting on the user', async () => {
  const ws = await make('waits');
  const hook = await claude(ws.session);
  const since = Date.now() - 1;
  const question = { questions: [{ question: 'Postgres or SQLite?' }] };
  await hook('UserPromptSubmit', { prompt: 'choose' });
  await hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: question, tool_use_id: 'q1' });
  await hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: question });
  await app.session(ws.session, (s) => s.state === 'perms');
  let summary = await app.get(`/timeline/summary?ws=${ws.id}`);
  assert.deepStrictEqual([summary.permissions.total, summary.permissions.open, summary.waitingNow], [1, 1, true]);
  await hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: question, tool_use_id: 'q1' });
  await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'sleep 100' }, tool_use_id: 'b1' });
  await hook('Interrupt', {});
  await hook('UserPromptSubmit', { prompt: 'try again' });
  await hook('StopFailure', { error: 'overloaded_error' });
  await app.session(ws.session, (s) => s.state === 'error');
  await sleep(150);
  summary = await app.get(`/timeline/summary?ws=${ws.id}`);
  assert.ok(summary.waitingNow && summary.waitingMs.reply >= 100, 'waiting for the next prompt');
  await hook('UserPromptSubmit', { prompt: 'and again' });
  await hook('Stop', {});

  const all = await entries(ws.id, `&since=${since}`);
  assert.deepStrictEqual(all.filter((e) => e.type === 'turn').map((e) => e.outcome), ['interrupted', 'error', 'finished']);
  assert.deepStrictEqual(all.filter((e) => e.type === 'permission').map((e) => [e.kind, e.answer, e.summary]), [['question', 'answered', 'Postgres or SQLite?']]);
  const cut = all.find((e) => e.id === 'b1');
  assert.deepStrictEqual([cut.ok, cut.cut], [false, true]);
  summary = await app.get(`/timeline/summary?ws=${ws.id}`);
  assert.deepStrictEqual([summary.turns.interrupted, summary.turns.error, summary.tools.failed], [1, 1, 0]);
  for (const [query, status, code] of [['', 400, 'timeline.wsRequired'], ['?s=nope', 400, 'timeline.session'], ['?ws=zzzzzzzz', 404, 'workspace.notFound']]) {
    const res = await app.api('GET', `/timeline${query}`);
    assert.deepStrictEqual([res.status, res.json.code], [status, code]);
  }
});

test('the path and the agent type of a tool call are bounded and hold no secret (SEC-10)', async () => {
  const ws = await make('bounded');
  const hook = await claude(ws.session);
  const since = Date.now() - 1;
  const token = 'ghp_abcdefghij0123456789abcdefghij012345';
  await hook('UserPromptSubmit', { prompt: 'go' });
  await hook('PreToolUse', { tool_name: 'Write', tool_input: { file_path: P.join(ws.dir, `out/token=${token}.txt`) }, tool_use_id: 'b1' });
  await hook('PreToolUse', { tool_name: 'Write', tool_input: { file_path: P.join(ws.dir, 'x'.repeat(200000)) }, tool_use_id: 'b2' });
  await hook('PreToolUse', { tool_name: 'Write', tool_input: { file_path: P.join(ws.dir, 'src/ok.js') }, tool_use_id: 'b3',
    agent_id: 'i'.repeat(5000), agent_type: `Bearer ${token} ${'t'.repeat(200000)}` });
  await hook('Stop', { last_assistant_message: 'done', background_tasks: [] });
  const tools = (await entries(ws.id, `&since=${since}`)).filter((e) => e.type === 'tool');
  assert.deepStrictEqual(tools.map((e) => [e.id, e.file]), [['b1', null], ['b2', null], ['b3', 'src/ok.js']]);
  assert.ok(!JSON.stringify(tools).includes(token));
  assert.ok(JSON.stringify(tools).length < 2000, 'nothing long is kept');
  assert.deepStrictEqual([tools[2].agentId.length, tools[2].agentType.length <= 60, tools[0].agentId, tools[0].agentType], [80, true, null, null]);
});

test('agents without hooks get busy spans, and the timeline survives restarts and goes with its workspace', async () => {
  const ws = await ctx.make('screen', { agent: 'fake' });
  await prompted(ws.session);
  await app.session(ws.session, (s) => s.state === 'input', { timeout: 30000 });
  await ok(app.post('/sessions/send', { s: ws.session, text: 'busy:3', enter: true }));
  const span = await waitFor(async () => (await entries(ws.id)).find((e) => e.type === 'span' && e.end !== null && e.durationMs > 1000),
    { what: 'finished span', timeout: 30000 });
  assert.deepStrictEqual([span.agent, span.outcome, span.s], ['fake', 'quiet', ws.session]);
  const summary = await app.get(`/timeline/summary?ws=${ws.id}`);
  assert.deepStrictEqual([summary.source, summary.turns.total], ['screen', 0]);
  assert.ok(summary.busyMs >= 1000);

  app = await ctx.restart();
  assert.ok((await entries(ws.id)).some((e) => e.id === span.id), 'kept across a restart');
  const file = P.join(app.server.config.stateDir, 'timeline', `${ws.id}.jsonl`);
  assertMode(file, 0o600);
  await ok(app.post('/workspaces/delete', { id: ws.id, force: true, deleteBranch: true }));
  await waitFor(() => !fs.existsSync(file), { what: 'timeline removed' });
});
