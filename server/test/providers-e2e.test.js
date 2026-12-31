'use strict';
// A model provider in a real server: added over the API, driving stand-in CLIs that ask a
// stand-in provider (helpers/provider-cli.js, fake-provider.js). What reaches the session, what
// reaches no other one, what is counted, what is refused, and where the key is never seen.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { spawn } = require('child_process');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { nodeProgram } = require('./helpers/programs');
const { createFakeProvider } = require('./helpers/fake-provider');

const KEY = 'sk-NEVER-LEAK-this-0123456789wxyz';
const FLASH = { in: 0.3, cached: 0.006, out: 1.2 };
const answerCost = (1000 * FLASH.in + 4000 * FLASH.cached + 200 * FLASH.out) / 1e6;

function walk(dir, visit) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const path = P.join(dir, e.name);
    if (e.isDirectory()) walk(path, visit); else if (e.isFile()) visit(path);
  }
}

test('a provider from the key to the bill', async (t) => {
  const h = createHarness('gdprov-');
  const fake = createFakeProvider({ key: KEY });
  const url = await fake.start();
  const bin = P.join(h.tmp || P.dirname(h.env.GHOSTDEV_STATE_DIR), 'bin');
  const source = `process.argv[1] = ${JSON.stringify('NAME')}; require(${JSON.stringify(P.join(__dirname, 'helpers', 'provider-cli.js'))});`;
  for (const name of ['claude', 'qwen']) nodeProgram(bin, name, source.replace('NAME', name));
  const logs = [];
  const logged = ['log', 'warn', 'error'].map((k) => [k, console[k]]);
  for (const [k] of logged) console[k] = (...a) => logs.push(a.map(String).join(' '));
  const said = []; // every answer of the API
  let app, events;
  try {
    app = await h.boot({ GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_PROVIDERS_ORIGIN: url, ANTHROPIC_API_KEY: 'sk-of-the-server', GHOSTDEV_AGENT_UPDATES: 'off' });
    events = app.subscribe();
    const state = app.env.GHOSTDEV_STATE_DIR;
    const post = async (path, body) => { const r = await app.post(path, body); said.push(r.text); return r; };
    const get = async (path) => { const r = await app.api('GET', path); said.push(r.text); return r; };
    const cli = (session) => waitFor(() => { try { return JSON.parse(fs.readFileSync(P.join(h.env.GHOSTDEV_FAKE_LOG_DIR, `${session}.cli.json`), 'utf8')); } catch (e) { return null; } }, { what: `the stand-in of ${session}` });
    const spent = (n) => waitFor(async () => { const s = (await get('/providers/spend?id=deepseek')).json; return s.today.total.requests >= n && s; }, { what: `${n} answers counted`, timeout: 25000 });

    const project = (h.repo('shop'), await post('/projects/add', { path: 'shop' })).json;
    // The MCP hub (docs/mcp-hub.md) has a server for this project: it reaches a provider's sessions
    // through the option of the CLI that drives them.
    for (const body of [{ id: 'fake', isNew: true, command: process.execPath, args: [P.join(__dirname, 'helpers', 'fake-mcp.js')], env: { KEY: 'k', FAKE_MCP_LOG: P.join(P.dirname(state), 'mcp.log') } }, { id: 'fake', projects: [project.id] }]) {
      const r = await post('/mcp-hub/save', body);
      assert.strictEqual(r.status, 200, r.text);
    }
    const hubOf = (session, argv) => {
      assert.strictEqual(argv.filter((a) => a === '--mcp-config').length, 1, argv.join(' '));
      const file = argv[argv.indexOf('--mcp-config') + 1];
      assert.strictEqual(file, P.join(state, 'run', session, 'mcp.json'));
      assert.match(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.ghostdev.url, /\/agent\/mcp$/);
    };
    const start = async (body) => {
      const r = await post('/workspaces/create', Object.assign({ projectId: project.id, name: `with ${body.agent}`, prompt: 'hello' }, body));
      assert.ok(r.status < 300, r.text);
      const ws = await app.status(r.json.id, 'ready', { timeout: 30000 });
      return { ws, session: ws.sessions[0] };
    };

    await t.test('added from the catalog, tested, an agent like the others', async () => {
      const view = (await get('/providers')).json;
      assert.ok(view.catalog.find((c) => c.id === 'deepseek').api.anthropic.startsWith(url), 'the check can only reach the stand-in');
      const saved = await post('/providers/save', { preset: 'deepseek', key: KEY, peak: null });
      assert.strictEqual(saved.status, 200, saved.text);
      assert.strictEqual(saved.json.key.last4 || saved.json.key.last || JSON.stringify(saved.json.key).includes('wxyz') && 'wxyz', 'wxyz');
      const tested = (await post('/providers/test', { id: 'deepseek' })).json;
      assert.deepStrictEqual([tested.ok, tested.text, tested.model], [true, 'OK', 'deepseek-flash']);
      assert.ok(Math.abs(tested.usd - answerCost) < 1e-9);
      assert.strictEqual((await get('/providers/spend?id=deepseek')).json.balance.list[0].total, 12.34);
      const agent = (await app.get('/agents')).find((a) => a.id === 'deepseek');
      assert.strictEqual(agent.provider, 'deepseek');
      assert.strictEqual(agent.modelProvider.driver, 'claude');
      const models = (await get('/agents/models?agent=deepseek')).json;
      assert.deepStrictEqual(models.models.map((m) => [m.id, m.vision]), [['deepseek-flash', true], ['deepseek-v4-pro', false]]);
    });

    let first;
    await t.test('its session gets the provider and its own folder; nothing of Claude\'s account', async () => {
      first = await start({ agent: 'deepseek', permission: 'auto', prompt: 'hello sub' });
      const { argv, env } = await cli(first.session);
      assert.strictEqual(env.ANTHROPIC_BASE_URL, `${url}/anthropic`);
      assert.strictEqual(env.ANTHROPIC_AUTH_TOKEN, KEY);
      assert.strictEqual(env.ANTHROPIC_API_KEY || '', '', 'the key of the server\'s own environment is not there');
      assert.strictEqual(env.CLAUDE_CONFIG_DIR, P.join(state, 'providers', 'deepseek', 'claude'));
      assert.ok(argv.includes('--permission-mode') && argv[argv.indexOf('--permission-mode') + 1] === 'acceptEdits' && argv.includes('--settings'));
      const own = JSON.parse(fs.readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8'));
      assert.strictEqual(own.permissions.disableAutoMode, 'disable', 'and no way into auto mode from inside');
      assert.ok(own.permissions.allow.length && own.hooks.Stop, 'beside what ghostdev puts there');
      assert.ok(!argv.join(' ').includes(KEY), 'never in the process list');
      hubOf(first.session, argv);
      const s = await spent(3); // the test, the answer, the subagent's
      assert.ok(Math.abs(s.today.total.usd - 3 * answerCost) < 1e-6, String(s.today.total.usd));
      assert.deepStrictEqual(s.today.workspaces.map((w) => [w.name, w.requests]), [[first.ws.name, 2]]);
      assert.strictEqual(s.counted, 'ghostdev');
    });

    await t.test('another agent beside it: Claude on its own, no variable of the provider', async () => {
      const own = await start({ agent: 'claude' });
      const { env } = await cli(own.session);
      for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST']) assert.ok(!env[name], name);
      assert.ok(!JSON.stringify(env).includes(KEY));
    });

    await t.test('the status line of its session: our money, and none of Claude\'s limits', async () => {
      const usage = (await get('/usage')).json;
      const services = usage.services || usage;
      const list = Array.isArray(services) ? services : Object.values(services);
      const mine = list.find((x) => x.id === 'deepseek');
      assert.strictEqual(mine.limits[0].id, 'provider:day');
      assert.strictEqual(mine.balance.total, 12.34);
      assert.ok(!JSON.stringify(list.filter((x) => x.id === 'claude')).includes('77'), 'what an endpoint of somebody else says is no limit of Claude');
    });

    await t.test('the conversation is found, with our cost', async () => {
      const chat = await waitFor(async () => { const r = await app.api('GET', `/chat/steps?s=${encodeURIComponent(first.session)}`); return r.status === 200 && r.json.steps && r.json.steps.length ? r : null; }, { what: 'the chat' });
      assert.ok(Math.abs(chat.json.usage.costUsd - 2 * answerCost) < 1e-6, String(chat.json.usage.costUsd));
    });

    await t.test('with Qwen Code: the other API, the same key, counted from its own records', async () => {
      await post('/providers/save', { id: 'deepseek', driver: 'qwen' });
      const own = await start({ agent: 'deepseek' });
      const { name, env, argv } = await cli(own.session);
      hubOf(own.session, argv);
      assert.deepStrictEqual([name, env.OPENAI_BASE_URL, env.OPENAI_API_KEY, env.OPENAI_MODEL], ['qwen', url, KEY, 'deepseek-flash']);
      assert.ok(!env.ANTHROPIC_AUTH_TOKEN);
      await waitFor(() => fs.existsSync(P.join(state, 'providers', 'deepseek', 'qwen', 'usage')), { what: 'its records' });
      await app.server.app.parts.providers.tick();
      const s = await spent(4);
      assert.ok(s.today.sessions.some((x) => x.id === own.session && x.requests === 1), JSON.stringify(s.today.sessions));
      await post('/providers/save', { id: 'deepseek', driver: null });
    });

    await t.test('a notice that stops its CLI: the session needs the user, with the words of it', async () => {
      const seen = (name, what, ok) => waitFor(async () => { const s = (await app.get('/sessions')).find((x) => x.name === name); return s && ok(s) && s; }, { what, timeout: 30000 });
      // In a turn, known or not: somebody is there, so it waits for them.
      for (const [prompt, id, words] of [['notice-billing', 'claude.autoModeBilling', /^We're changing auto mode/], ['notice-other', null, /^The terms of this service change on Monday\./], ['notice-start', null, /^WARNING: running without permission checks/]]) {
        const own = await start({ agent: 'deepseek', prompt });
        const s = await seen(own.session, `the notice of ${prompt}`, (x) => x.notice);
        assert.deepStrictEqual([s.state, s.attention, s.notice.id], ['perms', 'needs-you', id]);
        assert.match(s.notice.text, words);
        assert.match(s.detail, words);
        await waitFor(async () => (await app.get('/notices')).some((n) => n.session === own.session && n.code === 'session.notice'), { what: 'the inbox' });
        assert.ok((await app.get('/sessions')).find((x) => x.name === own.session).notice, 'nobody answered it');
        await post('/sessions/send', { s: own.session, enter: true });
        await seen(own.session, 'the end of the turn', (x) => !x.notice && x.state === 'input');
        await post('/sessions/kill', { s: own.session });
      }
    });

    await t.test('where nobody attends: a known notice is passed and told, any other still waits', async () => {
      const run = async (prompt) => {
        const saved = await post('/automations/save', { project: project.id, name: prompt, agent: 'deepseek', prompt, trigger: { type: 'schedule', cron: '0 0 1 1 *', tz: 'UTC' } });
        assert.strictEqual(saved.status, 200, saved.text);
        const r = await post('/automations/run', { id: saved.json.id });
        assert.strictEqual(r.status, 200, r.text);
        const ws = await waitFor(async () => (await app.get('/workspaces')).find((w) => w.name.startsWith(prompt) && w.status === 'ready' && w.sessions.length), { what: `the workspace of ${prompt}`, timeout: 30000 });
        return ws.sessions[0];
      };
      const session = (name) => app.get('/sessions').then((l) => l.find((x) => x.name === name));
      const known = await run('notice-billing');
      if (Date.now() < require('../lib/providers/auto-mode').AUTO_MODE_ENDS) {
        const told = await waitFor(async () => (await app.get('/notices')).find((n) => n.session === known && n.code === 'session.noticeAnswered'), { what: 'the answer in the inbox', timeout: 30000 });
        assert.match(told.params.detail, /^We're changing auto mode/);
        await waitFor(async () => { const s = await session(known); return s && !s.notice && s.state === 'input'; }, { what: 'the turn to go on', timeout: 30000 });
      }
      const other = await run('notice-other');
      await waitFor(async () => { const s = await session(other); return s && s.notice; }, { what: 'the unknown notice', timeout: 30000 });
      await new Promise((r) => setTimeout(r, 4000));
      assert.ok((await session(other)).notice, 'it waits');
      for (const s of [known, other]) await post('/sessions/kill', { s });
    });

    await t.test('at the cap no new session starts, and it says why', async () => {
      // An agent of a crew that runs on it, released before the cap is reached.
      const crew = (await post('/crews/create', { name: 'On a provider', projects: 'all', members: [{ name: 'lead', role: 'lead', agent: 'deepseek', lead: true, instructions: 'x' }] })).json;
      const mission = (await post('/crews/assign', { crew: crew.id, project: project.id, title: 'One', body: 'x' })).json;
      const row = async () => (await get(`/crews/missions/get?id=${mission.id}`)).json.members.find((m) => m.lead);
      await waitFor(async () => (await row()).session, { what: 'the lead of the crew', timeout: 30000 });
      await post('/crews/missions/stop', { id: mission.id });
      const let_go = await post('/crews/members/release', { id: mission.id, ws: (await row()).ws, force: true });
      assert.strictEqual(let_go.status, 200, let_go.text);

      await post('/providers/save', { id: 'deepseek', caps: { day: 0.0001 } });
      const wake = await post('/crews/members/wake', { id: mission.id, ws: (await row()).ws });
      assert.deepStrictEqual([wake.status, wake.json.code], [409, 'provider.capDay'], wake.text);
      await post('/messages/send', { to: (await row()).ws, body: 'one more thing' });
      await waitFor(async () => { const x = await row(); return x.released && x.wakeWaits && x.wakeWaits.code === 'provider.capDay'; }, { what: 'why it is not woken' });
      const r = await post('/workspaces/create', { projectId: project.id, name: 'one more', agent: 'deepseek', prompt: 'x' });
      assert.deepStrictEqual([r.status, r.json.code], [409, 'provider.capDay'], r.text);
      assert.ok((await app.get('/sessions')).some((s) => s.name === first.session), 'what runs goes on');
      const notes = (await get('/notices')).text;
      assert.ok(notes.includes('provider.capReached'), notes.slice(0, 300));

      await post('/providers/save', { id: 'deepseek', caps: { day: 100 } });
      await waitFor(async () => { const x = await row(); return !x.released && x.session; }, { what: 'the agent woken once the cap allows it', timeout: 30000 });
      await post('/providers/save', { id: 'deepseek', caps: { day: 0.0001 } });
    });

    await t.test('the table as CSV; bad requests are refused', async () => {
      const file = await get('/providers/export?id=deepseek&period=month');
      assert.match(file.headers['content-type'], /text\/csv/);
      assert.ok(file.text.split('\r\n').length > 3);
      assert.strictEqual((await get('/providers/export?id=deepseek&period=ever')).status, 400);
      assert.strictEqual((await get('/providers/spend?id=__proto__')).status, 404);
      assert.strictEqual((await post('/providers/remove', { id: 'deepseek' })).json.code, 'provider.inUse');
    });

    await t.test('ghostdev providers: the same from a shell, with the key on standard input or in a file', async () => {
      // Without an address the command asks the usual port, where a real ghostdev may be.
      const port = Number(app.port);
      assert.ok(Number.isInteger(port) && port > 0 && port !== 9090, `the port of the throwaway server: ${app.port}`);
      const run = (args, { input = '', env = {} } = {}) => new Promise((resolve) => {
        const child = spawn(process.execPath, [P.join(__dirname, '..', '..', 'bin', 'ghostdev'), 'providers', ...args], { env: { PATH: process.env.PATH, HOME: h.env.HOME, GHOSTDEV_STATE_DIR: state, GHOSTDEV_URL: `http://127.0.0.1:${port}`, ...env } });
        let text = '';
        for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { text += d; });
        child.on('close', (code) => { said.push(text); resolve({ code, text }); });
        child.stdin.end(input);
      });
      const listed = await run(['list']);
      assert.strictEqual(listed.code, 0, listed.text);
      assert.match(listed.text, /deepseek .*key \.\.\.wxyz/);
      const spend = await run(['spend', 'deepseek']);
      assert.match(spend.text, /this month/);
      assert.match(spend.text, /REACHED/);
      assert.match((await run(['balance', '--refresh'])).text, /\$12\.34 left \(topped up \$10\.34, granted \$2\.00\)/);
      assert.match((await run(['test', 'deepseek'])).text, /^ok: /);
      // Never as an argument, and a mistaken one is not repeated.
      for (const args of [['add', 'kimi', KEY], ['add', 'kimi', `--key=${KEY}`]]) assert.strictEqual((await run(args)).code, 2);
      const file = P.join(h.env.HOME, 'kimi.key');
      fs.writeFileSync(file, `${KEY}\n`);
      const added = await run(['add', 'kimi', '--file', file, '--cap-day', '1.5']);
      fs.unlinkSync(file);
      assert.strictEqual(added.code, 0, added.text);
      assert.strictEqual((await get('/providers')).json.providers.find((p) => p.id === 'kimi').caps.day, 1.5);
      assert.strictEqual((await run(['remove', 'kimi'])).code, 0);
      const piped = await run(['add', 'zai', '--json'], { input: `${KEY}\n` });
      assert.strictEqual(piped.code, 0, piped.text);
      assert.strictEqual((await run(['remove', 'zai'])).code, 0);
      assert.strictEqual((await run(['list'], { env: { GHOSTDEV_TOKEN: 'x' } })).code, 3, 'not for a session');
    });

    await t.test('the key is in two places only: its file and the sessions\' own', async () => {
      for (const text of said.concat(logs, events.raw())) assert.ok(!text.includes(KEY) && !text.includes('NEVER-LEAK'), text.slice(0, 300));
      const where = [];
      walk(state, (path) => { try { if (fs.readFileSync(path, 'utf8').includes(KEY)) where.push(P.relative(state, path)); } catch (e) { /* a socket */ } });
      assert.ok(where.every((p) => p === P.join('secrets', 'provider-deepseek.json') || /[\\/]env[\\/](ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY)$/.test(p)), where.join('\n'));
      assert.ok(where.includes(P.join('secrets', 'provider-deepseek.json')));
    });

    await t.test('removed: the key, the folder and the agent are gone', async () => {
      for (const s of await app.get('/sessions')) await post('/sessions/kill', { s: s.name });
      const gone = await waitFor(async () => { const r = await post('/providers/remove', { id: 'deepseek' }); return r.status === 200 && r; }, { what: 'the removal' });
      assert.strictEqual(gone.status, 200);
      const where = [];
      walk(state, (path) => { try { if (fs.readFileSync(path, 'utf8').includes(KEY)) where.push(path); } catch (e) { /* a socket */ } });
      assert.deepStrictEqual(where, []);
      assert.ok(!(await app.get('/agents')).some((a) => a.id === 'deepseek'));
    });
  } finally {
    for (const [k, fn] of logged) console[k] = fn;
    if (events) events.close();
    if (app) await app.close();
    await h.cleanup();
    await fake.stop();
  }
});
