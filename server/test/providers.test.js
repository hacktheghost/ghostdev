'use strict';
// Model providers without a server: the catalog, prices and hours, the ledger, what each CLI is
// started with, the client against a stand-in, and the limits. No provider is ever asked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { PRESETS, presetOf, cleanProvider, cleanUrl } = require('../lib/providers/catalog');
const { isPeak, nextChange, costOf, modelOf, startOfMonth } = require('../lib/providers/pricing');
const { createLedger, report, byDay, csv } = require('../lib/providers/ledger');
const { DRIVERS, driversFor } = require('../lib/providers/drivers');
const { testMessage, readBalance, clean } = require('../lib/providers/client');
const { createProviders } = require('../lib/providers');
const { assertWindowsLaunch } = require('../lib/launch');
const { createFakeProvider } = require('./helpers/fake-provider');
const { assertMode, rmTree } = require('./helpers/platform');

const KEY = 'sk-standin-0123456789abcdef';
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what || ''} ${a} is not ${b}`);
const tmpDir = () => fs.mkdtempSync(P.join(os.tmpdir(), 'gd-prov-'));
const utc = (text) => Date.parse(`${text}Z`);
const fresh = (over = {}) => cleanProvider(Object.assign({ preset: 'deepseek' }, over));

test('every preset is complete, says when it was read and is taken by its own check', () => {
  for (const p of PRESETS.filter((x) => x.id !== 'other')) {
    assert.match(p.readOn, /^\d{4}-\d{2}-\d{2}$/, p.id);
    assert.ok(p.docs.startsWith('https://') && p.checked === 'docs', p.id);
    if (p.local) continue;
    const made = cleanProvider({ preset: p.id });
    assert.ok(made.models.some((m) => m.id === made.model), p.id);
    for (const m of p.models) if (m.price) assert.ok(m.price.cached <= m.price.in && m.price.in <= m.price.out, m.id);
  }
  assert.throws(() => cleanProvider({ preset: 'ollama' }), (e) => e.extra.code === 'provider.badField', 'a local one needs a model named');
  assert.strictEqual(cleanProvider({ preset: 'ollama', models: [{ id: 'qwen3-coder:30b' }] }).model, 'qwen3-coder:30b');
});

test('what a user may write: addresses, models, hours, caps', () => {
  const refuses = (body, field, code = 'provider.badField') => assert.throws(() => fresh(body), (e) => e.status === 400 && e.extra.code === code && (!field || e.extra.params.field === field), JSON.stringify(body));
  for (const url of ['ftp://x.example', 'https://user:pw@x.example', 'https://x.example/?key=1', 'nonsense', 'javascript:alert(1)']) refuses({ api: { anthropic: url } }, 'anthropic');
  refuses({ api: { anthropic: 'http://api.example.com' } }, 'anthropic', 'provider.insecureUrl');
  for (const url of ['http://localhost:11434', 'http://127.0.0.1:1', 'http://192.168.1.5:80', 'http://[::1]:80', 'http://box.lan']) assert.ok(cleanUrl(url, 'x'), url);
  for (const url of ['http://127.0.0.1.evil.example', 'http://172.32.0.1', 'http://10.evil.example']) assert.throws(() => cleanUrl(url, 'x'), url);
  refuses({ api: { anthropic: null, openai: null } }, 'api');
  refuses({ models: [] }, 'models');
  refuses({ models: [{ id: 'a' }, { id: 'a' }] }, 'models');
  refuses({ models: [{ id: '--evil' }] }, 'models');
  refuses({ model: 'not-there' }, 'model');
  refuses({ caps: { day: -1 } }, 'caps');
  refuses({ caps: { day: 'lots' } }, 'caps');
  refuses({ peak: { windows: [[600, 60]], days: [1], factor: 0.5 } }, 'peak');
  refuses({ driver: 'codex' }, 'driver');
  refuses({ name: ' \n ' }, 'name');
  assert.deepStrictEqual(fresh({ caps: { day: 5 } }).caps, { day: 5, month: 30 });
  assert.strictEqual(fresh({ caps: { day: null } }).caps.day, null);
  assert.strictEqual(fresh({ models: [{ id: 'a', price: { in: 1 } }] }).models[0].price, null, 'half a price is none');
  assert.deepStrictEqual(Object.keys(fresh({ evil: 1, key: KEY })).filter((k) => k === 'evil' || k === 'key'), []);
});

test('peak hours in UTC, and when they change', () => {
  const { peak } = presetOf('deepseek');
  assert.ok(isPeak(peak, utc('2026-12-30T01:00:00')) && isPeak(peak, utc('2026-12-30T03:59:59')) && isPeak(peak, utc('2026-12-30T09:59:00')));
  for (const t of ['2026-12-30T00:59:59', '2026-12-30T04:00:00', '2026-12-30T10:00:00', '2027-01-02T02:00:00', '2027-01-03T07:00:00']) assert.ok(!isPeak(peak, utc(t)), t);
  assert.strictEqual(nextChange(peak, utc('2026-12-30T02:00:00')), utc('2026-12-30T04:00:00'));
  assert.strictEqual(nextChange(peak, utc('2026-12-30T05:00:00')), utc('2026-12-30T06:00:00'));
  assert.strictEqual(nextChange(peak, utc('2027-01-01T11:00:00')), utc('2027-01-04T01:00:00'), 'over the weekend');
  assert.strictEqual(nextChange(null, 0), null);
});

test('the price of an answer: cached input, output, off-peak, unknown', () => {
  const p = fresh();
  const flash = p.models[0], pro = p.models[1];
  const tokens = { hit: 1e6, miss: 1e6, out: 1e6 };
  const peak = utc('2026-12-30T02:00:00'), off = utc('2026-12-30T12:00:00');
  near(costOf(flash, tokens, { peak: p.peak, at: peak }), 0.006 + 0.3 + 1.2);
  near(costOf(flash, tokens, { peak: p.peak, at: off }), (0.006 + 0.3 + 1.2) / 2);
  near(costOf(pro, tokens, { peak: p.peak, at: peak }), 0.044 + 1.32 + 3.96);
  near(costOf({ price: { in: 1, cached: null, out: 2 } }, tokens), 4, 'no price for the cache: the full one');
  assert.strictEqual(costOf({ price: null }, tokens), null);
  assert.strictEqual(costOf(null, tokens, { free: true }), 0);
  const { aliases } = presetOf('deepseek');
  assert.strictEqual(modelOf(p, 'deepseek-flash[1m]', aliases).id, 'deepseek-flash');
  assert.strictEqual(modelOf(p, 'claude-opus-5-6', aliases).id, 'deepseek-v4-pro');
  assert.strictEqual(modelOf(p, 'claude-haiku-4-5', aliases).id, 'deepseek-flash');
  assert.strictEqual(modelOf(p, 'gpt-9', aliases), null);
});

test('the ledger: one line per answer, a later one replaces it, read back after a restart', () => {
  const dir = tmpDir();
  try {
    const at = new Date(2026, 11, 30, 12).getTime();
    const now = () => at;
    const entry = (i, more) => Object.assign({ i, t: at, m: 'deepseek-flash', h: 10, n: 20, o: 5, u: 0.5, p: 1, x: 'cli', s: 's1', w: 'w1', wn: 'One' }, more);
    let ledger = createLedger({ dir, now });
    assert.ok(ledger.put(entry('a')));
    assert.ok(!ledger.put(entry('a')), 'nothing new');
    assert.ok(ledger.put(entry('a', { o: 50, u: 0.75 })));
    ledger.put(entry('b', { t: at - 86400000, u: null, wn: '=HYPERLINK("x")', w: 'w2', k: 'm1', kn: 'Mission, one' }));
    ledger.put(entry('rest', { x: 'rest', r: 0, u: 0.1 }));
    assert.ok(!ledger.put(entry('old', { t: startOfMonth(at, 3) })), 'too long ago');
    ledger = createLedger({ dir, now });
    const { total, workspaces, missions } = report(ledger.all(), 0);
    assert.deepStrictEqual([total.requests, total.out, total.unpriced], [2, 60, 1]);
    near(total.usd, 0.85);
    assert.deepStrictEqual(workspaces.map((w) => [w.name, w.requests]), [['One', 1], ['=HYPERLINK("x")', 1]]);
    assert.strictEqual(missions[0].name, 'Mission, one');
    const days = byDay(ledger.all(), 7, at);
    assert.strictEqual(days.length, 7);
    assert.deepStrictEqual(days.slice(-2).map((d) => d.requests), [1, 1]);
    const text = csv(ledger.all(), 0);
    assert.match(text, /^date,model,session,workspace,mission,requests,/);
    assert.ok(text.includes('"\'=HYPERLINK(""x"")"') && text.includes('"Mission, one"'), text);
    assertMode(P.join(dir, 'spend-2026-12.jsonl'), 0o600);
  } finally { rmTree(dir); }
});

test('Claude Code as the driver: the provider named, everything of another account blank', () => {
  const p = fresh();
  const home = P.join('/state', 'providers', 'deepseek', 'claude');
  const env = DRIVERS.claude.env({ provider: p, preset: presetOf('deepseek'), key: KEY, home, model: 'deepseek-v4-pro' });
  assert.strictEqual(env.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic');
  assert.strictEqual(env.ANTHROPIC_AUTH_TOKEN, KEY);
  assert.strictEqual(env.CLAUDE_CONFIG_DIR, home);
  for (const name of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL']) assert.strictEqual(env[name], 'deepseek-v4-pro[1m]', name);
  assert.strictEqual(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'deepseek-flash');
  assert.strictEqual(env.CLAUDE_CODE_SUBAGENT_MODEL, 'deepseek-flash');
  assert.strictEqual(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '786432');
  assert.strictEqual(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, '1');
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) assert.strictEqual(env[name], '', name);
  assert.deepStrictEqual(driversFor(p), ['claude', 'qwen']);
  assert.deepStrictEqual(driversFor(cleanProvider({ preset: 'zai' })), ['claude']);
  const local = cleanProvider({ preset: 'ollama', models: [{ id: 'small', context: 65536 }] });
  const its = DRIVERS.claude.env({ provider: local, preset: presetOf('ollama'), key: null, home, model: null });
  assert.strictEqual(its.ANTHROPIC_AUTH_TOKEN, 'ollama');
  assert.strictEqual(its.ANTHROPIC_MODEL, 'small');
  assert.strictEqual(its.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000');
});

test('Qwen Code as the driver, and the names on a command line', () => {
  const env = DRIVERS.qwen.env({ provider: fresh(), preset: presetOf('deepseek'), key: KEY, home: '/h', model: null });
  assert.deepStrictEqual([env.OPENAI_BASE_URL, env.OPENAI_API_KEY, env.OPENAI_MODEL, env.QWEN_HOME], ['https://api.deepseek.com', KEY, 'deepseek-flash', '/h']);
  assert.strictEqual(env.QWEN_CODE_SYSTEM_SETTINGS_PATH, P.join('/h', 'system-settings.json'));
  // Arguments are never parsed by a shell (run-agent.sh reads them from files; the session host
  // starts the program itself), and an npm CLI on Windows is a batch file: cmd.exe takes these names.
  const argv = ['C:\\npm\\claude.cmd', '--model', 'deepseek-flash[1m]', '--permission-mode', 'auto'];
  assertWindowsLaunch({ name: 'DeepSeek' }, argv, null);
  assert.throws(() => assertWindowsLaunch({ name: 'DeepSeek' }, argv.concat('100% & more'), null), (e) => e.extra.code === 'agent.batchArgument');
});

test('Qwen Code: the address stands above what a repository says, and holds no key', async () => {
  const dir = tmpDir();
  try {
    await DRIVERS.qwen.prepare(dir, { provider: fresh() });
    const text = fs.readFileSync(P.join(dir, 'system-settings.json'), 'utf8');
    const s = JSON.parse(text);
    assert.strictEqual(s.env.OPENAI_BASE_URL, 'https://api.deepseek.com');
    assert.deepStrictEqual([s.security.auth.selectedType, s.security.auth.baseUrl], ['openai', 'https://api.deepseek.com']);
    assert.ok(s.modelProviders.openai.every((m) => m.baseUrl === 'https://api.deepseek.com' && m.envKey === 'OPENAI_API_KEY'));
    assert.ok(!text.includes(KEY));
  } finally { rmTree(dir); }
});

test('the first start: no questions, and only the folder ghostdev trusts', async () => {
  const dir = tmpDir();
  try {
    const file = P.join(dir, '.claude.json');
    fs.writeFileSync(file, JSON.stringify({ mine: 1, projects: { '/a': { x: 1 } } }));
    await DRIVERS.claude.prepare(dir, { trustedDir: '/a' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file)), { mine: 1, hasCompletedOnboarding: true, projects: { '/a': { x: 1, hasTrustDialogAccepted: true } } });
    await DRIVERS.claude.prepare(dir, { trustedDir: null });
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file)).projects), ['/a']);
    fs.writeFileSync(file, '{broken');
    await assert.rejects(DRIVERS.claude.prepare(dir, {}), 'a file it cannot read is not replaced');
  } finally { rmTree(dir); }
});

test('the client: an answer, and an error for each thing that can be wrong', async () => {
  const fake = createFakeProvider({ key: KEY });
  const url = await fake.start();
  try {
    const ask = (more = {}) => testMessage(Object.assign({ kind: 'anthropic', base: `${url}/anthropic`, key: KEY, model: 'deepseek-flash' }, more));
    const ok = await ask();
    assert.deepStrictEqual([ok.ok, ok.text, ok.tokens], [true, 'OK', { hit: 4000, miss: 1000, out: 200 }]);
    assert.deepStrictEqual((await ask({ kind: 'openai', base: url })).tokens, { hit: 4000, miss: 1000, out: 200 }, 'the same from the other API');
    assert.strictEqual((await ask({ key: 'sk-other-000000000000' })).code, 'badKey');
    assert.strictEqual((await ask({ base: `${url}/nothing/here` })).ok, true, 'any path that ends the same');
    assert.strictEqual((await ask({ kind: 'openai', base: `${url}/x`, model: 'm' })).ok, true);
    for (const [mode, code] of [['noBalance', 'noBalance'], ['rateLimit', 'rateLimit'], ['badModel', 'badModel'], ['broken', 'server'], ['html', 'wrongUrl'], ['redirect', 'wrongUrl']]) {
      fake.set({ mode });
      const r = await ask();
      assert.deepStrictEqual([r.ok, r.code], [false, code], mode);
      assert.ok(!JSON.stringify(r).includes(KEY) && !JSON.stringify(r).includes('cdef'), mode);
    }
    fake.set({ mode: 'ok', text: `your key is ${KEY}` });
    assert.strictEqual((await ask()).text, 'your key is [key]');
    assert.strictEqual((await ask({ base: 'http://127.0.0.1:1' })).code, 'network');
    assert.strictEqual(clean('api key: ****cdef is invalid'), 'api key: [key] is invalid');

    const balance = () => readBalance({ kind: 'deepseek', url: `${url}/user/balance`, key: KEY });
    assert.deepStrictEqual(await balance(), { ok: true, usable: true, list: [{ currency: 'USD', total: 12.34, granted: 2, toppedUp: 10.34 }] });
    for (const [mode, code] of [['forbidden', 'denied'], ['broken', 'server'], ['odd', 'unreadable']]) { fake.set({ balanceMode: mode }); assert.strictEqual((await balance()).code, code, mode); }
    fake.set({ balanceMode: 'ok', balance: { data: { available_balance: 5.5, voucher_balance: 1, cash_balance: 4.5 } } });
    assert.deepStrictEqual((await readBalance({ kind: 'moonshot', url: `${url}/user/balance`, key: KEY })).list, [{ currency: 'USD', total: 5.5, granted: 1, toppedUp: 4.5 }]);
    fake.set({ balance: { data: { total_credits: 10, total_usage: 4 } } });
    assert.deepStrictEqual((await readBalance({ kind: 'openrouter', url: `${url}/user/balance`, key: KEY })).list, [{ currency: 'USD', total: 6, granted: null, toppedUp: null }]);
  } finally { await fake.stop(); }
});

// ---- with the module, a store in memory and a clock --------------------------------------

function rig({ clients = 0 } = {}) {
  const stateDir = tmpDir();
  const data = {}, notices = [], sessions = [];
  const clock = { at: new Date(2026, 11, 30, 12).getTime() };
  const store = { get: (k) => data[k], set: (k, v) => { data[k] = v; }, update: (k, fn) => { data[k] = fn(data[k]); } };
  const claude = require('../lib/agents').BUILTINS.find((d) => d.id === 'claude'), qwen = require('../lib/agents').BUILTINS.find((d) => d.id === 'qwen');
  const agents = { builtin: (id) => ({ claude, qwen })[id] || null, taken: (id) => ['claude', 'qwen'].includes(id), locate: async (id) => (id === 'claude' ? '/bin/claude' : null) };
  const launches = { all: () => sessions, get: (s) => sessions.find((r) => r.session === s) || null, runDir: (s) => P.join(stateDir, 'run', s) };
  const make = () => createProviders({
    cfg: { stateDir, env: {} }, store, events: { emit() {}, clientCount: () => clients }, notices: { add: (n) => notices.push(n) },
    launches, agents: () => agents, workspaces: () => ({ get: (id) => ({ name: `Workspace ${id}` }) }), now: () => clock.at, readDelayMs: 1
  });
  return { stateDir, data, notices, sessions, clock, make, providers: make(), end() { rmTree(stateDir); } };
}

test('caps: a warning at 80 %, the refusal at the cap, both told once, and the next day', async () => {
  const fake = createFakeProvider({ key: KEY });
  const url = await fake.start();
  const r = rig();
  try {
    const { providers } = r;
    const heard = [];
    providers.onBudget((b) => heard.push(`${b.by} ${b.state}`));
    await providers.save({ preset: 'deepseek', key: KEY, api: { anthropic: `${url}/anthropic`, openai: url }, caps: { day: 1, month: 10 }, peak: null });
    assert.strictEqual(providers.budget('deepseek').state, 'ok');
    providers.admit('deepseek');
    // 1 M of output at 1.20: a test of 700k tokens costs 0.84.
    fake.set({ usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 700000 } });
    const first = await providers.test({ id: 'deepseek' });
    near(first.usd, 0.84);
    assert.deepStrictEqual([providers.budget('deepseek').state, providers.budget('deepseek').day.pct], ['warn', 84]);
    providers.admit('deepseek');
    r.clock.at += 1000;
    await providers.test({ id: 'deepseek' });
    const b = providers.budget('deepseek');
    assert.deepStrictEqual([b.state, b.by], ['reached', 'day']);
    assert.throws(() => providers.admit('deepseek'), (e) => e.status === 409 && e.extra.code === 'provider.capDay' && e.extra.params.cap === 1 && /1\.68 of \$1\.00/.test(e.message));
    r.clock.at += 1000;
    await providers.test({ id: 'deepseek' });
    assert.deepStrictEqual(r.notices.map((n) => n.code), ['provider.capNear', 'provider.capReached']);
    assert.deepStrictEqual(heard, ['day warn', 'day reached']);
    assert.strictEqual(providers.quota('deepseek').exhausted, true);
    providers.stop();
    // Another server on the same state: it knows what was spent, and does not tell it again.
    const again = r.make();
    assert.strictEqual(again.budget('deepseek').state, 'reached');
    await again.save({ id: 'deepseek', name: 'DeepSeek' });
    assert.strictEqual(r.notices.length, 2);
    r.clock.at += 86400000;
    assert.strictEqual(again.budget('deepseek').state, 'ok');
    again.admit('deepseek');
    near(again.budget('deepseek').month.spent, 2.52);
    // No price, no cap that could hold: said, not pretended.
    await again.save({ id: 'deepseek', models: [{ id: 'deepseek-flash' }], caps: { day: 0.01 } });
    assert.deepStrictEqual([again.budget('deepseek').state, again.budget('deepseek').priced], ['none', false]);
    again.stop();
  } finally { r.end(); await fake.stop(); }
});

test('the balance: as reported, its age, how long it lasts, the warning, never a guess', async () => {
  const fake = createFakeProvider({ key: KEY });
  const url = await fake.start();
  const r = rig();
  const { providers } = r;
  try {
    await providers.save({ preset: 'deepseek', key: KEY, api: { anthropic: `${url}/anthropic`, openai: url }, peak: null });
    const read = async () => { r.clock.at += 60000; return providers.refreshBalance('deepseek', { force: true }); };
    let b = await read();
    assert.deepStrictEqual([b.state, b.list[0].total, b.low, b.runway], ['ok', 12.34, false, null]);
    fake.set({ usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1000000 } });
    await providers.test({ id: 'deepseek' });
    b = providers.balance('deepseek');
    assert.deepStrictEqual([b.runway.days, b.runway.perDay], [10, 1.2]);
    const readAt = b.readAt;
    fake.set({ balanceMode: 'forbidden' });
    b = await read();
    assert.deepStrictEqual([b.state, b.list[0].total, b.readAt], ['denied', 12.34, readAt], 'the last one stays, with its own time');
    fake.set({ balanceMode: 'ok', balance: { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '1.50', granted_balance: '0.00', topped_up_balance: '1.50' }] } });
    b = await read();
    await read();
    assert.strictEqual(b.low, true);
    assert.deepStrictEqual(r.notices.filter((n) => n.code === 'provider.lowBalance').length, 1);
    fake.set({ balance: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10', topped_up_balance: '100' }] } });
    b = await read();
    assert.deepStrictEqual([b.list[0].currency, b.runway], ['CNY', null], 'nothing is converted');
    const asked = fake.requests.length;
    await providers.refreshBalance('deepseek', { force: true });
    assert.strictEqual(fake.requests.length, asked, 'pressed twice at once');
    r.clock.at += 7200000;
    await providers.tick();
    assert.strictEqual(fake.requests.length, asked, 'no page open and nothing spent: not asked');
    await providers.test({ id: 'deepseek' });
    await providers.tick();
    assert.strictEqual(fake.requests.length, asked + 2, 'spent since: asked once');
    await providers.save({ preset: 'zai', key: KEY });
    assert.strictEqual(providers.balance('zai').state, 'unsupported');
  } finally { providers.stop(); r.end(); await fake.stop(); }
});

test('a key: its own file, only the last four told, asked again for another server, gone with the provider', async () => {
  const fake = createFakeProvider({ key: KEY });
  const url = await fake.start();
  const r = rig();
  const { providers } = r;
  try {
    assert.throws(() => providers.admit('nothing') || (() => { throw new Error('fine'); })(), /fine/);
    await providers.save({ preset: 'deepseek', api: { anthropic: `${url}/anthropic`, openai: url } });
    assert.throws(() => providers.admit('deepseek'), (e) => e.extra.code === 'provider.noKey');
    await providers.setKey({ id: 'deepseek', key: ` ${KEY}\n` });
    const file = P.join(r.stateDir, 'secrets', 'provider-deepseek.json');
    assertMode(file, 0o600);
    const seen = JSON.stringify([await providers.view(), providers.spend('deepseek'), providers.services(), providers.agent('deepseek'), providers.models('deepseek'), r.data]);
    assert.ok(!seen.includes(KEY) && seen.includes('cdef'));
    await assert.rejects(providers.save({ id: 'deepseek', api: { anthropic: 'https://elsewhere.example/anthropic' } }), (e) => e.extra.code === 'provider.keyAgain');
    // A running session: its environment file goes when the key does; the provider cannot.
    r.sessions.push({ session: 'ws-a-1', agent: 'deepseek', exitCode: null, workspaceId: 'a' });
    const envDir = P.join(r.stateDir, 'run', 'ws-a-1', 'env');
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(P.join(envDir, 'ANTHROPIC_AUTH_TOKEN'), KEY);
    await providers.setKey({ id: 'deepseek', key: 'sk-second-0123456789' });
    assert.ok(!fs.existsSync(P.join(envDir, 'ANTHROPIC_AUTH_TOKEN')));
    await assert.rejects(providers.remove({ id: 'deepseek' }), (e) => e.status === 409 && e.extra.code === 'provider.inUse');
    r.sessions[0].exitCode = 0;
    await providers.remove({ id: 'deepseek' });
    assert.ok(!fs.existsSync(file) && !fs.existsSync(P.join(r.stateDir, 'providers', 'deepseek')));
    assert.strictEqual(providers.agent('deepseek'), null);
  } finally { providers.stop(); r.end(); await fake.stop(); }
});

test('the agent of a provider: the CLI by the same definition, its own names and notes', async () => {
  const r = rig();
  const { providers } = r;
  try {
    await providers.save({ preset: 'deepseek', key: KEY, api: { anthropic: 'http://127.0.0.1:1/anthropic', openai: 'http://127.0.0.1:1' } });
    const def = providers.agent('deepseek');
    const claude = require('../lib/agents').BUILTINS.find((d) => d.id === 'claude');
    for (const key of ['command', 'resumeArgs', 'resumeSessionArgs', 'detect', 'chat']) assert.deepStrictEqual(def[key], claude[key], key);
    assert.strictEqual(def.modelNames['deepseek-flash'], 'deepseek-flash[1m]');
    assert.strictEqual(def.modelSwitch.savesDefault, false);
    assert.deepStrictEqual(def.modelProvider.notes.map((n) => n.code), ['mcpServers', 'cacheControl', 'toolChoice', 'noImages', 'autoMode']);
    assert.strictEqual(def.setup, undefined, 'nothing to install or sign in to under this name');
    await providers.save({ id: 'deepseek', driver: 'qwen' });
    assert.strictEqual(providers.agent('deepseek').command, 'qwen');
    assert.deepStrictEqual(providers.agent('deepseek').modelProvider.notes.map((n) => n.code), ['noImages', 'qwenMeter']);
    await providers.save({ id: 'deepseek', enabled: false });
    assert.strictEqual(providers.agent('deepseek'), null);
    await providers.save({ preset: 'other', name: 'claude', api: { openai: 'http://localhost:9/v1' }, models: [{ id: 'm' }] });
    assert.ok(providers.get('claude-2'), 'never the id of another agent');
    // Automations wait for the lower price only where the user asked for it.
    await providers.save({ id: 'deepseek', enabled: true, offPeakAutomations: true });
    assert.strictEqual(providers.deferUntil('deepseek', utc('2026-12-30T02:00:00')), utc('2026-12-30T04:00:00'));
    assert.strictEqual(providers.deferUntil('deepseek', utc('2026-12-30T12:00:00')), null);
    const line = providers.briefing()[0].text;
    assert.match(line, /^DeepSeek \(DeepSeek Flash costs \$0\.3 in \/ \$1\.2 out per million tokens, 50% of that off-peak; \$2\.00 left under the user's cap\)$/);
  } finally { providers.stop(); r.end(); }
});

test('auto mode away from Claude: accept edits, before and after Claude Code stops its own checks', async () => {
  const r = rig();
  const { providers } = r;
  try {
    await providers.save({ preset: 'deepseek', key: KEY, api: { anthropic: 'http://127.0.0.1:1/anthropic', openai: 'http://127.0.0.1:1' } });
    const claude = require('../lib/agents').BUILTINS.find((d) => d.id === 'claude');
    const note = () => providers.agent('deepseek').modelProvider.notes.find((n) => /^autoMode/.test(n.code));
    const same = async () => {
      const def = providers.agent('deepseek');
      assert.deepStrictEqual(def.permissionModes, Object.assign({}, claude.permissionModes, { auto: ['--permission-mode', 'acceptEdits'] }));
      assert.deepStrictEqual((await providers.forSession('deepseek', { trustedDir: null })).settings, { permissions: { disableAutoMode: 'disable' } });
    };
    assert.deepStrictEqual(claude.permissionModes.auto, ['--permission-mode', 'auto'], 'an account of Claude keeps its own');
    assert.match(providers.briefing()[0].text, /; its "auto" mode edits without asking but waits for the user before commands\)$/, 'a lead hears it before it hands out work');
    r.clock.at = utc('2027-02-16T17:59:59');
    assert.deepStrictEqual(note(), { code: 'autoMode', params: { date: '2027-02-16' } });
    assert.strictEqual(providers.agent('deepseek').modelProvider.autoMode.ended, false);
    await same();
    r.clock.at = utc('2027-02-16T18:00:00');
    assert.deepStrictEqual(note(), { code: 'autoModeEnded', params: { date: '2027-02-16' } });
    assert.strictEqual(providers.agent('deepseek').modelProvider.autoMode.ended, true);
    await same();
    // Qwen Code's `auto` only accepts edits: no model is asked, and nothing changes.
    await providers.save({ id: 'deepseek', driver: 'qwen' });
    assert.strictEqual(providers.agent('deepseek').modelProvider.autoMode, null);
    assert.strictEqual((await providers.forSession('deepseek', { trustedDir: null })).settings, null);
  } finally { providers.stop(); r.end(); }
});

test('auto mode: only a preset known to pass the check through, and only with Claude\'s models', () => {
  const { autoModeOf } = require('../lib/providers/auto-mode');
  const of = (serverChecks, ...ids) => autoModeOf('claude', { serverChecks }, { models: ids.map((id) => ({ id })) }, 0).real;
  assert.deepStrictEqual([of(true, 'anthropic/claude-sonnet-5', 'claude-opus-5-5'), of(true, 'anthropic/claude-sonnet-5', 'z-ai/glm'), of(true, 'not-claude-like'), of(true), of(null, 'claude-opus-5-5'), of(false, 'claude-opus-5-5')], [true, false, false, false, false, false]);
  assert.ok(PRESETS.every((p) => p.serverChecks !== true), 'none says so in its documentation as read');
});
