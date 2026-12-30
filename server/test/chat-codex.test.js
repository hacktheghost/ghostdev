'use strict';
// Codex rollout files: which one belongs to a folder, the steps, and the state of the session.
// The fixture is made by hand from Codex's source (docs/qa/agent-parity.md, "Sources").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const codex = require('../modules/chat/codex');
const antigravity = require('../modules/chat/antigravity');
const { createLog } = require('../modules/chat/log');
const { createAgentLogs } = require('../lib/agent-logs');

const read = (name) => fs.readFileSync(P.join(__dirname, 'fixtures', 'chat', name), 'utf8');
const FIXTURE = read('codex.jsonl');
const ID = '019b0000-0000-7000-8000-00000000000';

function box(t) {
  const home = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdcodex-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { CODEX_HOME: home };
  const write = (n, cwd, { at = Date.now(), source = 'cli', body = '' } = {}) => {
    const dir = P.join(home, 'sessions', '2026', '01', '05');
    fs.mkdirSync(dir, { recursive: true });
    const path = P.join(dir, `rollout-2026-01-05T10-00-0${n}-${ID}${n}.jsonl`);
    fs.writeFileSync(path, JSON.stringify({ timestamp: '2026-01-05T10:00:00Z', type: 'session_meta', payload: { id: ID + n, cwd, source } }) + '\n' + body);
    fs.utimesSync(path, at / 1000, at / 1000);
    return path;
  };
  return { home, env, write };
}

function parsed(text) {
  const log = createLog();
  const parser = codex.createParser({ cwd: '/work/demo' });
  const kinds = {};
  let offset = 0;
  for (const l of text.split('\n').filter(Boolean)) {
    const buffer = Buffer.from(l);
    const kind = parser.line(buffer, { offset, length: buffer.length }, log);
    kinds[kind] = (kinds[kind] || 0) + 1;
    offset += buffer.length + 1;
  }
  return { log, kinds };
}

test('a rollout becomes steps, without the context Codex adds in the user\'s name', () => {
  const { log, kinds } = parsed(FIXTURE);
  assert.strictEqual(kinds.unknown, undefined);
  const steps = log.steps;
  assert.deepStrictEqual(steps.filter((s) => s.type === 'user').map((s) => [s.turn, s.text]),
    [[1, 'Add a greeting to app.js and run the tests'], [2, 'Which colour?'], [3, 'Go on']]);
  const tools = steps.filter((s) => s.type === 'tool');
  assert.deepStrictEqual(tools.map((s) => [s.tool, s.title, s.status]), [
    ['exec_command', 'cat app.js', 'ok'], ['apply_patch', 'app.js', 'ok'], ['exec_command', 'npm test', 'error'], ['exec_command', 'sleep 60', 'denied']]);
  assert.strictEqual(tools[0].output.text, 'console.log(1);\n');
  assert.strictEqual(tools[0].durationMs, 250);
  assert.deepStrictEqual(tools[1].file, { path: 'app.js', rel: 'app.js', op: 'edit', added: 2, removed: 1 });
  const question = steps.find((s) => s.type === 'question');
  assert.deepStrictEqual([question.status, question.answers], ['answered', [{ question: 'Red or blue?', answer: 'Blue' }]]);
  assert.strictEqual(steps.find((s) => s.type === 'assistant').text, 'The greeting is in; one test fails.');
  assert.deepStrictEqual(steps.filter((s) => s.type === 'system').map((s) => [s.kind, s.level]), [['interrupted', 'info'], ['error', 'error']]);
  assert.strictEqual(log.meta.model, 'gpt-6.2-sol');
  assert.strictEqual(log.usage.outputTokens, 300);
});

test('a file is named relative to the folder of the session, on Windows too', () => {
  assert.deepStrictEqual(['app.js', '/work/demo/src/a.js', '../other.js', '/etc/passwd', '/work/demo'].map((f) => codex.relInside('/work/demo', f, P.posix)), ['app.js', 'src/a.js', null, null, null]);
  assert.deepStrictEqual(['src\\a.js', 'src/a.js', 'c:\\WORK\\demo\\b.js', '..\\other.js', 'D:\\work\\demo\\a.js'].map((f) => codex.relInside('C:\\work\\demo', f, P.win32)), ['src/a.js', 'src/a.js', 'b.js', null, null]);
  assert.strictEqual(codex.relInside('\\work\\demo', 'app.js', P.win32), 'app.js', 'a folder without a drive');
});

test('details come from the lines of the file again', async () => {
  const { log } = parsed(FIXTURE);
  const at = async (ref) => Buffer.from(FIXTURE).subarray(ref.offset, ref.offset + ref.length);
  const patch = await codex.detail(log.steps.find((s) => s.tool === 'apply_patch'), at, 5000);
  assert.match(patch.diff.text, /console\.log\('hello'\)/);
  assert.match(patch.output.text, /^Success/);
  const said = await codex.detail(log.steps.find((s) => s.type === 'assistant'), at, 5000);
  assert.strictEqual(said.text.text, 'The greeting is in; one test fails.');
});

test('lines that are not known never stop the reading', () => {
  const { kinds } = parsed('{"type":"new_thing"}\nnot json\n[1]\n{"type":"response_item","payload":{"type":"future"}}\n{"type":"event_msg"}\n');
  assert.deepStrictEqual(kinds, { unknown: 3, meta: 2 });
});

test('the same lines tell the state, the context used and the limits', () => {
  const state = codex.createState();
  const seen = [];
  for (const l of FIXTURE.split('\n').filter(Boolean)) {
    state.line(Buffer.from(l));
    const { state: s, detail } = state.get();
    if (s && (!seen.length || seen[seen.length - 1][0] !== s)) seen.push([s, detail]);
  }
  assert.deepStrictEqual(seen.map((s) => s[0]), ['busy', 'input', 'busy', 'perms', 'busy', 'input', 'busy', 'error']);
  assert.strictEqual(seen[3][1], 'Red or blue?');
  const end = state.get();
  assert.strictEqual(end.limit, true);
  assert.strictEqual(end.contextPct, 10);
  assert.deepStrictEqual([end.limits.primary.pct, end.limits.secondary.pct, end.limits.plan], [62.5, 12.5, 'plus']);
});

test('a folder finds its newest rollout, never a subagent\'s, another folder\'s or one already held', async (t) => {
  const b = box(t);
  const now = Date.now();
  b.write(1, '/work/other', { at: now });
  const old = b.write(2, '/work/demo', { at: now - 60000 });
  const mine = b.write(3, '/work/demo', { at: now - 1000 });
  b.write(4, '/work/demo', { at: now, source: { subagent: { other: 'review' } } });
  assert.deepStrictEqual(await codex.locate({ env: b.env, cwd: '/work/demo' }), { path: mine, id: ID + 3 });
  assert.strictEqual((await codex.locate({ env: b.env, cwd: '/work/demo', held: new Set([mine]) })).path, old);
  assert.strictEqual(await codex.locate({ env: b.env, cwd: '/work/demo', held: new Set([mine]), since: now - 5000 }), null);
  assert.strictEqual(await codex.locate({ env: b.env, cwd: '/nowhere' }), null);
});

test('two sessions of one agent in a folder never share a record, and the past is not the present', async (t) => {
  const b = box(t);
  let clock = Date.now();
  const prompts = [], found = [];
  const logs = createAgentLogs({
    env: b.env, adapterFor: (id) => (id === 'codex' ? codex : null), cwdOf: () => '/work/demo', now: () => clock,
    found: (r, w) => found.push([r.session, w.id]), onPrompt: (s) => prompts.push(s)
  });
  const started = (turn) => JSON.stringify({ timestamp: new Date(clock).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: turn } }) + '\n';
  const a = { session: 'a', workspaceId: 'w', agent: 'codex', created: clock }, c = { session: 'c', workspaceId: 'w', agent: 'codex', created: clock };
  b.write(1, '/work/demo', { at: clock - 3600e3, body: started('old') });
  await logs.refresh([a, c]);
  assert.strictEqual(logs.get('a'), null, 'a conversation from before the session is not its own');
  const file = b.write(2, '/work/demo', { at: clock, body: started('t1') });
  clock += 5000;
  await logs.refresh([a, c]);
  assert.strictEqual(logs.where('a').path, file);
  assert.strictEqual(logs.where('c'), null);
  assert.strictEqual(logs.get('a').state, 'busy');
  assert.deepStrictEqual([prompts, found], [['a'], [['a', ID + 2]]]);
  logs.prune(new Set(['c']));
  assert.strictEqual(logs.get('a'), null);
});

test('Antigravity\'s transcript tells its state too', () => {
  const state = antigravity.createState();
  const seen = new Set();
  for (const l of read('antigravity.jsonl').split('\n').filter(Boolean)) {
    state.line(Buffer.from(l));
    seen.add(state.get().state);
  }
  assert.ok(seen.has('busy') && seen.has('input') && seen.has('perms'), [...seen].join());
});
