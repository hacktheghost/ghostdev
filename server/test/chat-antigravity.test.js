'use strict';
// Antigravity CLI chat adapter: transcript parsing, workspace-to-conversation resolution,
// path confinement, custom `agy` agents, live incremental updates and step details.
const test = require('node:test');
const assert = require('node:assert');
const { WIN, rmTree } = require('./helpers/platform');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { pathToFileURL } = require('url');
const chat = require('../modules/chat');
const adapters = require('../modules/chat/adapters');

const FIXTURE = fs.readFileSync(P.join(__dirname, 'fixtures', 'chat', 'antigravity.jsonl'), 'utf8');
const CID = '11111111-2222-4333-8444-555555555555';
const CID2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const WS = 'abcd1234';
const S = `gw-${WS}-1`;
const THROWAWAY = '/tmp/gd-agy-throwaway';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The fixture with its throwaway folder replaced by `dir`. A POSIX path goes in as text. A
// Windows path has "\\", which JSON escapes, and the fixture has JSON inside JSON strings: there
// every string is rewritten at its own depth, with the path as Antigravity would write it on
// that system (native separators; a file:// address for the places that hold one).
function adapt(fixture, dir) {
  if (!WIN) return fixture.replaceAll(THROWAWAY, dir);
  const place = (s) => s
    .replace(new RegExp(`file://${THROWAWAY}((?:/[\\w.-]+)*)`, 'g'), (all, rest) => pathToFileURL(P.join(dir, ...rest.split('/').filter(Boolean))).href)
    .replace(new RegExp(`${THROWAWAY}((?:/[\\w.-]+)*)`, 'g'), (all, rest) => P.join(dir, ...rest.split('/').filter(Boolean)));
  const walk = (value) => {
    if (typeof value === 'string') {
      if (/^\s*[[{]/.test(value)) {
        try { return JSON.stringify(walk(JSON.parse(value))); } catch (e) { /* text that only looks like JSON */ }
      }
      return place(value);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return fixture.split('\n').map((line) => (line.trim() ? JSON.stringify(walk(JSON.parse(line))) : line)).join('\n');
}

class HttpError extends Error {
  constructor(status, message, extra) { super(message); Object.assign(this, { status }, extra); }
}

function agyBox(t, options = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdagy-')));
  const appData = P.join(tmp, 'antigravity-cli');
  const wsDir = options.wsDir || P.join(tmp, 'worktree');
  fs.mkdirSync(P.join(appData, 'cache'), { recursive: true });
  fs.mkdirSync(P.join(appData, 'brain'), { recursive: true });
  fs.mkdirSync(P.join(appData, 'annotations'), { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  const routes = {};
  const listeners = {};
  const emitted = [];
  const stored = options.stored || {};
  let sessionList = options.sessions || [{ name: S, workspaceId: WS, agent: 'antigravity', cmd: 'agy', state: 'busy' }];
  const agentDefs = Object.assign({
    antigravity: { id: 'antigravity', command: 'agy', detect: 'activity' },
    claude: { id: 'claude', command: 'claude', detect: 'claude-hooks' },
    codex: { id: 'codex', command: 'codex', detect: 'activity' }
  }, options.agents);

  const app = {
    HttpError,
    cfg: { env: { ANTIGRAVITY_APP_DATA_DIR: appData, HOME: tmp } },
    store: { get: (k) => stored[k], set: (k, v) => { stored[k] = JSON.parse(JSON.stringify(v)); } },
    events: { on: (type, fn) => { listeners[type] = fn; }, emit: (type, payload) => emitted.push([type, payload]) },
    hooks: { on: () => {} },
    agents: { get: (id) => agentDefs[id] || null },
    sessions: { list: async () => sessionList },
    workspaces: {
      get: (id) => (id === WS ? { id, path: wsDir } : id === 'other123' ? { id, path: P.join(tmp, 'other-ws') } : null),
      path: (id) => (id === WS ? wsDir : id === 'other123' ? P.join(tmp, 'other-ws') : null)
    },
    route: (method, path, handler) => { routes[path] = handler; }
  };
  const mod = chat.register(app, Object.assign({ feedMs: 10, settleMs: 20, watchMs: options.watchMs ?? 0 }, options));
  // The module first, then its folder: Windows does not remove a folder with a file still open in it.
  t.after(() => { listeners.shutdown({ waitUntil() {} }); rmTree(tmp); });

  const logFile = (cid = CID, name = 'transcript_full.jsonl') => {
    const dir = P.join(appData, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    return P.join(dir, name);
  };
  const mapWorkspace = (folder, cid = CID) => {
    const file = P.join(appData, 'cache', 'last_conversations.json');
    const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    cur[folder] = cid;
    fs.writeFileSync(file, JSON.stringify(cur));
  };
  const get = (path, query = {}) => routes[path](null, null, new URLSearchParams(query));
  return {
    tmp, appData, wsDir, app, mod, emitted, stored, listeners, logFile, mapWorkspace, get,
    setSessions: (next) => { sessionList = next; },
    steps: (query = {}) => get('/chat/steps', Object.assign({ s: S }, query)),
    step: (id, query = {}) => get('/chat/step', Object.assign({ s: S, id }, query))
  };
}

const refuses = (promise, status, code) => assert.rejects(promise, (e) => e.status === status && e.code === code);
const byType = (steps) => steps.reduce((n, s) => Object.assign(n, { [s.type]: (n[s.type] || 0) + 1 }), {});

test('adapters.forAgent selects antigravity for built-in antigravity and custom agy commands only', () => {
  assert.strictEqual(adapters.byId('antigravity').id, 'antigravity');
  assert.strictEqual(adapters.forAgent({ id: 'antigravity', command: 'agy', detect: 'activity' }).id, 'antigravity');
  assert.strictEqual(adapters.forAgent({ id: 'my-agy', command: 'agy', detect: 'activity' }).id, 'antigravity');
  assert.strictEqual(adapters.forAgent({ id: 'my-agy', command: '/home/user/.local/bin/agy', detect: 'activity' }).id, 'antigravity');
  assert.strictEqual(adapters.forAgent({ id: 'win-agy', command: 'C:\\Users\\dev\\bin\\agy.exe', detect: 'activity' }).id, 'antigravity');
  assert.strictEqual(adapters.forAgent({ id: 'from-cmd' }, 'agy').id, 'antigravity');
  assert.strictEqual(adapters.forAgent({ id: 'hooked-agy', command: 'agy', detect: 'claude-hooks' }), null);
  assert.strictEqual(adapters.forAgent({ id: 'claude', command: 'claude', detect: 'claude-hooks' }), null);
  assert.strictEqual(adapters.forAgent({ id: 'codex', command: 'codex', detect: 'activity' }), null);
});

test('an Antigravity transcript maps to the step model without inventing missing fields', async (t) => {
  const b = agyBox(t);
  const adapted = adapt(FIXTURE, b.wsDir);
  fs.writeFileSync(b.logFile(CID), adapted);
  b.mapWorkspace(b.wsDir, CID);
  fs.writeFileSync(P.join(b.appData, 'annotations', `${CID}.pbtxt`), 'title:"Greeting script in hello.js"  marked_as_unread:false\n');

  const r = await b.steps({ limit: 500 });
  assert.strictEqual(r.adapter, 'antigravity');
  assert.strictEqual(r.agent, 'antigravity');
  assert.strictEqual(Object.values(r.transcript.lines).reduce((a, n) => a + n, 0), adapted.trim().split('\n').length);
  assert.deepStrictEqual(r.transcript.lines, { user: 4, assistant: 11, 'tool-result': 11, system: 1, unknown: 1 });
  assert.deepStrictEqual(byType(r.steps), { user: 4, thinking: 1, assistant: 1, tool: 9, question: 2, system: 1, unknown: 1 });

  const of = (id) => r.steps.find((s) => s.id === id);

  // USER_INPUT is unwrapped from <USER_REQUEST> without <ADDITIONAL_METADATA> or <USER_SETTINGS_CHANGE>.
  const prompt = of('s0');
  assert.deepStrictEqual([prompt.type, prompt.kind, prompt.origin, prompt.turn], ['user', 'prompt', 'human', 1]);
  assert.strictEqual(prompt.text, "Create hello.js with console.log('hi'), edit it to print 'hello', and run it with node.");

  // Thinking carries text, model and response usage, without an invented durationMs or cacheWriteTokens.
  const thinking = of('s1.think');
  assert.strictEqual(thinking.type, 'thinking');
  assert.match(thinking.text, /Create hello\.js/);
  assert.strictEqual('durationMs' in thinking, false);
  assert.deepStrictEqual(thinking.usage, { inputTokens: 12278, outputTokens: 151, cacheReadTokens: 0 });
  assert.strictEqual('usage' in of('t2'), false, 'usage is attached to the first step of the response only');

  // write_file and edit_file carry workspace-relative paths, line counts and synthesized diffs.
  const write = of('t2');
  assert.deepStrictEqual(write.file, { path: P.join(b.wsDir, 'hello.js'), rel: 'hello.js', op: 'create', added: 1, removed: 0 });
  assert.strictEqual(write.durationMs, 1000);
  const edit = of('t4');
  assert.deepStrictEqual(edit.file, { path: P.join(b.wsDir, 'hello.js'), rel: 'hello.js', op: 'edit', added: 2, removed: 1 });
  const editDetail = await b.step('t4');
  assert.strictEqual(editDetail.detail.diff.text, "@@ -1,1 +1,2 @@\n-console.log('hi');\n+console.log('hello');\n+console.log('world');");

  // Commands: exit 0 is ok, non-zero exit_code (even with status DONE) is error, CANCELED is denied.
  const runOk = of('t6');
  assert.deepStrictEqual([runOk.status, runOk.title, runOk.durationMs], ['ok', 'Run hello.js with Node', 2000]);
  assert.match(runOk.output.text, /hello\nworld/);
  assert.deepStrictEqual([of('t11').status, of('t12').status], ['ok', 'error']);
  assert.strictEqual(of('t14').status, 'error');
  assert.strictEqual(of('t16').status, 'denied');

  // Secrets in tool inputs and outputs are redacted.
  const dump = JSON.stringify(r.steps) + JSON.stringify(await b.step('t14'));
  assert.ok(!dump.includes('abcdef1234567890'));
  assert.ok(!dump.includes('supersecretvalue123'));

  // ask_question maps empty headless output to dismissed and A1: <choice> to answered.
  const dismissed = of('t18');
  assert.deepStrictEqual([dismissed.type, dismissed.status, dismissed.answers], ['question', 'dismissed', null]);
  const answered = of('t20');
  assert.deepStrictEqual([answered.type, answered.status, answered.questions[0].options.map((o) => o.label)], ['question', 'answered', ['Hello', 'Howdy']]);
  assert.deepStrictEqual(answered.answers, [{ question: 'Which greeting?', answer: 'Hello' }]);

  // Background RUNNING tool step is completed when its task SYSTEM_MESSAGE arrives, and starts a notification turn.
  const bg = of('t22');
  assert.deepStrictEqual([bg.status, bg.durationMs], ['ok', 5000]);
  assert.match(bg.output.text, /# pass 4/);
  assert.deepStrictEqual([of('s23').kind, of('s23').origin, of('s23').turn], ['notification', 'task-notification', 3]);
  assert.deepStrictEqual([of('s24').kind, of('s24').origin, of('s24').turn], ['message', 'peer', 4]);

  // Media items are counted as images without reading or serving their URI.
  assert.strictEqual(of('t26').output.images, 1);

  // Unknown line types stay as unknown steps; missing session fields stay null (never invented).
  const unknown = r.steps.find((s) => s.type === 'unknown');
  assert.deepStrictEqual([unknown.reason, unknown.lineType], ['unknown-type', 'FUTURE_STEP_KIND']);
  assert.strictEqual(r.usage.costUsd, null);
  assert.strictEqual(r.usage.cacheWriteTokens, 0);
  assert.strictEqual(r.usage.responses, 11);
  assert.deepStrictEqual(r.meta, { title: 'Greeting script in hello.js', model: 'gemini-4-hydrogen-low', permissionMode: null });
});

test('custom agents with command agy and fallbacks (history.jsonl, conversation_metadata.json) resolve cleanly', async (t) => {
  const b = agyBox(t, {
    agents: { 'team-agy': { id: 'team-agy', command: '/opt/bin/agy', detect: 'activity' } },
    sessions: [{ name: S, workspaceId: WS, agent: 'team-agy', cmd: 'agy', state: 'input' }]
  });
  const lines = FIXTURE.trim().split('\n');
  fs.writeFileSync(b.logFile(CID), `${lines.slice(0, 3).join('\n')}\n`);

  // Before any mapping exists for this workspace: 404 chat.noTranscript.
  await refuses(b.steps(), 404, 'chat.noTranscript');

  // Conversation mapped in another workspace is never read for this workspace.
  b.mapWorkspace(P.join(b.tmp, 'other-ws'), CID);
  await refuses(b.steps(), 404, 'chat.noTranscript');

  // Fallback to conversation_metadata.json (ignoring is_internal subagent entries).
  fs.writeFileSync(b.logFile(CID2), `${lines.slice(0, 8).join('\n')}\n`);
  fs.writeFileSync(P.join(b.appData, 'cache', 'conversation_metadata.json'), JSON.stringify({
    conversations: {
      [CID]: { is_internal: true, summary: { ID: CID, Title: 'Internal subagent', WorkspaceURIs: [pathToFileURL(b.wsDir).href] } },
      [CID2]: { is_internal: false, last_modified_time: '2026-12-29T09:35:00Z', summary: { ID: CID2, Title: 'Metadata title', WorkspaceURIs: [pathToFileURL(b.wsDir).href] } }
    }
  }));

  const r = await b.steps();
  assert.deepStrictEqual([r.agent, r.adapter, r.meta.title, r.total], ['team-agy', 'antigravity', 'Metadata title', 6]);
  const listed = await b.get('/chat/sessions', { ws: WS });
  assert.deepStrictEqual(listed.map((s) => [s.s, s.agent, s.adapter, s.available]), [[S, 'team-agy', 'antigravity', true]]);

  // Fallback to history.jsonl when neither last_conversations.json nor metadata names the folder.
  const b2 = agyBox(t);
  fs.writeFileSync(b2.logFile(CID), `${lines.slice(0, 3).join('\n')}\n`);
  fs.writeFileSync(P.join(b2.appData, 'history.jsonl'), `${JSON.stringify({ display: 'hi', timestamp: 1, workspace: b2.wsDir, conversationId: CID })}\n`);
  assert.strictEqual((await b2.steps()).total, 3);
});

test('path confinement refuses traversal ids, symlinks outside brain, and missing transcripts', async (t) => {
  const b = agyBox(t);
  const outside = P.join(b.tmp, 'outside.jsonl');
  fs.writeFileSync(outside, FIXTURE);

  // Non-UUID traversal keys in last_conversations.json are ignored.
  b.mapWorkspace(b.wsDir, '../../../outside');
  await refuses(b.steps(), 404, 'chat.noTranscript');

  // A symlinked conversation directory or transcript escaping brain/ is refused.
  fs.symlinkSync(P.dirname(outside), P.join(b.appData, 'brain', CID));
  b.mapWorkspace(b.wsDir, CID);
  await refuses(b.steps(), 404, 'chat.noTranscript');
  fs.rmSync(P.join(b.appData, 'brain', CID));

  const realLog = b.logFile(CID);
  fs.symlinkSync(outside, realLog);
  await refuses(b.steps(), 404, 'chat.noTranscript');
  fs.rmSync(realLog);

  // Valid transcript works; once removed on disk after being remembered, answers chat.transcriptMissing.
  fs.writeFileSync(realLog, `${FIXTURE.trim().split('\n')[0]}\n`);
  assert.strictEqual((await b.steps()).total, 1);
  fs.rmSync(realLog);
  await refuses(b.steps(), 404, 'chat.transcriptMissing');
});

test('live appends, pending questions, and conversation switches work without hooks', async (t) => {
  const b = agyBox(t, { watchMs: 30, feedMs: 15, settleMs: 15 });
  const lines = FIXTURE.trim().split('\n');
  const file = b.logFile(CID);
  // Start with a prompt and an unanswered ask_question (line 0 + line 17).
  fs.writeFileSync(file, `${lines[0]}\n${lines[17]}\n`);
  b.mapWorkspace(b.wsDir, CID);

  const first = await b.steps();
  assert.deepStrictEqual(first.pending.map((p) => [p.kind, p.tool, p.title, p.stepId]), [['question', 'ask_question', 'Which greeting?', 't18']]);

  // Appending the answer clears pending and emits a `chat` event via the open-session watcher.
  fs.appendFileSync(file, `${lines[18]}\n`);
  const chatEvents = () => b.emitted.filter(([type]) => type === 'chat').map(([, e]) => e);
  for (let i = 0; i < 80 && !chatEvents().length; i++) await sleep(25);
  assert.ok(chatEvents().length >= 1);
  const delta = await b.steps({ after: first.cursor });
  assert.deepStrictEqual([delta.pending.length, delta.steps.map((s) => [s.id, s.status])], [0, [['t18', 'dismissed']]]);

  // When a running session starts a new conversation in the same workspace, the cursor resets;
  // once a session has exited and a second session starts, the first keeps its own transcript.
  const file2 = b.logFile(CID2);
  fs.writeFileSync(file2, `${lines[0]}\n`);
  const S2 = `gw-${WS}-2`;
  b.setSessions([
    { name: S, workspaceId: WS, agent: 'antigravity', cmd: 'agy', state: 'done' },
    { name: S2, workspaceId: WS, agent: 'antigravity', cmd: 'agy', state: 'busy' }
  ]);
  b.mapWorkspace(b.wsDir, CID2);
  assert.strictEqual((await b.get('/chat/steps', { s: S2 })).total, 1);
  assert.strictEqual((await b.steps()).total, 2, 'finished session S1 keeps CID');
});

test('a session list from before the second session started cannot move the first one to its conversation', async (t) => {
  const b = agyBox(t);
  const lines = FIXTURE.trim().split('\n');
  fs.writeFileSync(b.logFile(CID), `${lines[0]}\n${lines[17]}\n${lines[18]}\n`);
  b.mapWorkspace(b.wsDir, CID);
  assert.strictEqual((await b.steps()).total, 2);

  // The first session has finished and a second one has begun its own conversation, while a
  // "sessions" event still carries the list from before: only the first session, still busy.
  const before = [{ name: S, workspaceId: WS, agent: 'antigravity', cmd: 'agy', state: 'busy' }];
  const S2 = `gw-${WS}-2`;
  fs.writeFileSync(b.logFile(CID2), `${lines[0]}\n`);
  b.setSessions([
    { name: S, workspaceId: WS, agent: 'antigravity', cmd: 'agy', state: 'done' },
    { name: S2, workspaceId: WS, agent: 'antigravity', cmd: 'agy', state: 'busy' }
  ]);
  b.mapWorkspace(b.wsDir, CID2);
  b.listeners.sessions(before);
  assert.strictEqual((await b.steps()).total, 2, 'the finished session keeps its conversation');
  assert.strictEqual((await b.get('/chat/steps', { s: S2 })).total, 1);
});

test('malformed lines, multi-edit diffs and oversized lines never stop reading', async (t) => {
  const b = agyBox(t, { tail: { chunk: 128, maxLine: 400 } });
  const file = b.logFile(CID);
  const multiEdit = JSON.stringify({
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-29T09:40:00Z',
    model: 'gemini-4-hydrogen-low', tool_calls: [{
      name: 'edit_file',
      args: { Path: P.join(b.wsDir, 'a.js'), Edits: [{ Target: 'const a = 1;', Replacement: 'const a = 2;' }, { Target: 'const b = 1;', Replacement: 'const b = 2;\nconst c = 3;' }] }
    }]
  });
  const multiRes = JSON.stringify({
    step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-29T09:40:01Z',
    content: 'Created At: 2026-12-29T03:40:00-06:00\nCompleted At: 2026-12-29T03:40:01-06:00\nUpdated file.'
  });
  const odd = [
    'null', '[1,2]', '"str"', '{bad json', '   ', 'X'.repeat(500),
    '{"type":"USER_INPUT"}', '{"type":"PLANNER_RESPONSE","tool_calls":[null,7]}',
    '{"type":"GENERIC","step_index":99,"content":"orphan result"}', '{"type":"SYSTEM_MESSAGE","content":"plain notice"}',
    multiEdit, multiRes,
    '{"step_index":30,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-29T09:40:02Z","content":"still readable"}'
  ];
  fs.writeFileSync(file, `${odd.join('\n')}\n`);
  b.mapWorkspace(b.wsDir, CID);

  const r = await b.steps({ limit: 500 });
  assert.strictEqual(r.steps[r.steps.length - 1].text, 'still readable');
  assert.strictEqual(Object.values(r.transcript.lines).reduce((a, n) => a + n, 0), odd.length);
  const editStep = r.steps.find((s) => s.id === 't2');
  assert.deepStrictEqual([editStep.file.added, editStep.file.removed], [3, 2]);
  const diff = (await b.step('t2')).detail.diff.text;
  assert.match(diff, /-const a = 1;\n\+const a = 2;/);
  assert.match(diff, /\+const c = 3;/);
});

test('the Antigravity fixture contains no private paths, tokens or account details', () => {
  assert.ok(!/\/home\/|dev@|gmail\.com|ya29\.|1\/\/|AIza|req_vrtx_/.test(FIXTURE));
  for (const raw of FIXTURE.trim().split('\n')) {
    const o = JSON.parse(raw);
    for (const tc of o.tool_calls || []) {
      const p = tc.args && tc.args.Path;
      if (p) assert.ok(p.startsWith(`${THROWAWAY}/`), `unexpected path in fixture: ${p}`);
    }
  }
});
