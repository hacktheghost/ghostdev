'use strict';
// Versions of the agent CLIs. Nothing real is installed, updated or asked: the agents are
// scripts in a temporary folder and the registry is a server on loopback.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const http = require('http');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { nodeProgram } = require('./helpers/programs');
const { WIN } = require('./helpers/platform');
const { compareVersions, parseVersion, commandFor, registryBase } = require('../lib/agent-versions');
const { createAgents } = require('../lib/agents');

const h = createHarness('gdver-');
const bin = P.join(h.tmp, 'bin');
fs.mkdirSync(bin);
const ran = P.join(h.tmp, 'ran.log');

// A stand-in CLI: prints a version for `versionArg`, and records every call. `body` is Node.
function fakeCli(name, body) {
  nodeProgram(bin, name, `require('fs').appendFileSync(${JSON.stringify(ran)}, ${JSON.stringify(name)} + ' ' + process.argv.slice(2).join(' ') + '\\n');\n${body}\n`);
}
fakeCli('claude', 'console.log("2.1.0 (Claude Code)");');
fakeCli('codex', 'console.log("codex-cli 0.9.0");');
fakeCli('gemini', 'console.log("0.74.1");');
fakeCli('agy', 'console.log("agy 1.6.5");');
fakeCli('copilot', 'if (process.argv[2] === "version") console.log("GitHub Copilot CLI 1.0.7"); else process.exit(2);');
fakeCli('qwen', 'setTimeout(() => {}, 120000);'); // never answers: the time limit applies
fakeCli('pi', 'process.exit(3);');

const packages = {
  '@anthropic-ai/claude-code': { status: 200, body: { name: '@anthropic-ai/claude-code', version: '2.2.0' } },
  '@openai/codex': { status: 200, body: { version: '0.9.0' } },
  '@google/gemini-cli': { status: 500, body: { error: 'down' } },
  '@github/copilot': { status: 200, body: { version: 'not a version; rm -rf' } },
  '@earendil-works/pi-coding-agent': { status: 200, body: { version: '9.9.9' } }
};
const requests = [];
const registry = http.createServer((req, res) => {
  requests.push({ method: req.method, url: req.url, headers: req.headers });
  const m = /^\/(.+)\/latest$/.exec(req.url);
  const found = m && packages[m[1]];
  if (!found) { res.writeHead(404).end('{}'); return; }
  res.writeHead(found.status, { 'content-type': 'application/json' }).end(JSON.stringify(found.body));
});

// GHOSTDEV_AGENT_PATH: agents are looked for among the stand-ins only, whatever this machine has
// installed (the server adds /usr/local/bin and the home folders to every PATH it searches).
const systemPath = ['/usr/bin', '/bin'].join(P.delimiter);
let registryUrl;
let app;
const byId = (view) => Object.fromEntries(view.agents.map((a) => [a.id, a]));

test.before(async () => {
  await new Promise((r) => registry.listen(0, '127.0.0.1', r));
  registryUrl = `http://127.0.0.1:${registry.address().port}`;
  app = await h.boot({ PATH: bin + P.delimiter + systemPath, GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_AGENT_REGISTRY: registryUrl, SHELL: '/bin/bash' });
});
test.after(async () => {
  registry.close();
  registry.closeAllConnections();
  await h.cleanup();
});

test('versions compare by their numbers', () => {
  assert.strictEqual(compareVersions('2.2.0', '2.1.358'), 1);
  assert.strictEqual(compareVersions('2.1.9', '2.1.10'), -1);
  assert.strictEqual(compareVersions('1.2', '1.2.0'), 0);
  assert.strictEqual(compareVersions('1.0.0-beta.2', '1.0.0'), 0);
  assert.strictEqual(compareVersions('abc', '1.0.0'), 0);
  assert.strictEqual(parseVersion('2.1.358 (Claude Code)'), '2.1.358');
  assert.strictEqual(parseVersion('agy 1.6.5\n'), '1.6.5');
  assert.strictEqual(parseVersion('no version here'), null);
});

test('every built-in agent declares its setup, and none asks for administrator rights', () => {
  const agents = createAgents({ cfg: {}, store: { get: () => ({}) }, resolvePath: async () => '' });
  for (const def of agents.builtins()) {
    if (def.id === 'shell') { assert.strictEqual(def.setup, undefined); continue; }
    assert.ok(def.setup, def.id);
    assert.ok(def.setup.version === null || (Array.isArray(def.setup.version) && def.setup.version.length), def.id);
    assert.ok(def.setup.latest === null || /^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(def.setup.latest.npm), def.id);
    for (const platform of ['linux', 'darwin', 'win32']) {
      for (const kind of ['install', 'update']) {
        const line = commandFor(def.setup, kind, platform);
        assert.ok(line === null || (typeof line === 'string' && !/sudo|runas|doas/i.test(line)), `${def.id} ${kind} ${platform}`);
        // One line of printable text: nothing typed into the terminal can press Enter.
        assert.ok(line === null || /^[\x20-\x7e]+$/.test(line), `${def.id} ${kind} ${platform}`);
        // Remote scripts and packages come over https from the vendor, never plain http.
        assert.ok(line === null || !/http:\/\//.test(line), `${def.id} ${kind} ${platform}`);
      }
    }
    assert.ok(commandFor(def.setup, 'install', 'linux'), `${def.id} can be installed on Linux`);
    if (def.setup.superseded) {
      assert.match(def.setup.superseded.since, /^\d{4}-\d{2}-\d{2}$/, def.id);
      assert.ok(agents.builtins().some((d) => d.id === def.setup.superseded.by && d.id !== def.id && d.setup), `${def.id} is replaced by a built-in agent`);
    }
  }
  assert.strictEqual(commandFor({ install: 'sudo npm install -g x' }, 'install', 'linux'), null);
  assert.strictEqual(commandFor({ install: { posix: 'a' } }, 'install', 'win32'), null);
});

test('the registry override only works for this machine', () => {
  assert.strictEqual(registryBase({}), 'https://registry.npmjs.org');
  assert.strictEqual(registryBase({ GHOSTDEV_AGENT_REGISTRY: 'http://127.0.0.1:4873/x' }), 'http://127.0.0.1:4873');
  assert.strictEqual(registryBase({ GHOSTDEV_AGENT_REGISTRY: 'https://registry.example.com' }), 'https://registry.npmjs.org');
  assert.strictEqual(registryBase({ GHOSTDEV_AGENT_REGISTRY: 'http://10.0.0.5:4873' }), 'https://registry.npmjs.org');
  assert.strictEqual(registryBase({ GHOSTDEV_AGENT_REGISTRY: 'nonsense' }), 'https://registry.npmjs.org');
});

test('GET /agents/versions: installed, latest and whether there is an update', async () => {
  const started = Date.now();
  const r = await app.api('GET', '/agents/versions');
  assert.strictEqual(r.status, 200);
  assert.ok(Date.now() - started < 60000, 'a CLI that hangs does not hold the answer');
  assert.strictEqual(r.json.updates, true);
  const a = byId(r.json);
  assert.ok(!a.shell && !a.fake, 'only agents with a setup are listed');

  assert.deepStrictEqual([a.claude.available, a.claude.installed, a.claude.latest, a.claude.update], [true, '2.1.0', '2.2.0', true]);
  assert.strictEqual(a.claude.updateCommand, 'claude update');
  assert.deepStrictEqual([a.codex.installed, a.codex.latest, a.codex.update], ['0.9.0', '0.9.0', false]);
  // A registry that fails, or answers something that is not a version: unknown, no update.
  assert.deepStrictEqual([a.gemini.installed, a.gemini.latest, a.gemini.update], ['0.74.1', null, false]);
  assert.deepStrictEqual([a.copilot.installed, a.copilot.latest, a.copilot.update], ['1.0.7', null, false]);
  // No registry is declared for Antigravity: its version is shown, nothing is asked.
  assert.deepStrictEqual([a.antigravity.installed, a.antigravity.latest, a.antigravity.source], ['1.6.5', null, null]);
  // A CLI that hangs or fails is installed with an unknown version.
  assert.deepStrictEqual([a.qwen.available, a.qwen.installed, a.qwen.update], [true, null, false]);
  assert.deepStrictEqual([a.pi.available, a.pi.installed, a.pi.latest, a.pi.update], [true, null, '9.9.9', false]);
  // Not installed: offered for installation, and its package is not looked up.
  assert.deepStrictEqual([a.kiro.available, a.kiro.installed], [false, null]);
  assert.deepStrictEqual([a.opencode.available, a.opencode.latest], [false, null]);
  // opencode documents an installer for POSIX only: nothing is offered on Windows.
  if (WIN) assert.strictEqual(a.opencode.installCommand, null);
  else assert.ok(a.opencode.installCommand.startsWith('curl -fsSL https://opencode.ai/'));
  assert.strictEqual(a.opencode.updateCommand, null, 'an update command that is not documented is not offered');
  assert.ok(!requests.some((q) => q.url.includes('opencode')));
  // Gemini CLI was replaced by Antigravity CLI for personal accounts: said, and only of it.
  assert.deepStrictEqual(a.gemini.superseded, { by: 'antigravity', name: 'Antigravity CLI', since: '2026-06-18' });
  for (const [id, agent] of Object.entries(a)) if (id !== 'gemini') assert.strictEqual(agent.superseded, null, id);
});

test('the registry gets a package name and nothing about the user', async () => {
  assert.ok(requests.length >= 5);
  for (const q of requests) {
    assert.strictEqual(q.method, 'GET');
    assert.match(q.url, /^\/(@[a-z0-9-]+\/)?[a-z0-9-]+\/latest$/);
    assert.deepStrictEqual(Object.keys(q.headers).sort(), ['accept', 'connection', 'host']);
    const sent = JSON.stringify(q);
    for (const secret of [h.home, h.tmp, '2.1.0', '0.74.1', 'testnode', 'user:secret']) assert.ok(!sent.includes(secret), secret);
  }
});

test('answers are cached: neither the CLIs nor the registry are asked twice', async () => {
  // `claude` and `agy` are left out: GET /stats asks them for their version too, once, when the
  // server starts, and on a busy machine that call can come this late.
  const calls = () => fs.readFileSync(ran, 'utf8').split('\n').filter((line) => line && !/^(claude|agy) /.test(line)).length;
  const before = { cli: calls(), registry: requests.length };
  await app.get('/agents/versions');
  await app.get('/agents/versions');
  assert.deepStrictEqual({ cli: calls(), registry: requests.length }, before);

  // refresh=1 reads the installed versions again, and still leaves the registry alone.
  fakeCli('claude', 'console.log("2.2.0 (Claude Code)");');
  const a = byId(await app.get('/agents/versions?refresh=1'));
  assert.deepStrictEqual([a.claude.installed, a.claude.update], ['2.2.0', false]);
  assert.ok(calls() > before.cli);
  assert.strictEqual(requests.length, before.registry + 0);
});

test('GHOSTDEV_AGENT_UPDATES=off: installed versions only, no request leaves', async () => {
  const before = requests.length;
  const off = await h.boot({
    PATH: bin + P.delimiter + systemPath, GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_AGENT_REGISTRY: registryUrl, GHOSTDEV_AGENT_UPDATES: 'off',
    GHOSTDEV_STATE_DIR: P.join(h.tmp, 'state-off')
  });
  try {
    const view = await off.get('/agents/versions');
    assert.strictEqual(view.updates, false);
    const a = byId(view);
    assert.deepStrictEqual([a.codex.installed, a.codex.latest, a.codex.update, a.codex.source], ['0.9.0', null, false, null]);
    assert.strictEqual(requests.length, before);
  } finally { await off.close(); }
});

test('POST /agents/setup types the command in a visible terminal and does not run it', async () => {
  const before = fs.readFileSync(ran, 'utf8');
  assert.strictEqual((await app.post('/agents/setup', { id: 'nope', action: 'install' })).status, 400);
  assert.strictEqual((await app.post('/agents/setup', { id: 'claude', action: 'remove' })).json.code, 'agentSetup.action');
  assert.strictEqual((await app.post('/agents/setup', { id: 'shell', action: 'install' })).json.code, 'agent.unknown');
  assert.strictEqual((await app.api('GET', '/agents/setup?id=claude&action=update')).status, 405);

  const r = await app.post('/agents/setup', { id: 'claude', action: 'update' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { session: 'g-setup-claude', command: 'claude update', action: 'update', agent: 'claude' });
  // The line is on the prompt of a shell the user can open...
  await waitFor(async () => String((await app.get('/sessions/peek?s=g-setup-claude&lines=40')).text).includes('claude update'), { what: 'the typed command' });
  assert.ok((await app.get('/sessions')).some((s) => s.name === 'g-setup-claude'));
  // ...and it has not run: the stand-in CLI records every call, and none came.
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.strictEqual(fs.readFileSync(ran, 'utf8'), before);

  // This test never presses Enter: the session is a login shell, whose profile may put the real
  // CLIs of this machine back on PATH.

  // A second request does not reuse or disturb the first terminal.
  const again = await app.post('/agents/setup', { id: 'claude', action: 'update' });
  assert.strictEqual(again.json.session, 'g-setup-claude-2');
  const install = await app.post('/agents/setup', { id: 'kiro', action: 'install' });
  assert.strictEqual(install.json.command, WIN ? "irm 'https://cli.kiro.dev/install.ps1' | iex" : 'curl -fsSL https://cli.kiro.dev/install | bash');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok(!fs.readFileSync(ran, 'utf8').includes('kiro'));
});
