'use strict';
// Accounts: status, sign-in and sign-out through the CLIs' own commands, profiles and API keys.
// Every CLI here is a script in a temporary folder that keeps "signed in" in a file of its own;
// GHOSTDEV_AGENT_PATH keeps the real ones out of reach.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { WIN, assertMode, posixOnly, rmTree } = require('./helpers/platform');
const { nodeProgram, onPath } = require('./helpers/programs');
const { CATALOG, signInUrl, readScreen } = require('../lib/account-catalog');
const { addSettings } = require('../lib/launch');
const { typedLine } = require('../lib/accounts');

const KEY = 'sk-test-THIS-MUST-NEVER-LEAK-9876wxyz';

// ---- the parts without a server ----------------------------------------------------

test('only https addresses of the provider itself become links', () => {
  const ok = (id, url) => signInUrl(CATALOG[id], url) !== null;
  assert.ok(ok('claude', 'https://claude.ai/oauth/authorize?code=true&client_id=x'));
  assert.ok(ok('claude', 'https://platform.claude.com/oauth/authorize?x=1'));
  assert.ok(ok('codex', 'https://auth.openai.com/codex/device'));
  assert.ok(ok('antigravity', 'https://accounts.google.com/o/oauth2/auth?x=1'));
  assert.ok(ok('copilot', 'https://github.com/login/device'));
  for (const bad of ['http://claude.ai/oauth', 'https://claude.ai.evil.example/oauth', 'https://evil.example/claude.ai', 'https://claude.ai@evil.example/',
    'https://user@claude.ai/', 'https://claude.ai:8443/', 'https://xclaude.ai/', 'https://auth.openai.com/', 'javascript:alert(1)', 'not a url', 'https://claude.ai/' + 'a'.repeat(5000)]) {
    assert.ok(!ok('claude', bad), bad.slice(0, 60));
  }
  assert.ok(!ok('copilot', 'https://github.com/evil/login/device'));
  assert.ok(!ok('copilot', 'https://github.com/login/devices'));
  for (const id of ['opencode', 'pi']) assert.ok(!ok(id, 'https://claude.ai/oauth'), id);
});

test('an address wrapped by the terminal is put together; a code only comes with its address', () => {
  const url = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&scope=user%3Aprofile&state=XyZ123';
  const cols = 40;
  const rows = url.match(new RegExp(`.{1,${cols}}`, 'g'));
  const screen = ["Browser didn't open? Use this url:", '', ...rows, '', 'Paste code here if prompted >'].join('\n');
  assert.strictEqual(readScreen(CATALOG.claude, screen, cols).url, url);
  // A full-width line followed by a sentence is not glued to it.
  assert.strictEqual(readScreen(CATALOG.claude, `${rows[0]}\nand some words`, cols).url, rows[0]);
  const codex = 'Follow these steps:\n1. Open this link\n   https://auth.openai.com/codex/device\n2. Enter this one-time code\n   ABCD-12345\n';
  assert.deepStrictEqual(readScreen(CATALOG.codex, codex, 80), { url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' });
  assert.deepStrictEqual(readScreen(CATALOG.codex, 'open https://evil.example/ and enter ABCD-12345', 80), { url: null, code: null });
  assert.deepStrictEqual(readScreen(CATALOG.copilot, 'visit https://github.com/login/device and enter code 1234-5678.', 80).url, 'https://github.com/login/device');
});

test('what each CLI answers about its account', () => {
  const said = (id, out) => CATALOG[id].status.parse(Object.assign({ code: 0, stdout: '', stderr: '' }, out));
  assert.deepStrictEqual(said('claude', { stdout: '{"loggedIn":true,"authMethod":"claude.ai","email":"a@example.com","subscriptionType":"max"}' }),
    { state: 'in', label: 'a@example.com', plan: 'max', method: 'claude.ai' });
  assert.strictEqual(said('claude', { code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}' }).state, 'out');
  assert.strictEqual(said('claude', { stdout: 'Error: unknown command' }).state, 'unknown', 'an older version');
  assert.strictEqual(said('codex', { stderr: 'Logged in using ChatGPT' }).state, 'in');
  assert.strictEqual(said('codex', { code: 1, stderr: 'Not logged in' }).state, 'out');
  const withKey = said('codex', { stderr: 'API key configured - sk-proj-***ABCDE' });
  assert.strictEqual(withKey.method, 'api-key');
  assert.ok(!JSON.stringify(withKey).includes('ABCDE'), 'the masked key is not passed on');
  assert.deepStrictEqual(said('antigravity', { stdout: 'Signed in as a@example.com (Google OAuth).' }), { state: 'in', label: 'a@example.com', plan: null, method: 'Google OAuth' });
  assert.strictEqual(said('antigravity', { code: 1, stdout: 'Not signed in.' }).state, 'out');
  assert.strictEqual(said('kiro', { code: 1, stderr: 'Not logged in' }).state, 'out');
});

test('qwen: the chosen auth type and its saved sign-in tell the state, no credential opened', async () => {
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdqwen-unit-'));
  const home = P.join(dir, 'home');
  const qdir = P.join(home, '.qwen');
  fs.mkdirSync(qdir, { recursive: true });
  const check = (env = {}) => CATALOG.qwen.check(env, home);
  // A marker in the credential file, and one in a settings field that is not the auth type:
  // neither may come back, because only the existence of the first and one field of the second
  // are ever looked at.
  const settings = (type) => fs.writeFileSync(P.join(qdir, 'settings.json'), JSON.stringify({
    security: { auth: { selectedType: type } }, mcpServers: { x: { env: { TOKEN: 'QWEN-SETTINGS-MARKER' } } },
  }));
  const creds = (name) => fs.writeFileSync(P.join(qdir, name), 'QWEN-CREDS-MARKER', { mode: 0 });
  const seen = [];
  const told = async (env) => { const v = await check(env); seen.push(JSON.stringify(v)); return v; };
  try {
    assert.deepStrictEqual(await told(), { state: 'unknown' }, 'nothing saved yet');
    settings('qwen-subscription'); creds('subscription_credentials.json');
    assert.deepStrictEqual(await told(), { state: 'in', method: 'qwen-subscription' });
    fs.rmSync(P.join(qdir, 'subscription_credentials.json'));
    assert.deepStrictEqual(await told(), { state: 'out', method: 'qwen-subscription' }, 'type chosen, nothing saved');
    settings('qwen-oauth'); creds('oauth_creds.json');
    assert.deepStrictEqual(await told(), { state: 'in', method: 'qwen-oauth' });
    fs.rmSync(P.join(qdir, 'settings.json'));
    assert.deepStrictEqual(await told(), { state: 'in', method: 'qwen-oauth' }, 'no settings: the saved file still shows');
    // QWEN_HOME moves the whole configuration, sign-in included.
    const other = P.join(dir, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(P.join(other, 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'qwen-subscription' } } }));
    assert.deepStrictEqual(await told({ QWEN_HOME: other }), { state: 'out', method: 'qwen-subscription' });
    fs.writeFileSync(P.join(other, 'subscription_credentials.json'), 'x', { mode: 0 });
    assert.deepStrictEqual(await told({ QWEN_HOME: other }), { state: 'in', method: 'qwen-subscription' });
    for (const text of seen) assert.ok(!text.includes('QWEN-CREDS-MARKER') && !text.includes('QWEN-SETTINGS-MARKER'), text);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('one --settings, whatever else is in it', () => {
  const alone = ['/x/agy', '--continue'];
  addSettings(alone, { modelProvider: 'gemini' });
  assert.deepStrictEqual(alone, ['/x/agy', '--settings', '{"modelProvider":"gemini"}', '--continue']);
  const trusted = ['/x/agy', '--settings', '{"trustedWorkspaces":["/w"]}'];
  addSettings(trusted, { modelProvider: 'gemini' });
  assert.deepStrictEqual(trusted, ['/x/agy', '--settings', '{"trustedWorkspaces":["/w"],"modelProvider":"gemini"}']);
});

test('the line typed on Windows, where a CLI is often a .cmd file', () => {
  const file = 'C:\\Users\\Ana O\'Hara\\npm\\claude.cmd';
  assert.strictEqual(typedLine({ id: 'pwsh' }, file, ['auth', 'login']), "& 'C:\\Users\\Ana O''Hara\\npm\\claude.cmd' auth login");
  assert.strictEqual(typedLine({ id: 'cmd' }, file, ['auth', 'login']), '"C:\\Users\\Ana O\'Hara\\npm\\claude.cmd" auth login');
  assert.strictEqual(typedLine({ id: 'gitbash' }, file, ['auth', 'login']), "'C:/Users/Ana O'\\''Hara/npm/claude.cmd' auth login");
  // Every word that is typed comes from the catalogue: none needs quoting in any shell.
  for (const entry of Object.values(CATALOG)) for (const args of [entry.signin.remote, entry.signin.local, entry.signout || []]) for (const a of args) assert.match(a, /^[a-z-]+$/);
});

// ---- a server with stand-in CLIs -----------------------------------------------------

const h = createHarness('gdacc-');
const bin = P.join(h.tmp, 'bin');
const calls = P.join(h.tmp, 'calls.log');
const state = P.join(h.tmp, 'state');
fs.mkdirSync(bin);
// Node programs (helpers/programs.js), so they start on Windows too. Each logs the call the way
// the shell wrapper's `echo "${name} $*" >> calls` did, then answers as the CLI would. Asked for its
// version it says one and ends: on the way of the others it would write the environment file.
const fake = (name, body) => nodeProgram(bin, name,
  `require('fs').appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(name)} + ' ' + process.argv.slice(2).join(' ') + '\\n');\nif (process.argv[2] === '--version') { console.log('1.0.0'); process.exit(0); }\n${body}`);
const readLine = `
const readLine = () => new Promise((res) => {
  const rl = require('readline').createInterface({ input: process.stdin });
  // Resolve before closing: rl.close() emits 'close' synchronously, which would answer first.
  rl.once('line', (l) => { res(l); rl.close(); });
  rl.once('close', () => res(''));
});`;
const envDump = (file) => `require('fs').writeFileSync(${JSON.stringify(file)}, Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n'));`;

fake('claude', `
const fs = require('fs');
const P = require('path');
const joined = process.argv.slice(2).join(' ');
const D = process.env.CLAUDE_CONFIG_DIR || P.join(process.env.HOME || process.env.USERPROFILE, '.claude');
${readLine}
(async () => {
  if (joined === 'auth status --json') {
    if (fs.existsSync(P.join(D, 'in'))) console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: fs.readFileSync(P.join(D, 'in'), 'utf8').trim(), subscriptionType: 'max' }));
    else { console.log(JSON.stringify({ loggedIn: false })); process.exit(1); }
  } else if (joined === 'auth login') {
    console.log('Opening browser to sign in');
    console.log('If it does not open visit: https://claude.ai/oauth/authorize?code=true&state=abc');
    console.log('Also https://evil.example/oauth');
    process.stdout.write('Paste code here > ');
    const c = await readLine();
    fs.mkdirSync(D, { recursive: true });
    fs.writeFileSync(P.join(D, 'in'), c);
    console.log('Login successful.');
  } else if (joined === 'auth logout') {
    fs.rmSync(P.join(D, 'in'), { force: true });
    console.log('Logged out.');
  } else {
    ${envDump(P.join(h.tmp, 'claude-env'))}
    setTimeout(() => {}, 60000);
  }
})();
`);
fake('codex', `
const fs = require('fs');
const P = require('path');
const joined = process.argv.slice(2).join(' ');
const D = process.env.CODEX_HOME || P.join(process.env.HOME || process.env.USERPROFILE, '.codex');
${readLine}
(async () => {
  if (joined === 'login status') {
    if (fs.existsSync(P.join(D, 'in'))) console.error('Logged in using ChatGPT');
    else { console.error('Not logged in'); process.exit(1); }
  } else if (joined === 'login --device-auth') {
    if (!fs.existsSync(D) && process.env.CODEX_HOME) process.exit(9);
    console.log('Open https://auth.openai.com/codex/device');
    console.log('Enter this one-time code');
    console.log('   WXYZ-12345');
    await readLine();
    process.exit(1);
  }
})();
`);
fake('agy', `
const joined = process.argv.slice(2).join(' ');
if (joined === 'login --status') { console.log('Not signed in.'); process.exit(1); }
${envDump(P.join(h.tmp, 'agy-env'))}
require('fs').writeFileSync(${JSON.stringify(P.join(h.tmp, 'agy-args'))}, joined);
setTimeout(() => {}, 60000);
`);
fake('pi', 'setTimeout(() => {}, 60000);');

let app, project;
// A PATH with git and the system on it and nothing else, so that a CLI of this machine is not
// found. On Windows the harness's default shell (Git Bash) stands.
const cleanPath = WIN
  ? { PATH: [P.dirname(onPath('git')), P.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(P.delimiter) }
  : { PATH: ['/usr/bin', '/bin'].join(P.delimiter), SHELL: '/bin/sh' };
const bootEnv = Object.assign({ GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_FILES_ROOT: h.tmp }, cleanPath);
const byId = async (id, refresh) => (await app.get('/accounts' + (refresh ? '?refresh=1' : ''))).agents.find((a) => a.id === id);
const flowOf = (session) => app.get('/accounts/flow?session=' + session);
const opts = {};

test.before(async () => {
  app = await h.boot(bootEnv);
});
test.after(() => h.cleanup());

test('GET /accounts: installed, signed in, and how that is known', opts, async () => {
  const { agents } = await app.get('/accounts');
  const of = (id) => agents.find((a) => a.id === id);
  assert.deepStrictEqual([of('claude').installed, of('claude').accounts[0].state, of('claude').accounts[0].by], [true, 'out', 'command']);
  assert.strictEqual(of('copilot').installed, false);
  assert.deepStrictEqual([of('pi').accounts[0].state, of('pi').accounts[0].by], ['unknown', 'file']);
  fs.mkdirSync(P.join(h.home, '.pi', 'agent'), { recursive: true });
  fs.writeFileSync(P.join(h.home, '.pi', 'agent', 'auth.json'), 'not even json: it is never read', { mode: 0 });
  assert.strictEqual((await byId('pi', true)).accounts[0].state, 'saved');
  assert.deepStrictEqual(agents.filter((a) => a.multiple).map((a) => a.id).sort(), ['claude', 'codex', 'pi', 'qwen']);
  assert.deepStrictEqual(agents.filter((a) => a.apiKey).map((a) => a.id).sort(), ['antigravity', 'claude', 'gemini']);
  assert.ok(!agents.some((a) => a.id === 'shell'));
});

test('sign in: the CLI runs in a terminal, its address is offered, and the end is noticed', opts, async () => {
  const stream = app.subscribe();
  const res = await app.post('/accounts/signin', { id: 'claude' });
  assert.strictEqual(res.status, 200, res.text);
  assert.strictEqual(res.json.command, 'claude auth login');
  const { session } = res.json;
  assert.ok((await app.get('/sessions')).some((s) => s.name === session), 'an ordinary session the user sees');
  const flow = await waitFor(async () => { const f = await flowOf(session); return f.url && f; }, { what: 'the address', timeout: 30000 });
  assert.strictEqual(flow.url, 'https://claude.ai/oauth/authorize?code=true&state=abc');
  assert.strictEqual(flow.kind, 'paste');
  assert.strictEqual((await app.post('/accounts/signin', { id: 'claude' })).json.session, session, 'asked twice: the same terminal');
  await h.terminal.type(session, 'ana@example.com');
  const done = await waitFor(async () => { const f = await flowOf(session); return f.state !== 'running' && f; }, { what: 'the end', timeout: 30000 });
  assert.deepStrictEqual([done.state, done.url, done.code], ['done', null, null]);
  await stream.wait('accounts', (d) => d.state === 'done');
  const [account] = (await byId('claude')).accounts;
  assert.deepStrictEqual([account.state, account.label, account.plan], ['in', 'ana@example.com', 'max']);
  assert.ok(!JSON.stringify(stream.events.filter((e) => e.type === 'accounts')).includes('claude.ai'), 'events carry no address');
  stream.close();
  await h.terminal.kill(session);
});

test('sign out, and a sign-in that is closed or fails', opts, async () => {
  const out = (await app.post('/accounts/signout', { id: 'claude' })).json;
  assert.strictEqual((await waitFor(async () => { const f = await flowOf(out.session); return f.state !== 'running' && f; }, { what: 'the sign-out', timeout: 30000 })).state, 'done');
  assert.strictEqual((await byId('claude')).accounts[0].state, 'out');
  const codex = (await app.post('/accounts/signin', { id: 'codex' })).json;
  const flow = await waitFor(async () => { const f = await flowOf(codex.session); return f.code && f; }, { what: 'the code', timeout: 30000 });
  assert.deepStrictEqual([flow.url, flow.code, flow.kind], ['https://auth.openai.com/codex/device', 'WXYZ-12345', 'code']);
  await h.terminal.kill(codex.session);
  assert.strictEqual((await waitFor(async () => { const f = await flowOf(codex.session); return f.state !== 'running' && f; })).state, 'ended');
});

test('what cannot be done is refused with a reason', opts, async () => {
  const code = async (path, body) => { const r = await app.post(path, body); return [r.status, r.json.code]; };
  assert.deepStrictEqual(await code('/accounts/signin', { id: 'nope' }), [400, 'agent.unknown']);
  assert.deepStrictEqual(await code('/accounts/signin', { id: '__proto__' }), [400, 'agent.unknown']);
  assert.deepStrictEqual(await code('/accounts/signin', { id: 'copilot' }), [400, 'agent.notInstalled']);
  assert.deepStrictEqual(await code('/accounts/signin', { id: 'claude', mode: 'x' }), [400, 'account.mode']);
  assert.deepStrictEqual(await code('/accounts/signin', { id: 'claude', account: '../../x' }), [404, 'account.notFound']);
  assert.deepStrictEqual(await code('/accounts/signout', { id: 'pi' }), [400, 'account.noSignOut']);
  assert.deepStrictEqual(await code('/accounts/add', { id: 'antigravity', name: 'Work' }), [400, 'account.single']);
  assert.deepStrictEqual(await code('/accounts/key', { id: 'codex', key: KEY }), [400, 'account.noKey']);
  assert.deepStrictEqual(await code('/accounts/key', { id: 'claude', key: 'short' }), [400, 'account.badKey']);
  assert.deepStrictEqual(await code('/accounts/key', { id: 'claude', key: `${KEY}\nX=1` }), [400, 'account.badKey']);
});

test('several accounts: a folder each, sessions use the active one, and one in use stays', opts, async () => {
  const added = (await app.post('/accounts/add', { id: 'claude', name: 'Work' })).json;
  const dir = P.join(state, 'accounts', 'claude', added.account);
  assertMode(dir, 0o700);
  fs.writeFileSync(P.join(dir, 'in'), 'work@example.com');
  await app.post('/accounts/use', { id: 'claude', account: added.account });
  const { accounts } = await byId('claude', true);
  assert.deepStrictEqual(accounts.map((a) => [a.name, a.active, a.state, a.label]), [[null, false, 'out', null], ['Work', true, 'in', 'work@example.com']]);

  h.repo('demo');
  project = (await app.post('/projects/add', { path: 'root/demo' })).json;
  const ws = await app.post('/workspaces/create', { projectId: project.id, name: 'x', agent: 'claude' });
  assert.ok(ws.status < 300, ws.text);
  const env = await waitFor(() => fs.existsSync(P.join(h.tmp, 'claude-env')) && fs.readFileSync(P.join(h.tmp, 'claude-env'), 'utf8'), { what: 'the agent' });
  assert.ok(env.split('\n').includes(`CLAUDE_CONFIG_DIR=${dir}`));
  // After a reboot the session comes back on its own account, whatever is selected by then.
  await app.post('/accounts/use', { id: 'claude', account: 'default' });
  await app.close();
  await h.terminal.killAll();
  fs.rmSync(P.join(h.tmp, 'claude-env'));
  app = await h.boot(bootEnv);
  assert.strictEqual((await app.post('/sessions/restore', {})).json.restored.length, 1);
  const again = await waitFor(() => fs.existsSync(P.join(h.tmp, 'claude-env')) && fs.readFileSync(P.join(h.tmp, 'claude-env'), 'utf8'), { what: 'the restored agent' });
  assert.ok(again.split('\n').includes(`CLAUDE_CONFIG_DIR=${dir}`));
  const busy = await app.post('/accounts/remove', { id: 'claude', account: added.account });
  assert.deepStrictEqual([busy.status, busy.json.code], [409, 'account.inUse']);
  for (const s of await app.get('/sessions')) if (s.workspaceId) await app.post('/sessions/kill', { s: s.name });
  await waitFor(async () => (await app.post('/accounts/remove', { id: 'claude', account: added.account })).status === 200, { what: 'removal' });
  assert.ok(!fs.existsSync(dir));
  assert.strictEqual((await byId('claude')).accounts[0].active, true);
  assert.strictEqual((await app.post('/accounts/remove', { id: 'claude', account: 'default' })).json.code, 'account.default');
});

test('an API key is stored for its owner only, reaches the sessions, and is never told again', opts, async () => {
  const logged = [];
  const original = { error: console.error, log: console.log, warn: console.warn };
  for (const k of Object.keys(original)) console[k] = (...a) => logged.push(a.join(' '));
  const stream = app.subscribe();
  const answers = [];
  try {
    const set = await app.post('/accounts/key', { id: 'antigravity', key: `  ${KEY}\n` });
    answers.push(set.text);
    assert.strictEqual(set.json.last4, 'wxyz');
    answers.push((await app.api('POST', '/accounts/key', { body: `{"id":"antigravity","key":"${KEY}"` })).text); // broken JSON

    const file = P.join(state, 'secrets', 'api-keys.json');
    assertMode(file, 0o600);
    assertMode(P.dirname(file), 0o700);

    const { accounts } = await byId('antigravity', true);
    assert.deepStrictEqual(accounts.map((a) => [a.id, a.active, a.state, a.last4]), [['default', false, 'out', undefined], ['api-key', true, 'key', 'wxyz']]);

    const ws = (await app.post('/workspaces/create', { projectId: project.id, name: 'y', agent: 'antigravity' }));
    assert.ok(ws.status < 300, ws.text);
    const env = await waitFor(() => fs.existsSync(P.join(h.tmp, 'agy-args')) && fs.readFileSync(P.join(h.tmp, 'agy-env'), 'utf8'), { what: 'the agent' });
    assert.ok(env.split('\n').includes(`GEMINI_API_KEY=${KEY}`));
    assert.match(fs.readFileSync(P.join(h.tmp, 'agy-args'), 'utf8'), /--settings \{[^ ]*"modelProvider":"gemini"\}/);

    for (const path of ['/accounts', '/accounts?refresh=1', '/sessions', '/workspaces', '/usage', '/agents', '/config', '/notices']) answers.push((await app.api('GET', path)).text);
    // Not through the file explorer either: the folder, its parent's renaming, or a running session's environment.
    const rel = (p) => encodeURIComponent(P.relative(h.tmp, p).split(P.sep).join('/')); // with a "\\" it would be refused as no path at all
    for (const p of [file, P.join(state, 'accounts'), P.join(state, 'run')]) {
      for (const route of ['/fs/read', '/fs/list']) {
        const r = await app.api('GET', `${route}?path=${rel(p)}`);
        answers.push(r.text);
        assert.ok(r.status >= 400, `${route} ${p}: ${r.status}`);
      }
    }
    const session = (await app.get('/sessions')).find((s) => s.agent === 'antigravity' || /antigravity/.test(s.name));
    const kept = P.join(state, 'run', session.name, 'env', 'GEMINI_API_KEY');
    assertMode(kept, 0o600);

    const gone = await app.post('/accounts/key/delete', { id: 'antigravity' });
    answers.push(gone.text);
    assert.ok(!fs.existsSync(kept), 'nor in the launch directory of a session');
    assert.ok(!fs.readFileSync(file, 'utf8').includes(KEY));
    assert.strictEqual((await byId('antigravity')).accounts.length, 1);
  } finally { Object.assign(console, original); }
  answers.push(stream.raw(), logged.join('\n'), fs.readFileSync(P.join(state, 'state.json'), 'utf8'), fs.readFileSync(calls, 'utf8'));
  stream.close();
  for (const text of answers) assert.ok(!text.includes(KEY) && !text.includes('NEVER-LEAK'), text.slice(0, 200));
});

test('the only commands that ran are the documented ones', opts, () => {
  const auth = fs.readFileSync(calls, 'utf8').trim().split('\n').filter((l) => /auth|log/.test(l.split(' -')[0]));
  for (const line of new Set(auth)) assert.match(line, /^(claude auth (status --json|login|logout)|codex login (status|--device-auth)|agy login --status)$/);
});

// ---- Qwen Code: no status command; the settings' auth type and the saved sign-in file --------
// Its own harness, so the presence of the CLI and the contents of the home are controlled here
// without touching the stand-ins above. The fake qwen is never run: detection only looks at files.

const qh = createHarness('gdqwen-');
const qbin = P.join(qh.tmp, 'bin');
fs.mkdirSync(qbin);
nodeProgram(qbin, 'qwen', "if (process.argv[2] === '--version') { console.log('1.0.0'); process.exit(0); }\nsetTimeout(() => {}, 60000);");
let qapp;
const qBootEnv = Object.assign({ GHOSTDEV_AGENT_PATH: qbin, GHOSTDEV_FILES_ROOT: qh.tmp }, cleanPath);
const qById = async (refresh) => (await qapp.get('/accounts' + (refresh ? '?refresh=1&id=qwen' : ''))).agents.find((a) => a.id === 'qwen');
test.before(async () => { qapp = await qh.boot(qBootEnv); });
test.after(() => qh.cleanup());

test('qwen: signed in through the API; the credential is never read nor told', opts, async () => {
  const qdir = P.join(qh.home, '.qwen');
  fs.mkdirSync(qdir, { recursive: true });
  fs.writeFileSync(P.join(qdir, 'settings.json'), JSON.stringify({
    security: { auth: { selectedType: 'qwen-subscription' } }, mcpServers: { x: { env: { TOKEN: 'QWEN-SETTINGS-MARKER' } } },
  }));
  // mode 0: not readable even by its owner here, so a detection that still says "in" proves the
  // contents were never opened — only the file's existence is looked at.
  fs.writeFileSync(P.join(qdir, 'subscription_credentials.json'), 'QWEN-CREDS-MARKER-never-leak', { mode: 0 });
  const logged = [];
  const original = { error: console.error, log: console.log, warn: console.warn };
  for (const k of Object.keys(original)) console[k] = (...a) => logged.push(a.join(' '));
  const stream = qapp.subscribe();
  const answers = [];
  try {
    const a = await qById(true);
    answers.push(JSON.stringify(a));
    assert.strictEqual(a.installed, true);
    assert.deepStrictEqual([a.accounts[0].state, a.accounts[0].method, a.accounts[0].by], ['in', 'qwen-subscription', 'file']);
    assert.strictEqual(a.multiple, true);
    assert.strictEqual(a.signin.inside, '/auth');
    assert.strictEqual(a.signout, null);
    for (const path of ['/accounts', '/accounts?refresh=1', '/sessions', '/agents', '/config', '/notices']) answers.push((await qapp.api('GET', path)).text);
  } finally { Object.assign(console, original); }
  answers.push(stream.raw(), logged.join('\n'));
  stream.close();
  for (const text of answers) assert.ok(!text.includes('QWEN-CREDS-MARKER') && !text.includes('QWEN-SETTINGS-MARKER') && !text.includes('never-leak'), text.slice(0, 200));
});

test('qwen: signed out when the chosen type has no saved sign-in', opts, async () => {
  fs.rmSync(P.join(qh.home, '.qwen', 'subscription_credentials.json'));
  const a = await qById(true);
  assert.deepStrictEqual([a.accounts[0].state, a.accounts[0].method], ['out', 'qwen-subscription']);
});

test('qwen: an unreadable home answers unknown, not an error', { skip: posixOnly('a home made unreadable with chmod 0o000; NTFS has no permission bits to take away') }, async () => {
  const qdir = P.join(qh.home, '.qwen');
  fs.chmodSync(qdir, 0o000);
  try {
    const a = await qById(true);
    assert.strictEqual(a.accounts[0].state, 'unknown');
  } finally { fs.chmodSync(qdir, 0o700); }
});

test('qwen: with the CLI missing nothing is told and nothing runs', opts, async () => {
  // Whatever nodeProgram wrote here: the script, or the launcher and its files on Windows.
  for (const f of fs.readdirSync(qbin)) if (f.startsWith('qwen')) await rmTree(P.join(qbin, f));
  const a = await qById(true);
  assert.strictEqual(a.installed, false);
  assert.deepStrictEqual([a.accounts[0].state, a.accounts[0].by], ['unknown', 'none']);
});
