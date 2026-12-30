'use strict';
// The model registry: the agent's own listing, else the table with its date.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createModels, parseLines, parseCodex, TABLES } = require('../lib/models');
const { askModels, parseClaude, parseAcp } = require('../lib/model-listing');
const { FIELDS, factsOf } = require('../lib/model-facts');
const { claudeLimits, antigravityLimits, codexLimits } = require('../lib/usage-limits');
const { BUILTINS } = require('../lib/agents');
const { createTraits } = require('../lib/agent-traits');

function registry({ out = {}, env = {}, usage = null, agentLogs = null } = {}) {
  const calls = [];
  const agents = { traits: createTraits(BUILTINS), get: (id) => BUILTINS.find((d) => d.id === id) || null, locate: async (c) => (out[c] === undefined ? null : `/bin/${c}`) };
  const runCmd = async (path, args) => { calls.push([path, ...args]); return out[path.slice(5)] === null ? { code: 1, stdout: '' } : { code: 0, stdout: out[path.slice(5)] }; };
  return { calls, models: createModels({ cfg: { env }, agents, resolvePath: async () => '', usage, agentLogs, runCmd }) };
}

test('without a CLI to ask, the table answers and says when it was checked', async () => {
  const { models, calls } = registry();
  const claude = await models.list('claude');
  assert.deepStrictEqual([claude.source, claude.verified, claude.provider, claude.custom, claude.change, claude.saved], ['table', TABLES.claude.verified, 'anthropic', true, 'command', true]);
  assert.ok(claude.models.some((m) => m.family === 'fable'));
  assert.deepStrictEqual((await models.list('codex')).source, 'table');
  const none = await models.list('opencode');
  assert.deepStrictEqual([none.source, none.models, none.custom], ['none', [], false]);
  assert.deepStrictEqual(calls, []);
  await assert.rejects(models.list('nobody'), (e) => e.status === 404);
});

test('the CLI is asked once and wins over the table; one that fails does not', async () => {
  const listing = JSON.stringify({ models: [
    { slug: 'gpt-next', display_name: 'GPT Next', visibility: 'list', context_window: 100, input_modalities: ['text'], priority: 2 },
    { slug: 'gpt-first', display_name: 'GPT First', visibility: 'list', context_window: 100, input_modalities: ['text', 'image'], priority: 1 },
    { slug: 'secret', visibility: 'hide' }] });
  const { models, calls } = registry({ out: { codex: listing, agy: 'Gemini Neon (High)\nClaude Opus 5.5 (Thinking)\n' } });
  const [a] = await Promise.all([models.list('codex'), models.list('codex')]);
  assert.deepStrictEqual(a.models.map((m) => [m.id, m.vision]), [['gpt-first', true], ['gpt-next', false]]);
  assert.deepStrictEqual(calls, [['/bin/codex', 'debug', 'models', '--bundled']]);
  const agy = await models.list('antigravity');
  assert.deepStrictEqual(agy.models.map((m) => [m.id, m.family]), [['Gemini Neon (High)', 'gemini'], ['Claude Opus 5.5 (Thinking)', 'other']]);
  assert.strictEqual((await registry({ out: { codex: null } }).models.list('codex')).source, 'table');
  const off = registry({ out: { codex: listing }, env: { GHOSTDEV_AGENT_MODELS: 'off' } });
  assert.strictEqual((await off.models.list('codex')).source, 'table');
  assert.deepStrictEqual(off.calls, []);
});

// As Claude Code 2.1.358 answers, shortened.
const CLAUDE_SAYS = JSON.stringify({ type: 'control_response', response: { subtype: 'success', response: { account: { email: 'someone@example.invalid' }, models: [
  { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)' },
  { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', supportedEffortLevels: ['low', 'high'] },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
  { value: 'claude-new-9', displayName: 'New 9' }] } } }) + '\n';

test('Claude Code lists the models of the account; the facts it leaves out are added', async () => {
  const { models, calls } = registry({ out: { claude: '{"type":"system"}\n' + CLAUDE_SAYS } });
  const list = await models.list('claude');
  assert.deepStrictEqual([list.source, list.models.map((m) => m.id)], ['cli', ['opus', 'claude-haiku-4-5-20251001', 'claude-new-9']]);
  const [opus, haiku, unknown] = list.models;
  assert.deepStrictEqual([opus.name, opus.context, opus.maxOutput, opus.efforts, opus.speed, opus.price, opus.bucket, opus.available],
    ['Opus 5.6', 1000000, 128000, ['low', 'high'], 'moderate', { in: 4, out: 20 }, 'account', true]);
  assert.deepStrictEqual([haiku.context, haiku.efforts], [200000, null]);
  assert.deepStrictEqual([unknown.context, unknown.vision, unknown.tools, unknown.price], [null, null, null, null], 'nothing is guessed');
  assert.ok(!JSON.stringify(list).includes('example.invalid'), 'the account is not passed on');
  assert.ok(calls[0].includes('--setting-sources=') && calls[0].includes('--no-session-persistence'));
  // An alias it did not list is still known.
  assert.deepStrictEqual([models.describe('claude', 'fable').known, models.describe('claude', 'fable').bucket], [true, 'model']);
  assert.strictEqual(parseClaude('nope\n{}'), null);
});

test('Antigravity: the thinking level is in the name, and each model has its bucket', async () => {
  const { models } = registry({ out: { agy: 'Fetching available models...\ngemini-4-neon-xhigh\tGemini Neon (XHigh)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n' }, usage: usageOf(agyOf(10, 70)) });
  const { models: [neon, opus, ...rest] } = await models.offer('antigravity');
  assert.deepStrictEqual([neon.effort, neon.context, neon.maxOutput, neon.bucket, neon.quota.pct], ['xhigh', 512000, null, 'gemini', 10]);
  assert.deepStrictEqual([opus.effort, opus.context, opus.bucket, opus.quota.pct, rest], ['low', null, 'other', 70, []]);
});

test('Qwen Code: the models of the sign-in in use; its limits count once a service has them', async () => {
  const model = (id, authType) => ({ modelId: `${id}(${authType})`, name: id, _meta: { baseModelId: id, authType, contextLimit: 5000, modalities: { image: true } } });
  const said = { currentModelId: 'qwen4-max(qwen-subscription)', availableModels: [model('qwen4-max', 'qwen-subscription'), model('gpt-x', 'openai')] };
  assert.deepStrictEqual(parseAcp(said), [{ id: 'qwen4-max', name: 'qwen4-max', context: 5000, vision: true }]);
  assert.deepStrictEqual(parseAcp({ availableModels: [{ modelId: 'a' }] }), [{ id: 'a', name: 'a' }]);
  assert.strictEqual(parseAcp(null), null);
  const table = await registry().models.list('qwen');
  assert.deepStrictEqual([table.source, table.models[0].id, table.models[0].maxOutput, table.models[0].available], ['table', 'qwen4-max', 262144, null]);
  assert.strictEqual(registry().models.quota('qwen', 'qwen4-max'), null);
  const usage = usageOf({ id: 'qwen', account: null, active: true, limits: [{ scope: 'window', pct: 42, resetsAt: later, state: 'ok' }] });
  assert.strictEqual(registry({ usage }).models.quota('qwen', 'qwen4-max').pct, 42);
});

test('an ACP agent is asked in two steps, and stopped', async (t) => {
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdacp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Answers the second request only when it comes after the first answer, and never ends by itself.
  const script = P.join(dir, 'acp.js');
  fs.writeFileSync(script, `let ready = false; setInterval(() => {}, 1000);
    require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l);
      const say = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
      if (m.method === 'initialize') { ready = true; console.log('noise'); say({}); }
      if (m.method === 'session/new' && ready) say({ models: { availableModels: [{ modelId: 'one', name: 'One' }] } }); });`);
  assert.deepStrictEqual(await askModels(process.execPath, { args: [script], format: 'acp' }, { baseEnv: process.env }), [{ id: 'one', name: 'One' }]);
  await assert.rejects(askModels(process.execPath, { args: ['-e', ''], format: 'acp' }, { baseEnv: process.env }), /ended early/);
});

test('the tables: every entry has only known fields, and a bucket the registry agrees with', () => {
  for (const [agent, table] of Object.entries(TABLES)) {
    assert.match(table.verified, /^\d{4}-\d\d-\d\d$/);
    for (const m of table.models) {
      for (const key of Object.keys(m)) assert.ok(key === 'id' || key === 'name' || key in FIELDS, `${agent} ${m.id} ${key}`);
      if (agent === 'antigravity') assert.strictEqual(m.bucket, m.family, m.id);
    }
  }
  assert.deepStrictEqual([factsOf('claude', 'constructor'), factsOf('codex', 'gpt-5.5'), factsOf('claude', null)], [{}, {}, {}]);
  assert.strictEqual(factsOf('claude', 'claude-opus-5-6[1m]').family, 'opus');
});

test('describe never fails: an unknown name is itself', () => {
  const { models } = registry();
  assert.deepStrictEqual(models.describe('codex', 'gpt-5.5').name, 'GPT-5.5');
  const odd = models.describe('claude', 'claude-fable-9');
  assert.deepStrictEqual([odd.known, odd.name, odd.family, odd.provider], [false, 'claude-fable-9', 'fable', 'anthropic']);
  assert.strictEqual(models.describe('gone', null).name, '');
});

const later = Math.floor(Date.now() / 1000) + 3600;
const usageOf = (...services) => ({ get: () => ({ services }) });
const claudeOf = (kept, hits = [], extra = {}) => Object.assign({ id: 'claude', name: 'Claude', account: null, active: true, limits: claudeLimits(kept, hits) }, extra);
const agyOf = (gemini, other) => ({ id: 'antigravity', account: null, active: true, limits: antigravityLimits({ gemini: { fiveHour: { pct: gemini, resetsAt: later } }, other: { fiveHour: { pct: other, resetsAt: later } } }) });
const FABLE = { kind: 'model', model: 'Fable', resetsAt: later, resetsDay: true, at: Date.now() };

test('quota: the fullest window of the account the model draws on; unknown is null', () => {
  const usage = usageOf(claudeOf({ fiveHour: { pct: 100, resetsAt: later }, sevenDay: { pct: 40, resetsAt: later } }), agyOf(10, 70));
  const { models } = registry({ usage, agentLogs: { limits: () => ({ primary: { pct: 99, resetsAt: 5 }, secondary: { pct: 20, resetsAt: later } }) } });
  assert.deepStrictEqual(models.quota('claude'), { pct: 100, resetsAt: later, exhausted: true });
  assert.strictEqual(models.quota('antigravity', 'Gemini Neon').pct, 10);
  assert.strictEqual(models.quota('antigravity', 'Claude Opus 5.5').pct, 70);
  assert.strictEqual(models.quota('codex').pct, 20, 'a window that has started over does not count');
  assert.strictEqual(models.quota('opencode'), null);
});

test('quota: the reached limit of one model takes out its family and nothing else, until it resets', async () => {
  const usage = usageOf(claudeOf({ fiveHour: { pct: 30, resetsAt: later } }, [FABLE]));
  const { models } = registry({ usage });
  for (const name of ['fable', 'claude-fable-5-2', 'Fable 5.2', 'claude-fable-9[1m]']) {
    assert.deepStrictEqual(models.quota('claude', name), { pct: 100, resetsAt: later, exhausted: true, model: 'Fable', resetsDay: true }, name);
  }
  for (const name of ['opus', 'claude-haiku-5-5', null, 'best']) assert.deepStrictEqual(models.quota('claude', name), { pct: 30, resetsAt: later, exhausted: false }, String(name));
  const offered = await models.offer('claude');
  assert.deepStrictEqual(offered.models.filter((m) => m.quota.exhausted).map((m) => m.id), ['fable', 'claude-fable-5-2']);
  assert.strictEqual(offered.quota.exhausted, false);
  // What stops everything is said first; a limit whose day is over says nothing.
  assert.strictEqual(registry({ usage: usageOf(claudeOf({ sevenDay: { pct: 100, resetsAt: later } }, [FABLE])) }).models.quota('claude', 'fable').model, undefined);
  assert.strictEqual(registry({ usage: usageOf(claudeOf({}, [Object.assign({}, FABLE, { resetsAt: later - 90000 })])) }).models.quota('claude', 'fable'), null);
});

test('quota: another account has limits of its own', () => {
  const usage = usageOf(claudeOf({}, [FABLE], { active: false }), claudeOf({ fiveHour: { pct: 5, resetsAt: later } }, [], { account: { id: 'work', name: 'Work' } }));
  const { models } = registry({ usage });
  assert.strictEqual(models.quota('claude', 'fable').exhausted, false, 'the one in use');
  assert.strictEqual(models.quota('claude', 'fable', { account: 'default' }).exhausted, true);
  assert.strictEqual(models.quota('claude', 'fable', { account: 'api-key' }), null);
});

test('the warning of the dialogs says of every model what the registry says', async () => {
  const web = await import('../../web/js/topbar/limits-model.js');
  const codex = (pct, spark) => ({ id: 'codex', account: null, active: true, limits: codexLimits([{ id: 'codex', name: null, reached: pct >= 100, windows: [{ slot: 'primary', pct, minutes: 300, resetsAt: later }] },
    { id: 'spark', name: 'GPT-5.5-Spark', reached: spark >= 100, windows: [{ slot: 'primary', pct: spark, minutes: 300, resetsAt: later }] }]) });
  const names = ['gpt-5.5', 'gpt-5.5-spark', 'claude-fable-9', 'Claude Opus 5.5 (Thinking)', 'Gemini Neon (High)', 'GPT-OSS 120B', 'something else'];
  let out = 0;
  for (const service of [claudeOf({ fiveHour: { pct: 30, resetsAt: later } }, [FABLE]), claudeOf({}, [FABLE, Object.assign({}, FABLE, { model: 'Opus' })]), claudeOf({ fiveHour: { pct: 100, resetsAt: later } }, [FABLE]),
    agyOf(100, 20), agyOf(20, 100), agyOf(100, 100), codex(20, 100), codex(100, 20)]) {
    const { models } = registry({ usage: usageOf(service) });
    const list = JSON.parse(JSON.stringify(await models.offer(service.id)));
    for (const name of [...list.models.map((m) => m.id), ...names]) {
      const warning = web.launchWarning(web.pickServices({ services: [service] }), service.id, name, list);
      const quota = models.quota(service.id, name);
      assert.strictEqual(!!warning, !!(quota && quota.exhausted), `${service.id} ${name}`);
      if (warning) out++;
    }
  }
  assert.ok(out > 20);
});

test('listings are read tolerantly', () => {
  assert.deepStrictEqual(parseLines('Available models:\n  * a/b-1\n  c  The C model\n\n').map((m) => [m.id, m.name]), [['a/b-1', 'a/b-1'], ['c', 'The C model']]);
  assert.strictEqual(parseCodex('nope'), null);
});
