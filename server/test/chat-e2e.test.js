'use strict';
// The chat view in a running server: a session's hooks lead to its transcript, the routes
// serve it and the event stream says when there is more.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const P = require('path');
const { createProjectBox, FAKE_AGENT } = require('./helpers/orch-harness');
const { nodeProgram } = require('./helpers/programs');
const { adaptAgy } = require('./helpers/agy-fixture');

const FIXTURE = fs.readFileSync(P.join(__dirname, 'fixtures', 'chat', 'session.jsonl'), 'utf8');
const AGY_FIXTURE = fs.readFileSync(P.join(__dirname, 'fixtures', 'chat', 'antigravity.jsonl'), 'utf8');

let ctx, app;
test.before(async () => {
  ctx = await createProjectBox('gdchat-', { ANTIGRAVITY_APP_DATA_DIR: '' });
  app = ctx.app();
  await ctx.ok(app.post('/agents/save', { id: 'claudish', name: 'Claudish', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks' }));
  const fakeAgy = nodeProgram(ctx.box.home, 'agy', `require(${JSON.stringify(FAKE_AGENT)});\n`);
  await ctx.ok(app.post('/agents/save', { id: 'agyish', name: 'Agyish', command: fakeAgy, args: ['--agent'], detect: 'activity' }));
});
test.after(() => ctx.cleanup());

// A session's hook endpoint, called the way Claude Code calls it.
async function claude(session) {
  const report = await ctx.box.fakeReport(session);
  const settings = JSON.parse(fs.readFileSync(report.argv[report.argv.indexOf('--settings') + 1], 'utf8'));
  return (event, fields) => new Promise((resolve, reject) => {
    const hook = settings.hooks[event][0].hooks[0];
    const req = http.request(hook.url, { method: 'POST', headers: hook.headers }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(JSON.stringify(Object.assign({ hook_event_name: event, session_id: 's1' }, fields)));
  });
}

test('a session started by ghostdev serves its transcript as steps', async () => {
  const ws = await ctx.make('chatty', { agent: 'claudish' });
  await app.session(ws.session, (s) => s.state === 'input' && s.source === 'hooks', { timeout: 30000 });
  const hook = await claude(ws.session);
  const steps = `/chat/steps?s=${ws.session}`;

  const none = await app.api('GET', steps);
  assert.deepStrictEqual([none.status, none.json.code], [404, 'chat.noTranscript']);
  assert.deepStrictEqual(await app.get(`/chat/sessions?ws=${ws.id}`), []);

  const dir = P.join(ctx.box.home, '.claude', 'projects', '-repo');
  fs.mkdirSync(dir, { recursive: true });
  const file = P.join(dir, 's1.jsonl');
  const lines = FIXTURE.trim().split('\n');
  fs.writeFileSync(file, `${lines.slice(0, 9).join('\n')}\n`);
  // A path outside Claude Code's directory is not taken from a hook.
  await hook('UserPromptSubmit', { prompt: 'x', transcript_path: P.join(ctx.box.outside, 's1.jsonl') });
  assert.strictEqual((await app.api('GET', steps)).status, 404);
  await hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/home/user/repo/app.js' }, transcript_path: file });

  const first = await app.get(steps);
  assert.deepStrictEqual(first.steps.map((s) => s.type), ['user', 'thinking', 'assistant', 'tool']);
  assert.deepStrictEqual([first.agent, first.adapter, first.ws], ['claudish', 'claude', ws.id]);
  assert.deepStrictEqual((await app.get(`/chat/sessions?ws=${ws.id}`)).map((s) => [s.s, s.available]), [[ws.session, true]]);

  const stream = app.subscribe();
  await stream.wait('sessions');
  fs.appendFileSync(file, `${lines.slice(9, 11).join('\n')}\n`);
  await hook('PostToolUse', { tool_name: 'Read', tool_input: { file_path: '/home/user/repo/app.js' }, transcript_path: file });
  const event = await stream.wait('chat', (e) => e.s === ws.session && e.cursor !== first.cursor);
  stream.close();
  assert.deepStrictEqual([event.data.ws, event.data.pending], [ws.id, 0]);
  const next = await app.get(`${steps}&after=${first.cursor}`);
  assert.deepStrictEqual(next.steps.map((s) => [s.id, s.status]), [['toolu_read1', 'ok']]);
  assert.strictEqual(next.cursor, event.data.cursor);

  const detail = await app.get(`/chat/step?s=${ws.session}&id=toolu_read1`);
  assert.strictEqual(detail.detail.output.text, '1\tconsole.log("hi")\n');
  assert.strictEqual(detail.detail.input.file_path, '/home/user/repo/app.js');
});

test('an Antigravity (agy) session serves its workspace transcript and pushes live chat events without hooks', async () => {
  const ws = await ctx.make('agy-chat', { agent: 'agyish' });
  await app.session(ws.session, (s) => s.agent === 'agyish', { timeout: 30000 });
  const stepsUrl = `/chat/steps?s=${ws.session}`;

  const none = await app.api('GET', stepsUrl);
  assert.deepStrictEqual([none.status, none.json.code], [404, 'chat.noTranscript']);

  const agyRoot = P.join(ctx.box.home, '.gemini', 'antigravity-cli');
  const cid = '33333333-4444-4555-8666-777777777777';
  const logDir = P.join(agyRoot, 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(P.join(agyRoot, 'cache'), { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const wsPath = ctx.app().server.app.parts.workspaces.path(ws.id);
  const lines = adaptAgy(AGY_FIXTURE, wsPath).trim().split('\n');
  const file = P.join(logDir, 'transcript_full.jsonl');
  fs.writeFileSync(file, `${lines.slice(0, 5).join('\n')}\n`);
  fs.writeFileSync(P.join(agyRoot, 'cache', 'last_conversations.json'), JSON.stringify({ [wsPath]: cid }));

  const first = await app.get(stepsUrl);
  assert.deepStrictEqual([first.agent, first.adapter, first.ws], ['agyish', 'antigravity', ws.id]);
  assert.deepStrictEqual(first.steps.map((s) => s.type), ['user', 'thinking', 'tool', 'tool']);
  assert.deepStrictEqual((await app.get(`/chat/sessions?ws=${ws.id}`)).map((s) => [s.s, s.adapter, s.available]), [[ws.session, 'antigravity', true]]);

  const stream = app.subscribe();
  await stream.wait('sessions');
  fs.appendFileSync(file, `${lines.slice(5, 8).join('\n')}\n`);
  const event = await stream.wait('chat', (e) => e.s === ws.session && e.cursor !== first.cursor);
  stream.close();

  const next = await app.get(`${stepsUrl}&after=${first.cursor}`);
  assert.strictEqual(next.cursor, event.data.cursor);
  assert.deepStrictEqual(next.steps.map((s) => [s.id, s.type]), [['t6', 'tool'], ['s7', 'assistant']]);
  const editDetail = await app.get(`/chat/step?s=${ws.session}&id=t4`);
  assert.match(editDetail.detail.diff.text, /\+console\.log\('hello'\);/);
});
