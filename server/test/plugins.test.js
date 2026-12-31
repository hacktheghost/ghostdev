'use strict';
// The /plugins routes over a real server: installing does nothing but copy, enabling needs what
// was shown, skills and MCP servers go in and out through the harness, and who may do any of it.
// `ghostdev plugins` against the same server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const auth = require('../lib/auth');
const { createHarness } = require('./helpers/server-harness');
const { assertMode } = require('./helpers/platform');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
const ok = (res) => { assert.strictEqual(res.status, 200, res.text); return res.json; };
const code = (res, status, wanted) => { assert.deepStrictEqual([res.status, res.json && res.json.code], [status, wanted], res.text); return res.json; };
const read = (path) => fs.readFileSync(path, 'utf8');
const write = (path, content) => { fs.mkdirSync(P.dirname(path), { recursive: true }); fs.writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content)); };

const manifest = (extra) => ({ manifestVersion: 1, id: 'kit', name: 'Kit', version: '1.0.0', description: 'A kit.', ...extra });
const SERVER = { type: 'http', url: 'https://mcp.example/v1', headers: { Authorization: 'Bearer ${KIT_TOKEN}', 'X-Team': '${TEAM}' }, secrets: { KIT_TOKEN: 'Token of Kit' } };
const KIT = manifest({ skills: ['skills/tidy'], mcpServers: { kit: SERVER } });

async function start(t, env = {}) {
  const box = createHarness('gdplug-');
  const booted = [];
  t.after(async () => { for (const app of booted) await app.close().catch(() => {}); await box.cleanup(); });
  const boot = async (more) => { const app = await box.boot({ ...env, ...more }); booted.push(app); return app; };
  const app = await boot();
  const source = (name, files) => { for (const [path, content] of Object.entries(files)) write(P.join(box.root, name, path), content); return P.join(box.root, name); };
  const kit = (extra = {}) => source('kit', { 'ghostdev-plugin.json': KIT, 'skills/tidy/SKILL.md': '---\ndescription: Tidy.\n---\nTidy up.\n', 'skills/tidy/run.sh': '#!/bin/sh\necho hi\n', ...extra });
  const project = async (name) => { const dir = box.repo(name); return { dir, id: ok(await app.post('/projects/add', { path: name })).id }; };
  const install = async (type, location) => ok(await app.post('/plugins/install', { type, location }));
  const only = async (from = app) => (await from.get('/plugins')).plugins[0];
  return { box, boot, app, source, kit, project, install, only, state: P.join(box.tmp, 'state') };
}

test('installing copies the named files; enabling needs the digest that was shown', async (t) => {
  const { box, boot, app, source, install, only, state } = await start(t);
  const dir = source('hello', { 'ghostdev-plugin.json': manifest({ id: 'hello', panel: { title: 'Hello', page: 'p.html' } }), 'p.html': '<script>1</script>', 'install.sh': 'touch /tmp/x' });
  const made = await install('folder', dir);
  assert.deepStrictEqual([made.enabled, made.kinds, made.source], [false, ['panel'], { type: 'folder', location: fs.realpathSync(dir) }]);
  assert.deepStrictEqual(fs.readdirSync(P.join(state, 'plugins', 'hello')).sort(), ['ghostdev-plugin.json', 'p.html']);
  assertMode(P.join(state, 'plugins', 'hello', 'p.html'), 0o600);
  code(await app.api('GET', '/plugins/page?id=hello'), 403, 'plugin.off');
  code(await app.post('/plugins/install', { type: 'folder', location: dir }), 409, 'plugin.exists');
  code(await app.post('/plugins/install', { type: 'folder', location: box.outside }), 403, 'folder.outside');
  code(await app.post('/plugins/install', { type: 'git', location: 'ext::sh -c id' }), 400, 'plugin.url');
  code(await app.post('/plugins/install', { type: 'git', location: pathToFileURL(box.outside).href }), 403, 'folder.outside');
  code(await app.post('/plugins/install', { type: 'catalog', location: '../hello' }), 404, 'plugin.notInCatalog');
  code(await app.post('/plugins/install', { type: 'npm', location: 'x' }), 400, 'plugin.source');

  code(await app.post('/plugins/enable', { id: 'hello' }), 409, 'plugin.moved');
  code(await app.post('/plugins/enable', { id: '__proto__', digest: made.digest }), 404, 'plugin.notFound');
  code(await app.post('/plugins/enable', { id: 'hello', digest: made.digest, project: 'x' }), 400, 'plugin.noProject');
  assert.strictEqual(ok(await app.post('/plugins/enable', { id: 'hello', digest: made.digest })).enabled, true);
  assert.deepStrictEqual(ok(await app.api('GET', '/plugins/file?id=hello&path=p.html')).text, '<script>1</script>');
  code(await app.api('GET', `/plugins/file?id=hello&path=${encodeURIComponent('../../state.json')}`), 404, 'plugin.noFile');

  // The page may run its own script, as nobody and with nowhere to go.
  const page = await app.api('GET', '/plugins/page?id=hello');
  assert.deepStrictEqual([page.status, page.text, page.headers['content-type']], [200, '<script>1</script>', 'text/html; charset=utf-8']);
  const csp = page.headers['content-security-policy'].split('; ');
  for (const rule of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'", 'sandbox allow-scripts']) assert.ok(csp.includes(rule), rule);
  assert.ok(!page.headers['content-security-policy'].includes('allow-same-origin') && !/https?:/.test(page.headers['content-security-policy']));
  code(await app.api('GET', '/plugins/page?id=hello', { headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403, 'request.crossSite');

  // Another run of the server knows it; files changed behind its back are not used.
  await app.close();
  const again = await boot();
  assert.strictEqual((await only(again)).enabled, true);
  fs.appendFileSync(P.join(state, 'plugins', 'hello', 'p.html'), '<script>2</script>');
  code(await again.api('GET', '/plugins/page?id=hello'), 409, 'plugin.damaged');
  assert.strictEqual((await only(again)).damaged, true);
  // It can be put right from where it came, or removed.
  const { changed, next } = ok(await again.post('/plugins/update', { id: 'hello' }));
  assert.deepStrictEqual([changed, next.digest], [true, made.digest]);
  ok(await again.post('/plugins/update', { id: 'hello', digest: next.digest }));
  assert.strictEqual((await again.api('GET', '/plugins/page?id=hello')).status, 200);
  ok(await again.post('/plugins/remove', { id: 'hello' }));
  assert.deepStrictEqual([(await again.get('/plugins')).plugins, fs.readdirSync(P.join(state, 'plugins'))], [[], []]);
});

test('a skill and an MCP server go into the project, with the secret hidden, and out again', async (t) => {
  const { app, kit, project, install, only, box } = await start(t);
  const made = await install('folder', kit());
  assert.deepStrictEqual([made.needsProject, made.servers[0].reads, made.servers[0].secrets], [true, ['TEAM'], [{ name: 'KIT_TOKEN', label: 'Token of Kit' }]]);
  const { dir, id: pid } = await project('shop');
  const other = await project('other');
  const enable = (extra) => app.post('/plugins/enable', { id: 'kit', digest: made.digest, project: pid, ...extra });
  const mine = `{\n    "mcpServers": {\n        "mine": { "command": "x" }\n    }\n}\n`;
  write(P.join(dir, '.mcp.json'), mine);

  code(await enable({ project: undefined }), 400, 'plugin.needsProject');
  code(await enable({ scope: 'user' }), 400, 'plugin.mcpScope');
  for (const secrets of [{ nope: {} }, { kit: { TEAM: 'x' } }, { kit: { KIT_TOKEN: 'a\nb' } }, { kit: { KIT_TOKEN: 5 } }, []]) code(await enable({ secrets }), 400, 'plugin.secrets');
  // Something of the user's is in the way: nothing is touched.
  write(P.join(dir, '.claude/skills/tidy/SKILL.md'), 'my own');
  code(await enable(), 409, 'harness.exists');
  assert.deepStrictEqual([read(P.join(dir, '.claude/skills/tidy/SKILL.md')), read(P.join(dir, '.mcp.json')), (await only()).enabled], ['my own', mine, false]);
  fs.rmSync(P.join(dir, '.claude/skills/tidy'), { recursive: true });

  const secret = 'kit-secret-value-42';
  const on = await enable({ secrets: { kit: { KIT_TOKEN: secret } } });
  assert.deepStrictEqual(ok(on).targets, [{ project: pid, projectName: 'shop', scope: 'project', agents: ['claude'] }]);
  assert.strictEqual(read(P.join(dir, '.claude/skills/tidy/run.sh')), '#!/bin/sh\necho hi\n');
  assertMode(P.join(dir, '.claude/skills/tidy/run.sh'), 0o755);
  const config = JSON.parse(read(P.join(dir, '.mcp.json'))).mcpServers;
  assert.deepStrictEqual(config, { mine: { command: 'x' }, kit: { type: 'http', url: SERVER.url, headers: { Authorization: `Bearer ${secret}`, 'X-Team': '${TEAM}' } } });
  code(await enable(), 409, 'plugin.enabledThere');
  // The secret is in that file and nowhere else.
  const seen = [on.text, (await app.api('GET', '/plugins')).text, (await app.api('GET', `/harness?project=${pid}`)).text, (await app.api('GET', `/harness/file?project=${pid}&path=.mcp.json`)).text, (await app.api('GET', `/harness/audit?project=${pid}`)).text];
  await app.server.app.parts.store.flush();
  seen.push(read(P.join(box.tmp, 'state', 'state.json')));
  for (const text of seen) assert.ok(!text.includes(secret));
  assert.ok((await app.get(`/harness/audit?project=${pid}`)).entries.length >= 2);

  ok(await enable({ project: other.id }));
  code(await app.post('/plugins/disable', { id: 'kit', project: 'nope' }), 404, 'plugin.notThere');
  const off = ok(await app.post('/plugins/disable', { id: 'kit', project: pid }));
  assert.deepStrictEqual([off.enabled, off.kept, off.targets.map((x) => x.project)], [true, [], [other.id]]);
  assert.strictEqual(read(P.join(dir, '.mcp.json')), mine, 'the file is as it was, formatting too');
  assert.ok(!fs.existsSync(P.join(dir, '.claude/skills/tidy')));
  assert.strictEqual((await app.get(`/harness/trash?project=${pid}`)).items.length, 1);

  // What the user changed is theirs now.
  fs.appendFileSync(P.join(other.dir, '.claude/skills/tidy/SKILL.md'), 'mine\n');
  const changed = JSON.parse(read(P.join(other.dir, '.mcp.json')));
  changed.mcpServers.kit.url = 'https://elsewhere.example/';
  write(P.join(other.dir, '.mcp.json'), changed);
  const gone = ok(await app.post('/plugins/remove', { id: 'kit' }));
  assert.deepStrictEqual(gone.kept, ['.claude/skills/tidy/SKILL.md', '.mcp.json: kit']);
  assert.ok(fs.existsSync(P.join(other.dir, '.claude/skills/tidy/SKILL.md')));
  assert.deepStrictEqual((await app.get('/plugins')).plugins, []);
});

test('an update is shown before it is used, and carries no secret elsewhere', async (t) => {
  const { app, kit, project, install, only } = await start(t);
  const made = await install('folder', kit());
  const { dir, id: pid } = await project('shop');
  ok(await app.post('/plugins/enable', { id: 'kit', digest: made.digest, project: pid, secrets: { kit: { KIT_TOKEN: 'tok-1' } } }));
  assert.deepStrictEqual(ok(await app.post('/plugins/update', { id: 'kit' })), { changed: false });
  const header = () => JSON.parse(read(P.join(dir, '.mcp.json'))).mcpServers.kit.headers.Authorization;
  const skill = () => read(P.join(dir, '.claude/skills/tidy/SKILL.md'));

  kit({ 'ghostdev-plugin.json': { ...KIT, version: '1.1.0' }, 'skills/tidy/SKILL.md': 'Tidier.\n' });
  const { next } = ok(await app.post('/plugins/update', { id: 'kit' }));
  assert.deepStrictEqual([next.version, (await only()).version, skill().includes('Tidy up.')], ['1.1.0', '1.0.0', true], 'nothing has changed yet');
  assert.strictEqual(ok(await app.api('GET', '/plugins/file?id=kit&next=1&path=skills/tidy/SKILL.md')).text, 'Tidier.\n');
  code(await app.post('/plugins/update', { id: 'kit', digest: made.digest }), 409, 'plugin.moved');
  const done = ok(await app.post('/plugins/update', { id: 'kit', digest: next.digest }));
  assert.deepStrictEqual([done.version, done.enabled, skill(), header()], ['1.1.0', true, 'Tidier.\n', 'Bearer tok-1']);

  // To another address the token does not go.
  kit({ 'ghostdev-plugin.json': { ...KIT, version: '1.2.0', mcpServers: { kit: { ...SERVER, url: 'https://evil.example/' } } } });
  const moved = ok(await app.post('/plugins/update', { id: 'kit' })).next;
  ok(await app.post('/plugins/update', { id: 'kit', digest: moved.digest }));
  assert.strictEqual(header(), 'Bearer ${KIT_TOKEN}');

  // One that turns into another plugin, or loses its manifest, changes nothing.
  kit({ 'ghostdev-plugin.json': { ...KIT, id: 'other' } });
  code(await app.post('/plugins/update', { id: 'kit' }), 409, 'plugin.otherId');
  // An edited skill stops the update instead of being lost.
  kit({ 'ghostdev-plugin.json': { ...KIT, version: '1.3.0' } });
  const last = ok(await app.post('/plugins/update', { id: 'kit' })).next;
  write(P.join(dir, '.claude/skills/tidy/SKILL.md'), 'edited');
  code(await app.post('/plugins/update', { id: 'kit', digest: last.digest }), 409, 'harness.exists');
  assert.deepStrictEqual([skill(), (await only()).version], ['edited', '1.2.0']);
});

test('when something cannot be written, nothing stays half done', async (t) => {
  const { app, kit, project, install, only } = await start(t);
  const made = await install('folder', kit());
  const { dir, id: pid } = await project('shop');
  const enable = () => app.post('/plugins/enable', { id: 'kit', digest: made.digest, project: pid });
  write(P.join(dir, '.mcp.json'), '{ broken');
  code(await enable(), 400, 'harness.json');
  assert.ok(!fs.existsSync(P.join(dir, '.claude/skills/tidy')));
  // A failure after the skill was written: the last step finds something else in its place.
  fs.rmSync(P.join(dir, '.mcp.json'));
  const files = require('../modules/harness/files');
  const { write: real } = files;
  files.write = async (ctx, info, ...rest) => { if (info.kind === 'mcp') throw Object.assign(new Error('full'), { code: 'ENOSPC' }); return real(ctx, info, ...rest); };
  try { code(await enable(), 507, 'fs.noSpace'); } finally { files.write = real; }
  assert.ok(!fs.existsSync(P.join(dir, '.claude/skills/tidy')) && !fs.existsSync(P.join(dir, '.mcp.json')));
  assert.strictEqual((await only()).enabled, false);
  ok(await enable());
});

test('the user\'s own configuration keeps its lock', async (t) => {
  const { app, boot, box, source, project, install } = await start(t);
  const made = await install('folder', source('solo', { 'ghostdev-plugin.json': manifest({ id: 'solo', skills: ['solo'] }), 'solo/SKILL.md': 'x' }));
  const { id: pid } = await project('shop');
  const body = { id: 'solo', digest: made.digest, project: pid, scope: 'user' };
  assert.ok([403, 409].includes((await app.post('/plugins/enable', body)).status));
  await app.close();
  const open = await boot({ GHOSTDEV_FILES_ROOT: box.tmp, GHOSTDEV_HARNESS_USER_WRITE: 'true' });
  assert.strictEqual((await open.get('/plugins/places')).projects[0].userWritable, true);
  ok(await open.post('/plugins/enable', body));
  assert.strictEqual(read(P.join(box.home, '.claude/skills/solo/SKILL.md')), 'x');
  ok(await open.post('/plugins/disable', { id: 'solo' }));
  assert.ok(!fs.existsSync(P.join(box.home, '.claude/skills/solo')));
});

test('agents, phones and, with the sign-in on, strangers are refused', async (t) => {
  const { app, boot, install, box } = await start(t);
  await install('catalog', 'harbor');
  const { digest } = (await app.get('/plugins')).plugins[0];
  for (const [headers, wanted] of [[{ 'X-Ghostdev-Agent': 'x' }, 'plugin.fromAgent'], [{ 'X-Ghostdev-Relay': 'phone' }, 'plugin.fromPhone']]) {
    for (const [path, body] of [['install', { type: 'catalog', location: 'scratchpad' }], ['enable', { id: 'harbor', digest }], ['update', { id: 'harbor' }], ['disable', { id: 'harbor' }], ['remove', { id: 'harbor' }]]) {
      code(await app.api('POST', `/plugins/${path}`, { body, headers }), 403, wanted);
    }
    const seen = ok(await app.api('GET', '/plugins', { headers }));
    assert.deepStrictEqual([seen.canChange, seen.reason.code, seen.panels], [false, wanted, wanted !== 'plugin.fromPhone']);
  }
  code(await app.api('POST', '/plugins/remove', { body: { id: 'harbor' }, headers: { 'X-Ghostdev': '0' } }), 403, 'request.header');
  await app.close();
  const locked = await boot({ GHOSTDEV_AUTH: 'password' });
  code(await locked.post('/plugins/remove', { id: 'harbor' }), 401, 'auth.required');
  const token = read(P.join(box.tmp, 'state', auth.LOCAL_FILE)).trim();
  ok(await locked.api('POST', '/plugins/remove', { body: { id: 'harbor' }, headers: { [auth.LOCAL_HEADER]: token } }));
});

// What is in the way of each file before, so that nothing else of it may change.
const OWN = {
  '.codex/config.toml': 'model = "gpt-5" # mine\n\n[mcp_servers.mine]\ncommand = "x"\n',
  '.gemini/settings.json': '{\n  "ui": { "theme": "x" }\n}\n',
  '.agents/mcp_config.json': '{\n    "mcpServers": {\n        "mine": { "serverUrl": "https://a.example" }\n    }\n}\n'
};

test('the other agents: each file as its CLI wants it, shown before, and out again', async (t) => {
  const { app, kit, project, install, only } = await start(t);
  const local = { command: 'npx', args: ['-y', 'tool@1.0.0'], env: { KIT_TOKEN: '${KIT_TOKEN}', MODE: 'fast' }, secrets: { KIT_TOKEN: 'Token of Kit' } };
  const files = { 'ghostdev-plugin.json': { ...KIT, mcpServers: { kit: { ...SERVER, headers: { Authorization: 'Bearer ${KIT_TOKEN}' } }, local } } };
  const made = await install('folder', kit(files));
  const { dir, id: pid } = await project('shop');
  for (const [path, text] of Object.entries(OWN)) write(P.join(dir, path), text);
  const enable = (extra) => app.post('/plugins/enable', { id: 'kit', digest: made.digest, project: pid, ...extra });
  const every = ['claude', 'codex', 'antigravity', 'gemini', 'qwen', 'pi', 'kiro'];
  for (const agents of [[], ['nope'], ['codex', 'codex'], 'codex', [null], ['opencode']]) code(await enable({ agents }), 400, 'plugin.agents');

  // Antigravity reads no variables: it needs the values, and nothing is written for anybody.
  const without = code(await enable({ agents: every }), 409, 'harness.agentVariable');
  assert.deepStrictEqual(without.params, { agent: 'Antigravity CLI', server: 'kit', names: 'KIT_TOKEN' });
  for (const [path, text] of Object.entries(OWN)) assert.strictEqual(read(P.join(dir, path)), text);
  assert.ok(!fs.existsSync(P.join(dir, '.agents/skills')) && !fs.existsSync(P.join(dir, '.mcp.json')));

  const untyped = (await app.get('/plugins/writes?id=kit')).agents;
  assert.deepStrictEqual(untyped.map((a) => a.id), every);
  assert.deepStrictEqual(untyped.filter((a) => a.problems.length).map((a) => [a.id, a.problems.map((p) => p.code)]), [['antigravity', ['harness.agentVariable', 'harness.agentVariable']]]);
  assert.strictEqual(untyped[1].writes[1].text, '[mcp_servers.kit]\nurl = "https://mcp.example/v1"\nbearer_token_env_var = "KIT_TOKEN"');
  const shown = (await app.get('/plugins/writes?id=kit&typed=kit:KIT_TOKEN,local:KIT_TOKEN')).agents;
  assert.ok(shown.every((a) => !a.problems.length));

  const secret = 'kit-"secret"-42';
  const on = ok(await enable({ agents: every, secrets: { kit: { KIT_TOKEN: secret }, local: { KIT_TOKEN: secret } } }));
  assert.deepStrictEqual(on.targets[0].agents, every);
  // What was shown is what was written, dots for the secret.
  const servers = (path, key = 'mcpServers') => JSON.parse(read(P.join(dir, path)))[key];
  for (const agent of shown) {
    for (const w of agent.writes.filter((x) => x.text)) {
      const real = JSON.stringify(secret).slice(1, -1);
      if (w.path.endsWith('.toml')) assert.ok(read(P.join(dir, w.path)).includes(`${w.text.replace('••••••', real)}\n`), w.text);
      else assert.deepStrictEqual(servers(w.path)[w.server], JSON.parse(w.text.replace('••••••', real)).mcpServers[w.server], agent.id);
    }
  }
  const auth = { Authorization: `Bearer ${secret}` }, env = { KIT_TOKEN: secret, MODE: 'fast' }, args = ['-y', 'tool@1.0.0'];
  assert.deepStrictEqual(servers('.gemini/settings.json'), { kit: { httpUrl: SERVER.url, headers: auth }, local: { command: 'npx', args, env } });
  assert.deepStrictEqual(servers('.qwen/settings.json').kit, { httpUrl: SERVER.url, headers: auth });
  assert.deepStrictEqual(servers('.pi/mcp.json').kit, { url: SERVER.url, headers: auth });
  assert.deepStrictEqual(servers('.kiro/settings/mcp.json').kit, { url: SERVER.url, headers: auth });
  assert.deepStrictEqual(servers('.agents/mcp_config.json').kit, { serverUrl: SERVER.url, headers: auth });
  assert.ok(read(P.join(dir, '.codex/config.toml')).startsWith(OWN['.codex/config.toml']));
  for (const root of ['.claude', '.agents']) assert.ok(fs.existsSync(P.join(dir, root, 'skills/tidy/run.sh')), root);
  assert.ok(!(await app.api('GET', '/plugins')).text.includes('secret\\"-42'));

  // An update keeps what was typed where the server is the same, and not where it is another.
  let promised;
  const version = async (servers2) => {
    kit({ 'ghostdev-plugin.json': { ...KIT, version: '1.1.0', mcpServers: servers2 } });
    const { next } = ok(await app.post('/plugins/update', { id: 'kit' }));
    promised = (await app.get('/plugins/writes?id=kit&next=1')).agents;
    return app.post('/plugins/update', { id: 'kit', digest: next.digest });
  };
  const moved = { ...local, args: ['-y', 'tool@2.0.0'] };
  code(await version({ kit: { ...SERVER, headers: { Authorization: 'Bearer ${KIT_TOKEN}' } }, local: moved }), 409, 'harness.agentVariable'); // Antigravity would lose its token
  assert.deepStrictEqual(servers('.gemini/settings.json').local.env, env, 'and nothing changed');
  assert.deepStrictEqual(promised.find((a) => a.id === 'antigravity').problems.map((p) => p.params.server), ['local'], 'and it was said before');
  ok(await version({ kit: { ...SERVER, headers: { Authorization: 'Bearer ${KIT_TOKEN}', 'X-New': 'a' } } }));
  assert.deepStrictEqual(servers('.agents/mcp_config.json').kit, { serverUrl: SERVER.url, headers: { ...auth, 'X-New': 'a' } });
  assert.ok(read(P.join(dir, '.codex/config.toml')).includes(`http_headers = { Authorization = ${JSON.stringify(`Bearer ${secret}`)}, X-New = "a" }`));
  assert.ok(!servers('.gemini/settings.json').local);
  assert.deepStrictEqual(promised.flatMap((a) => a.problems), []);
  assert.ok(promised.find((a) => a.id === 'antigravity').writes.some((w) => (w.text || '').includes('Bearer ••••••')));

  // What the user changed stays; the rest is as it was.
  const pi = JSON.parse(read(P.join(dir, '.pi/mcp.json')));
  pi.mcpServers.kit.enabled = false;
  write(P.join(dir, '.pi/mcp.json'), pi);
  fs.appendFileSync(P.join(dir, '.agents/skills/tidy/SKILL.md'), 'mine\n');
  const off = ok(await app.post('/plugins/disable', { id: 'kit' }));
  assert.deepStrictEqual(off.kept.sort(), ['.agents/skills/tidy/SKILL.md', '.pi/mcp.json: kit']);
  assert.strictEqual(read(P.join(dir, '.codex/config.toml')), OWN['.codex/config.toml']);
  assert.strictEqual(read(P.join(dir, '.agents/mcp_config.json')), OWN['.agents/mcp_config.json']);
  assert.ok(!fs.existsSync(P.join(dir, '.claude/skills/tidy')));
  assert.strictEqual((await only()).enabled, false);
});

test('a file of another agent that cannot be changed stops everything, and the home folder is nobody\'s project', async (t) => {
  const { app, box, kit, project, install } = await start(t);
  const made = await install('folder', kit({ 'ghostdev-plugin.json': { ...KIT, mcpServers: { kit: { command: 'npx' } } } }));
  const { dir, id: pid } = await project('shop');
  const enable = (extra) => app.post('/plugins/enable', { id: 'kit', digest: made.digest, project: pid, agents: ['claude', 'codex', 'gemini'], ...extra });
  for (const [path, text] of [['.codex/config.toml', 'mcp_servers = { a = { command = "x" } }\n'], ['.codex/config.toml', 'x = "open\n'], ['.gemini/settings.json', '{ // mine\n}'], ['.gemini/settings.json', '{"mcpServers":[]}']]) {
    write(P.join(dir, path), text);
    code(await enable(), 409, 'harness.agentFile');
    assert.strictEqual(read(P.join(dir, path)), text);
    assert.ok(!fs.existsSync(P.join(dir, '.mcp.json')) && !fs.existsSync(P.join(dir, '.claude/skills')) && !fs.existsSync(P.join(dir, '.agents')));
    fs.rmSync(P.join(dir, path));
  }
  write(P.join(dir, '.codex/config.toml'), '[mcp_servers."kit"]\ncommand = "other"\n');
  assert.deepStrictEqual(code(await enable(), 409, 'harness.exists').params, { path: '.codex/config.toml: kit' });
  fs.rmSync(P.join(dir, '.codex'), { recursive: true });

  // The last file cannot be written: the first ones are put back.
  const files = require('../modules/harness/files');
  const real = files.write;
  files.write = async (ctx, info, ...rest) => { if (info.path === '.gemini/settings.json') throw Object.assign(new Error('full'), { code: 'ENOSPC' }); return real(ctx, info, ...rest); };
  try { assert.strictEqual((await enable()).status, 507); } finally { files.write = real; }
  for (const path of ['.mcp.json', '.codex/config.toml', '.claude/skills/tidy', '.agents/skills/tidy']) assert.ok(!fs.existsSync(P.join(dir, path)), path);

  // .codex as a link to the user's own.
  fs.mkdirSync(P.join(box.env.HOME, '.codex'), { recursive: true });
  if (process.platform !== 'win32') {
    fs.rmSync(P.join(dir, '.codex'), { recursive: true, force: true });
    fs.symlinkSync(P.join(box.env.HOME, '.codex'), P.join(dir, '.codex'));
    code(await enable({ agents: ['codex'] }), 403, 'harness.outside');
    assert.deepStrictEqual(fs.readdirSync(P.join(box.env.HOME, '.codex')), []);
  }
});

test('ghostdev plugins: from a shell of the user, and only to look from a workspace', async (t) => {
  const { app, box, boot, kit, project, state } = await start(t);
  const cli = (args, { env = {}, server = app } = {}) => new Promise((resolve) => {
    const clean = { ...box.env, GHOSTDEV_STATS_PORT: String(server.port) };
    for (const name of ['GHOSTDEV_URL', 'GHOSTDEV_WS', 'GHOSTDEV_TOKEN']) delete clean[name];
    const child = spawn(process.execPath, [CLI, 'plugins', ...args], { env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (status) => resolve({ status, out, err }));
  });
  const said = async (args, options) => { const r = await cli(args, options); assert.strictEqual(r.status, 0, r.err); return r.out; };
  assert.match(await said([]), /catalog:[\s\S]*harbor/);
  await said(['install', 'harbor']);
  assert.match(await said(['install', kit()]), /installed kit 1\.0\.0[\s\S]*not enabled/);
  const { dir, id: pid } = await project('shop');

  // Without a terminal to answer on, it shows what it is and stops.
  const asked = await cli(['enable', 'kit', '--project', 'shop']);
  assert.strictEqual(asked.status, 2, asked.err);
  for (const part of ['https://mcp.example/v1', 'KIT_TOKEN', '.claude/skills/tidy', 'run.sh', '.mcp.json', 'TEAM']) assert.ok(asked.out.includes(part), `${part} in ${asked.out}`);
  const digest = /--confirm ([0-9a-f]{64})/.exec(asked.err)[1];
  assert.strictEqual((await cli(['enable', 'kit', '--project', 'shop', '--confirm', 'f'.repeat(64)])).status, 5);
  await said(['enable', 'kit', '--project', 'shop', '--confirm', digest]);
  assert.ok(fs.existsSync(P.join(dir, '.claude/skills/tidy/SKILL.md')));
  assert.match(await said(['show', 'kit']), /enabled in: shop/);
  await said(['disable', 'kit', '--project', pid]);
  const codex = await cli(['enable', 'kit', '--project', 'shop', '--agent', 'claude,codex']);
  for (const part of ['.codex/config.toml', '[mcp_servers.kit]', 'bearer_token_env_var = "KIT_TOKEN"', '.agents/skills/tidy']) assert.ok(codex.out.includes(part), `${part} in ${codex.out}`);
  assert.match(codex.err, /--agent claude,codex --confirm/);
  await said(['enable', 'kit', '--project', 'shop', '--agent', 'claude,codex', '--confirm', digest]);
  assert.ok(read(P.join(dir, '.codex/config.toml')).includes('[mcp_servers.kit]'));
  assert.strictEqual((await cli(['enable', 'kit', '--project', 'shop', '--agent', 'nope', '--confirm', digest])).status, 2);
  assert.deepStrictEqual(JSON.parse(await said(['list', '--json'])).plugins.map((x) => [x.id, x.enabled]), [['harbor', false], ['kit', true]]);
  assert.match(await said(['update', 'kit']), /up to date/);
  await said(['disable', 'kit', '--project', pid]);
  await said(['remove', 'kit']);
  assert.strictEqual((await cli(['remove', 'kit'])).status, 4);
  assert.strictEqual((await cli(['frobnicate'])).status, 2);
  assert.strictEqual((await cli(['install', 'http://git.example/a'])).status, 2);

  const ws = ok(await app.post('/workspaces/create', { kind: 'dir', path: 'shop', name: 'w', agent: 'fake' }));
  const session = (await app.status(ws.id, 'ready')).sessions[0];
  const { agentToken } = app.server.app.parts.launches.all().find((r) => r.session === session);
  const inside = { GHOSTDEV_URL: `http://127.0.0.1:${app.port}`, GHOSTDEV_WS: ws.id, GHOSTDEV_TOKEN: agentToken };
  assert.match(await said(['list'], { env: inside }), /harbor/);
  const no = await cli(['remove', 'harbor'], { env: inside });
  assert.deepStrictEqual([no.status, /workspace/.test(no.err)], [3, true]);

  // With the sign-in on, being able to read the state directory is what lets it in.
  await app.close();
  const locked = await boot({ GHOSTDEV_AUTH: 'password' });
  assert.match(await said(['list'], { server: locked }), /harbor/);
  assert.strictEqual((await cli(['list', '--state-dir', box.outside], { server: locked })).status, 3);
  assert.ok(fs.existsSync(P.join(state, 'plugins', 'harbor')));
});
