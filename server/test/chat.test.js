'use strict';
// The chat view: what a Claude Code transcript turns into, reading it as it grows, the cursor,
// what is never read or sent, and the events. The fixture is synthetic, with the shape of
// transcripts written by Claude Code 2.1.358.
const test = require('node:test');
const assert = require('node:assert');
const { rmTree, canSymlink } = require('./helpers/platform');
const fs = require('fs');
const os = require('os');
const P = require('path');
const chat = require('../modules/chat');
const { createTail } = require('../modules/chat/reader');
const { redactLong, scrub } = require('../modules/chat/text');

const FIXTURE = fs.readFileSync(P.join(__dirname, 'fixtures', 'chat', 'session.jsonl'), 'utf8');
const WS = 'abcd1234';
const S = `gw-${WS}-1`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(status, message, extra) { super(message); Object.assign(this, { status }, extra); }
}

// The module over a throwaway config directory, with the parts of the server it uses.
function box(t, options = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdchat-')));
  const project = P.join(tmp, 'claude', 'projects', '-home-user-repo');
  fs.mkdirSync(project, { recursive: true });
  const routes = {};
  const listeners = {};
  const emitted = [];
  const stored = options.stored || {};
  let hook = null;
  const app = {
    HttpError,
    cfg: { env: { CLAUDE_CONFIG_DIR: P.join(tmp, 'claude'), HOME: tmp } },
    store: { get: (k) => stored[k], set: (k, v) => { stored[k] = JSON.parse(JSON.stringify(v)); } },
    events: { on: (type, fn) => { listeners[type] = fn; }, emit: (type, payload) => emitted.push([type, payload]) },
    hooks: { on: (fn) => { hook = fn; } },
    workspaces: { get: (id) => (id === WS || id === 'other123' ? { id } : null) },
    route: (method, path, handler) => { routes[path] = handler; }
  };
  const mod = chat.register(app, Object.assign({ feedMs: 10, settleMs: 20 }, options));
  // The module first, then its folder: Windows does not remove a folder with a file still open in it.
  t.after(() => { listeners.shutdown({ waitUntil() {} }); return rmTree(tmp); });
  const file = P.join(project, 'session-1.jsonl');
  const get = (path, query = {}) => routes[path](null, null, new URLSearchParams(query));
  return {
    tmp, project, file, app, mod, emitted, stored, listeners, get,
    hook: (event, session = S, fields = {}) => hook({ session, workspaceId: session.slice(3, 11), agent: 'claude' },
      Object.assign({ hook_event_name: event, session_id: 'sid-1', transcript_path: file }, fields)),
    steps: (query = {}) => get('/chat/steps', Object.assign({ s: S }, query)),
    step: (id, query = {}) => get('/chat/step', Object.assign({ s: S, id }, query))
  };
}
const refuses = (promise, status, code) => assert.rejects(promise, (e) => e.status === status && e.code === code);
const byType = (steps) => steps.reduce((n, s) => Object.assign(n, { [s.type]: (n[s.type] || 0) + 1 }), {});

test('a transcript becomes steps, each line counted once', async (t) => {
  const b = box(t);
  fs.writeFileSync(b.file, FIXTURE);
  b.hook('Stop');
  const r = await b.steps({ limit: 500 });
  assert.strictEqual(r.adapter, 'claude');
  assert.deepStrictEqual(r.transcript.lines, { bookkeeping: 10, attachment: 1, user: 6, assistant: 14, 'tool-result': 7, system: 2, unknown: 2 });
  assert.strictEqual(Object.values(r.transcript.lines).reduce((a, n) => a + n, 0), FIXTURE.trim().split('\n').length);
  assert.deepStrictEqual(byType(r.steps), { user: 6, thinking: 1, assistant: 3, tool: 7, question: 1, system: 3, unknown: 3 });
  assert.deepStrictEqual(r.steps.map((s) => s.seq), r.steps.map((s, i) => i + 1));
  assert.strictEqual(r.total, r.steps.length);
  assert.strictEqual(r.more, false);
  const of = (id) => r.steps.find((s) => s.id === id);

  const [prompt] = r.steps;
  assert.deepStrictEqual([prompt.type, prompt.kind, prompt.origin, prompt.turn, prompt.at], ['user', 'prompt', 'human', 1, Date.parse('2026-01-05T10:00:02.000Z')]);
  const thinking = r.steps.find((s) => s.type === 'thinking');
  assert.strictEqual(thinking.durationMs, 1200);
  assert.match(thinking.text, /read the file first/);

  const read = of('toolu_read1');
  assert.deepStrictEqual([read.tool, read.status, read.title, read.file], ['Read', 'ok', 'app.js', undefined]);
  // From the moment the call started to its result, not from when the model asked for it.
  assert.strictEqual(read.durationMs, 1500);
  assert.deepStrictEqual(read.permission, { decision: 'accept', source: 'config' });
  assert.strictEqual(read.model, 'claude-test-1');

  const edit = of('toolu_edit1');
  assert.deepStrictEqual(edit.file, { path: '/home/user/repo/app.js', rel: 'app.js', op: 'edit', added: 2, removed: 1 });
  assert.deepStrictEqual(of('toolu_write1').file, { path: '/home/user/repo/notes/new.txt', rel: 'notes/new.txt', op: 'create', added: 3, removed: 0 });

  const bash = of('toolu_bash1');
  assert.deepStrictEqual([bash.status, bash.title, bash.output.truncated, bash.output.text.length], ['error', 'Run the tests', true, 600]);
  assert.ok(bash.output.chars > 5000);
  const denied = of('toolu_bash2');
  assert.deepStrictEqual([denied.status, denied.permission], ['denied', { decision: 'reject', source: 'user' }]);

  const question = of('toolu_ask1');
  assert.deepStrictEqual([question.type, question.kind, question.status], ['question', 'question', 'answered']);
  assert.deepStrictEqual(question.questions[0].options.map((o) => o.label), ['Hello', 'Howdy']);
  assert.deepStrictEqual(question.answers, [{ question: 'Which greeting should the app print?', answer: 'Hello' }]);

  const agent = of('toolu_agent1');
  assert.deepStrictEqual(agent.agent, { id: 'a1b2c3', status: 'completed', tokens: 900, toolUses: 3, durationMs: 4000 });
  assert.strictEqual(agent.output.text, 'Styles look fine.');
  assert.strictEqual(r.steps.filter((s) => s.sidechain).length, 1);

  assert.deepStrictEqual(r.steps.filter((s) => s.type === 'user').map((s) => s.kind), ['prompt', 'command', 'compact-summary', 'prompt', 'meta', 'queued']);
  assert.strictEqual(r.steps.find((s) => s.images).images, 1);
  assert.deepStrictEqual(r.steps.filter((s) => s.type === 'system').map((s) => s.kind), ['turn_duration', 'compact_boundary', 'api-error']);
  assert.strictEqual(r.steps.find((s) => s.kind === 'compact_boundary').preTokens, 5000);
  // A turn per thing said to the agent: the prompt, the command, the screenshot, the queued message.
  assert.strictEqual(r.steps[r.steps.length - 1].turn, 4);

  // One response written as three lines counts once, with its last numbers; a subagent's count too.
  assert.deepStrictEqual(r.usage, { costUsd: 0.1234, inputTokens: 365, outputTokens: 305, cacheReadTokens: 22000, cacheWriteTokens: 1100, responses: 11 });
  assert.strictEqual(r.steps.filter((s) => s.usage).length, 10);
  assert.deepStrictEqual(r.meta, { title: 'Greeting in app.js', model: 'claude-test-1', permissionMode: 'default' });
});

test('what is not understood is kept as an unknown step', async (t) => {
  const b = box(t);
  fs.writeFileSync(b.file, FIXTURE);
  b.hook('Stop');
  const unknown = (await b.steps({ types: 'unknown' })).steps;
  assert.deepStrictEqual(unknown.map((s) => [s.reason, s.lineType || null, s.blockType || null]), [
    ['unknown-block', 'assistant', 'server_widget'], ['invalid-json', null, null], ['unknown-type', 'brand-new-line-kind', null]
  ]);
  const raw = (await b.step(unknown[1].id)).detail.raw;
  assert.match(raw.text, /cut off in the mid$/);

  // Whatever a line holds, reading goes on.
  const odd = ['null', '[1,2]', '"text"', '{"type":"user"}', '{"type":"user","message":{"content":[null,7,{"type":"tool_result"}]}}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":{"a":1},"name":5,"input":"x"}]}}', '{"type":5}', '   ',
    '{"type":"system","subtype":{"x":1},"content":["a"]}', '{"type":"attachment"}', '{"type":"call-started","toolUseId":null}', '\u0000\u0001'];
  fs.appendFileSync(b.file, `${odd.join('\n')}\n{"type":"user","uuid":"after-odd","message":{"role":"user","content":"still here"}}\n`);
  const r = await b.steps({ limit: 500 });
  assert.strictEqual(r.steps[r.steps.length - 1].text, 'still here');
  assert.strictEqual(Object.values(r.transcript.lines).reduce((a, n) => a + n, 0), FIXTURE.trim().split('\n').length + odd.length + 1);
});

test('only what was appended is read, and a line being written waits', async (t) => {
  const b = box(t);
  const lines = FIXTURE.trim().split('\n');
  fs.writeFileSync(b.file, `${lines.slice(0, 9).join('\n')}\n`);
  b.hook('PreToolUse');
  const first = await b.steps();
  const call = first.steps[first.steps.length - 1];
  assert.deepStrictEqual([call.id, call.status, call.durationMs], ['toolu_read1', 'running', null]);

  // Nothing new: the same cursor, no steps.
  const idle = await b.steps({ after: first.cursor });
  assert.deepStrictEqual([idle.cursor, idle.steps.length, idle.reset], [first.cursor, 0, false]);

  // Half a line, then the rest of it.
  const result = `${lines[9]}\n${lines[10]}\n`;
  fs.appendFileSync(b.file, result.slice(0, result.length - 40));
  const half = await b.steps({ after: first.cursor });
  assert.strictEqual(half.steps.length, 1, 'the start time of the call');
  assert.strictEqual(half.steps[0].status, 'running');
  fs.appendFileSync(b.file, result.slice(result.length - 40));
  const whole = await b.steps({ after: half.cursor });
  assert.deepStrictEqual(whole.steps.map((s) => [s.id, s.status, s.seq]), [['toolu_read1', 'ok', call.seq]]);
  assert.strictEqual(b.mod.open.get(S).read.bytes, 40 + (result.length - 40) - (Buffer.byteLength(lines[9]) + 1), 'the unfinished line again, and no more');

  // Pages: the newest by default, older ones with `before`, changes in order with `after`.
  fs.appendFileSync(b.file, `${lines.slice(11).join('\n')}\n`);
  const tail = await b.steps({ limit: 5 });
  assert.strictEqual(tail.more, true);
  assert.strictEqual(tail.steps.length, 5);
  const older = await b.steps({ limit: 5, before: String(tail.steps[0].seq) });
  assert.strictEqual(older.cursor, null);
  assert.deepStrictEqual(older.steps.map((s) => s.seq), [1, 2, 3, 4, 5].map((n) => tail.steps[0].seq - 6 + n));
  const seen = new Map();
  let cursor = whole.cursor;
  for (let more = true; more;) {
    const page = await b.steps({ after: cursor, limit: 4 });
    assert.ok(page.steps.length <= 4);
    for (const s of page.steps) seen.set(s.id, s);
    ({ cursor, more } = page);
  }
  assert.strictEqual(cursor, tail.cursor);
  assert.strictEqual(seen.size, tail.total - call.seq);
  assert.strictEqual(seen.get('toolu_bash1').status, 'error');
  await refuses(b.steps({ after: 'nonsense' }), 400, 'chat.cursor');
  await refuses(b.steps({ before: '0' }), 400, 'chat.before');

  // A file that starts over (it never does, but a cursor must not point into another one).
  fs.writeFileSync(b.file, `${lines.slice(0, 5).join('\n')}\n`);
  const again = await b.steps({ after: cursor });
  assert.deepStrictEqual([again.reset, again.steps.length, again.cursor === cursor], [true, 1, false]);
});

test('the reader follows lines across chunks and skips the ones too long to hold', async (t) => {
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdtail-'));
  t.after(() => rmTree(dir));
  const file = P.join(dir, 'f.jsonl');
  const long = 'L'.repeat(700);
  fs.writeFileSync(file, `one\n\n${'m'.repeat(150)}\n${long}\ntwo\npart`);
  const tail = createTail(file, { chunk: 64, maxLine: 200 });
  const got = [];
  const read = () => tail.read({ onLine: (buffer, ref) => got.push([buffer && buffer.toString(), ref.offset, ref.length]), onReset: () => got.push('reset') });
  let r = await read();
  assert.deepStrictEqual(got, [['one', 0, 3], ['m'.repeat(150), 5, 150], [null, 156, 700], ['two', 857, 3]]);
  assert.deepStrictEqual([r.bytes, r.reset, tail.offset()], [861, false, 861]);
  assert.strictEqual((await tail.range({ offset: 5, length: 150 })).toString(), 'm'.repeat(150));
  assert.strictEqual(await tail.range({ offset: 5, length: 5000 }), null);
  got.length = 0;
  fs.appendFileSync(file, 'ial\n');
  await read();
  assert.deepStrictEqual(got, [['partial', 861, 7]]);
  got.length = 0;
  fs.writeFileSync(file, 'new\n');
  r = await read();
  assert.deepStrictEqual([got, r.reset], [['reset', ['new', 0, 3]], true]);
  fs.rmSync(file);
  assert.strictEqual(await read(), null);
  if (canSymlink()) {
    fs.writeFileSync(P.join(dir, 'elsewhere'), 'not a transcript\n');
    fs.symlinkSync(P.join(dir, 'elsewhere'), file);
    await assert.rejects(read(), (e) => e.code === 'ELOOP' || e.code === 'EMLINK');
  }
});

test('only the newest steps are kept in memory', async (t) => {
  const b = box(t, { maxSteps: 10 });
  fs.writeFileSync(b.file, FIXTURE);
  b.hook('Stop');
  const r = await b.steps({ limit: 500 });
  assert.deepStrictEqual([r.steps.length, r.total, r.first, r.more], [10, 24, 15, false]);
  await refuses(b.step('toolu_read1'), 404, 'chat.stepNotFound');
});

test('the detail of a step is its whole input and output, bounded and without secrets', async (t) => {
  const b = box(t);
  fs.writeFileSync(b.file, FIXTURE);
  b.hook('Stop');
  const listed = (await b.steps({ limit: 500 })).steps;
  const inList = JSON.stringify(listed);
  for (const secret of ['abcdef1234567890', 'supersecretvalue123', 'ghp_abcdefghij']) assert.ok(!inList.includes(secret), secret);

  const bash = await b.step('toolu_bash1');
  assert.strictEqual(bash.status, 'error');
  assert.strictEqual(bash.detail.input.description, 'Run the tests');
  assert.ok(bash.detail.input.command.includes('npm test'));
  assert.deepStrictEqual([bash.detail.output.truncated, bash.detail.output.chars > 6000, bash.detail.output.text.split('\n').length > 400], [false, true, true]);
  for (const secret of ['abcdef1234567890', 'supersecretvalue123', 'ghp_abcdefghij']) assert.ok(!JSON.stringify(bash).includes(secret), secret);
  const cut = await b.step('toolu_bash1', { max: '100' });
  assert.deepStrictEqual([cut.detail.output.truncated, cut.detail.output.text.length], [true, 100]);

  const edit = await b.step('toolu_edit1');
  assert.strictEqual(edit.detail.diff.text, '@@ -1,1 +1,2 @@\n-console.log("hi")\n+console.log("hello")\n+console.log("world")');
  assert.strictEqual(edit.detail.input.new_string, 'console.log("hello")\nconsole.log("world")');
  assert.strictEqual((await b.step(listed.find((s) => s.type === 'thinking').id)).detail.text.text, 'The user wants a greeting. I will read the file first.');
  assert.strictEqual((await b.step(listed[0].id)).detail.text.text, 'Add a greeting to app.js and run the tests');
  assert.strictEqual((await b.step(listed.find((s) => s.kind === 'queued').id)).detail.text.text, 'Also update the README');
  assert.deepStrictEqual((await b.step('toolu_bash3')).detail, { input: { command: 'git push origin main', description: 'Push' }, inputTruncated: false });
  await refuses(b.step('../../etc/passwd'), 400, 'chat.stepId');
  await refuses(b.step('nope'), 404, 'chat.stepNotFound');

  // Long text is redacted in pieces; a value under a key that names a secret goes whole.
  const long = `${'x'.repeat(5000)}\ntoken=abc123secret\n${'y'.repeat(5000)}\nBearer zzzzzzzzzzzzzzzz`;
  assert.ok(!/abc123secret|zzzzzzzz/.test(redactLong(long)));
  assert.strictEqual(redactLong(long).length, long.length - 'abc123secret'.length - 'zzzzzzzzzzzzzzzz'.length + 6);
  assert.deepStrictEqual(scrub({ env: { API_KEY: 'k1', n: 3 }, list: ['a'], password: 'p' }, 100), { env: { API_KEY: '***', n: 3 }, list: ['a'], password: '***' });
});

test('a transcript is found through the server only, and only under the agent\'s directory', async (t) => {
  const b = box(t);
  await refuses(b.steps(), 404, 'chat.noTranscript');
  await refuses(b.get('/chat/steps', { s: '../../x' }), 400, 'chat.session');
  await refuses(b.get('/chat/steps', { s: 'gw-zzzzzzzz-1' }), 404, 'workspace.notFound');

  // Paths a hook must not make the server read.
  const outside = P.join(b.tmp, 'outside.jsonl');
  fs.writeFileSync(outside, FIXTURE);
  for (const path of [outside, '/etc/passwd', `${b.project}/../../../outside.jsonl`, 'relative.jsonl', `${b.project}/notes.txt`]) {
    b.hook('Stop', S, { transcript_path: path });
  }
  b.hook('Stop', S, { transcript_path: b.file, agent_id: 'sub-1' });
  assert.strictEqual(b.mod.known.size, 0);
  await refuses(b.steps(), 404, 'chat.noTranscript');

  // A link out of the directory, where a transcript is expected.
  fs.symlinkSync(outside, b.file);
  b.hook('Stop');
  await refuses(b.steps(), 404, 'chat.transcriptMissing');
  fs.rmSync(b.file);
  fs.symlinkSync(P.dirname(outside), P.join(b.project, 'linked'));
  b.hook('Stop', S, { transcript_path: P.join(b.project, 'linked', 'outside.jsonl') });
  await refuses(b.steps(), 404, 'chat.transcriptMissing');

  // The real thing, before the file exists and after. No request parameter names a path.
  b.hook('SessionStart');
  await refuses(b.steps(), 404, 'chat.transcriptMissing');
  fs.writeFileSync(b.file, FIXTURE);
  assert.strictEqual((await b.get('/chat/steps', { s: S, path: outside, transcript: '/etc/passwd' })).total, 24);
  assert.deepStrictEqual(b.stored.transcripts[S].path, b.file);

  const sessions = await b.get('/chat/sessions', { ws: WS });
  assert.deepStrictEqual(sessions.map((s) => [s.s, s.agent, s.adapter, s.available, s.size]), [[S, 'claude', 'claude', true, Buffer.byteLength(FIXTURE)]]);
  assert.deepStrictEqual(await b.get('/chat/sessions', { ws: 'other123' }), []);
  await refuses(b.get('/chat/sessions', {}), 400, 'chat.wsRequired');

  // /clear continues in another file: the old cursor is of another conversation.
  const before = await b.steps();
  const next = P.join(b.project, 'session-2.jsonl');
  fs.writeFileSync(next, `${FIXTURE.split('\n').slice(4, 5).join('\n')}\n`);
  b.hook('SessionStart', S, { transcript_path: next });
  const after = await b.steps({ after: before.cursor });
  assert.deepStrictEqual([after.reset, after.total], [true, 1]);

  // Known after a restart; forgotten with the workspace.
  const restarted = box(t, { stored: { transcripts: { [S]: Object.assign({}, b.stored.transcripts[S]), 'gw-gone0000-1': { ws: 'gone0000', adapter: 'claude', path: next } } } });
  assert.deepStrictEqual([...restarted.mod.known.keys()], [S]);
  b.listeners['workspace-removed']({ id: WS });
  await refuses(b.steps(), 404, 'chat.noTranscript');
  assert.deepStrictEqual(b.stored.transcripts, {});
});

test('a permission request waits in `pending` until the call has an answer', async (t) => {
  const b = box(t);
  const lines = FIXTURE.trim().split('\n');
  fs.writeFileSync(b.file, FIXTURE);
  b.hook('PermissionRequest', S, { tool_name: 'Bash', tool_input: { command: 'git push origin main', description: 'Push' } });
  let r = await b.steps();
  assert.strictEqual(r.pending.length, 1);
  assert.deepStrictEqual([r.pending[0].kind, r.pending[0].tool, r.pending[0].title, r.pending[0].stepId, r.pending[0].subagent], ['permission', 'Bash', 'Push', 'toolu_bash3', false]);
  b.hook('PermissionRequest', S, { tool_name: 'Bash', tool_input: { command: 'git push origin main' } });
  b.hook('PermissionRequest', S, { tool_name: 'Write', tool_input: { file_path: '/home/user/repo/x' }, agent_id: 'sub-1' });
  b.hook('PreToolUse', S, { tool_name: 'Read', tool_input: { file_path: '/x' } });
  assert.deepStrictEqual((await b.steps()).pending.map((p) => [p.tool, p.subagent, p.stepId]), [['Bash', false, 'toolu_bash3'], ['Write', true, null]]);
  // The main agent going on does not close a subagent's dialog; the subagent ending does.
  b.hook('Stop');
  assert.deepStrictEqual((await b.steps()).pending.map((p) => p.tool), ['Write']);
  b.hook('SubagentStop', S, { agent_id: 'sub-1' });
  assert.deepStrictEqual((await b.steps()).pending, []);

  // The transcript has the last word: a result ends the wait even if no hook said so.
  b.hook('PermissionRequest', S, { tool_name: 'Bash', tool_input: { command: 'git push origin main' } });
  assert.strictEqual((await b.steps()).pending.length, 1);
  const denial = JSON.parse(lines.find((l) => l.includes('"tool_use_id":"toolu_bash2"')));
  denial.message.content[0].tool_use_id = 'toolu_bash3';
  fs.appendFileSync(b.file, `${JSON.stringify(denial)}\n`);
  r = await b.steps({ limit: 500 });
  assert.deepStrictEqual([r.pending, r.steps.find((s) => s.id === 'toolu_bash3').status], [[], 'denied']);

  // A question nobody answered yet is pending from the transcript alone.
  const ask = JSON.parse(lines.find((l) => l.includes('"id":"toolu_ask1"')));
  ask.message.content[0].id = 'toolu_ask2';
  fs.appendFileSync(b.file, `${JSON.stringify(ask)}\n`);
  r = await b.steps();
  assert.deepStrictEqual(r.pending.map((p) => [p.kind, p.title, p.stepId]), [['question', 'Which greeting should the app print?', 'toolu_ask2']]);
  b.hook('PermissionRequest', S, { tool_name: 'AskUserQuestion', tool_input: ask.message.content[0].input });
  assert.strictEqual((await b.steps()).pending.length, 1, 'the same question, once');
});

test('new steps are announced once per burst, with a cursor only for sessions being watched', async (t) => {
  const b = box(t, { feedMs: 40, settleMs: 40 });
  const lines = FIXTURE.trim().split('\n');
  fs.writeFileSync(b.file, `${lines.slice(0, 9).join('\n')}\n`);
  const events = () => b.emitted.filter(([type]) => type === 'chat').map(([, e]) => e);

  // Nobody has opened it: the file is not parsed, the event only says there is something.
  for (let i = 0; i < 20; i++) b.hook('PreToolUse');
  assert.strictEqual(events().length, 0);
  await sleep(120);
  assert.deepStrictEqual(events(), [{ s: S, ws: WS, cursor: null, changed: 0, pending: 0 }]);
  assert.strictEqual(b.mod.open.size, 0);
  await sleep(300);
  assert.strictEqual(events().length, 1, 'quiet when nothing changes');

  // Opened: the next burst comes with a cursor that /chat/steps takes.
  const first = await b.steps();
  for (let i = 0; i < 5; i++) {
    fs.appendFileSync(b.file, `${lines[9 + i]}\n`);
    b.hook('PostToolUse');
    await sleep(5);
  }
  await sleep(150);
  const burst = events().slice(1);
  assert.ok(burst.length >= 1 && burst.length <= 2, `${burst.length} events for 5 appends: ${JSON.stringify(burst)}`);
  const last = burst[burst.length - 1];
  assert.strictEqual(last.cursor, (await b.steps()).cursor);
  assert.ok(last.changed >= 1);
  assert.deepStrictEqual((await b.steps({ after: first.cursor })).steps.map((s) => [s.id, s.status]), [['toolu_read1', 'ok'], ['toolu_edit1', 'ok']]);

  // The hook arrives before the line: found a moment later, without another hook.
  const count = events().length;
  b.hook('PostToolUse');
  await sleep(60);
  fs.appendFileSync(b.file, `${lines[14]}\n`);
  await sleep(150);
  assert.strictEqual(events().length, count + 1);

  // A dialog opening or closing is news too.
  b.hook('PermissionRequest', S, { tool_name: 'Bash', tool_input: { command: 'make' } });
  await sleep(120);
  assert.strictEqual(events()[events().length - 1].pending, 1);
  b.hook('Stop');
  await sleep(120);
  assert.strictEqual(events()[events().length - 1].pending, 0);
});

test('sessions nobody looks at are dropped from memory, oldest first', async (t) => {
  const b = box(t, { maxOpen: 2 });
  for (const n of [1, 2, 3]) {
    const file = P.join(b.project, `s${n}.jsonl`);
    fs.writeFileSync(file, FIXTURE);
    b.hook('Stop', `gw-${WS}-${n}`, { transcript_path: file });
  }
  const cursor = (await b.get('/chat/steps', { s: `gw-${WS}-1` })).cursor;
  await b.get('/chat/steps', { s: `gw-${WS}-2` });
  await b.get('/chat/steps', { s: `gw-${WS}-3` });
  assert.deepStrictEqual([...b.mod.open.keys()], [`gw-${WS}-2`, `gw-${WS}-3`]);
  // Read again from the start, it gives the same steps the same versions: the cursor holds.
  const back = await b.get('/chat/steps', { s: `gw-${WS}-1`, after: cursor });
  assert.deepStrictEqual([back.reset, back.steps.length, back.cursor], [false, 0, cursor]);
});
