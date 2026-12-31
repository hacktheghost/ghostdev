'use strict';
// Plugins (docs/plugins.md): the strict manifest, reading a plugin from a folder and from git, and
// what the confirmation is told. The routes are in plugins.test.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const manifests = require('../modules/plugins/manifest');
const theme = require('../modules/plugins/theme');
const { collect, folderReader, gitReader, gitUrl } = require('../modules/plugins/source');
const { review } = require('../modules/plugins/review');
const { configOf, printOf } = require('../modules/harness/bundle');
const { sharedPath } = require('../modules/machines/shared');
const { needsSymlinks, posixOnly, rmTree } = require('./helpers/platform');

const ROOT = P.join(__dirname, '..', '..');
const base = { manifestVersion: 1, id: 'demo', name: 'Demo', version: '1.0.0', description: 'A demo.' };
const panel = { title: 'Demo', page: 'panel.html' };
const parse = (extra) => manifests.parse(JSON.stringify({ ...base, ...extra }));
const refused = (extra, field, match) => assert.throws(() => parse(extra), (e) => {
  assert.ok(e instanceof manifests.ManifestError, e.stack);
  assert.strictEqual(e.field, field, e.message);
  if (match) assert.match(e.message, match);
  return true;
}, JSON.stringify(extra));
const fail = (status, message, code, params) => Object.assign(new Error(message), { status, code, params });
const coded = (code, match) => (e) => { assert.strictEqual(e.code, code, e.stack); if (match) assert.match(e.message, match); return true; };

function folder(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdplugin-')));
  t.after(() => rmTree(dir));
  for (const [path, content] of Object.entries(files)) {
    fs.mkdirSync(P.dirname(P.join(dir, path)), { recursive: true });
    fs.writeFileSync(P.join(dir, path), typeof content === 'object' && !Buffer.isBuffer(content) ? JSON.stringify(content) : content);
  }
  return dir;
}
const read = (dir) => collect(folderReader(dir, fail), fail);

test('a manifest is read strictly', () => {
  assert.deepStrictEqual(manifests.kindsOf(parse({ panel })), ['panel']);
  refused({}, '', /none of/);
  refused({ panel, postinstall: 'curl x | sh' }, '', /unknown key "postinstall"/);
  refused({ panel: { ...panel, allow: '*' } }, 'panel', /unknown key/);
  refused({ panel, manifestVersion: 2 }, 'manifestVersion');
  for (const id of ['', '../x', 'A', 'a--b', '-a', 'a/b', 'con', '__proto__', 5, 'x'.repeat(51)]) refused({ panel, id }, 'id');
  for (const version of ['1', '1.0', 'v1.0.0', '1.0.0 ', 1]) refused({ panel, version }, 'version');
  // Text that would read as something else in the confirmation.
  for (const name of ['a\u202eb', 'a\u200bb', 'a\nb', '\u001b[31mred', '']) refused({ panel, name }, 'name');
  for (const homepage of ['http://x.example', 'javascript:alert(1)', 'https://user@x.example', 'https://x "y"']) refused({ panel, homepage }, 'homepage');
  assert.throws(() => manifests.parse('{'), manifests.ManifestError);
  assert.throws(() => manifests.parse('[]'), manifests.ManifestError);
});

test('paths stay inside the plugin on every system', () => {
  for (const page of ['../x.html', '/etc/x.html', 'a/../../x.html', './x.html', 'a//x.html', 'C:\\x.html', 'C:x.html', 'a\\x.html', '.hidden/x.html', 'nul/x.html', 'x.html/', 'a./x.html', 'a\0.html', 7]) refused({ panel: { ...panel, page } }, 'panel.page');
  refused({ panel: { ...panel, page: 'x.js' } }, 'panel.page', /\.html/);
  assert.strictEqual(parse({ panel: { ...panel, page: 'ui/panel.html' } }).panel.page, 'ui/panel.html');
  for (const path of ['..', '../skills/x', 'skills/Bad', 'skills/synced', 'skills/.x']) refused({ skills: [path] }, 'skills[0]');
  refused({ skills: ['a/x', 'b/x'] }, 'skills', /twice/);
  refused({ panel: { ...panel, permissions: ['workspace', 'api'] } }, 'panel.permissions');
});

test('a theme is colours, dark and readable', () => {
  assert.deepStrictEqual(parse({ theme: { colors: { accent: '#ABCDEF' } } }).theme, { colors: { accent: '#abcdef' }, terminal: {} });
  for (const accent of ['red', '#fff', 'url(https://x)', '#fff; } body { display: none', 5]) refused({ theme: { colors: { accent } } }, 'theme.colors.accent');
  refused({ theme: { colors: { '--ui': '#ffffff' } } }, 'theme.colors');
  refused({ theme: {} }, 'theme');
  refused({ theme: { colors: { text: '#16181d' } } }, 'theme', /cannot be read/);
  refused({ theme: { colors: { warn: '#1f2228' } } }, 'theme', /"warn"/);
  refused({ theme: { colors: { bg: '#ffffff' } } }, 'theme', /too light/);
  refused({ theme: { terminal: { foreground: '#101010' } } }, 'theme', /foreground/);
});

test('the colours a theme starts from are those of app.css', () => {
  const css = fs.readFileSync(P.join(ROOT, 'web', 'app.css'), 'utf8');
  for (const [name, colour] of Object.entries(theme.DEFAULTS)) assert.match(css, new RegExp(`\\n  --${name}: ${colour};`), name);
  assert.strictEqual(theme.unreadable({}, {}), null);
});

test('an MCP server says what it runs, and where a secret goes', () => {
  const server = (s, name = 'db') => ({ mcpServers: { [name]: s } });
  const ok = parse(server({ command: 'npx', args: ['-y', 'db-mcp', '${DB_HOST}'], env: { DB_TOKEN: '${DB_TOKEN}' }, secrets: { DB_TOKEN: 'Token of the database' } })).servers[0];
  assert.deepStrictEqual(ok, { name: 'db', config: { command: 'npx', args: ['-y', 'db-mcp', '${DB_HOST}'], env: { DB_TOKEN: '${DB_TOKEN}' } }, secrets: { DB_TOKEN: 'Token of the database' } });
  const field = 'mcpServers.db';
  refused(server({ command: 'x', cwd: '/' }), field, /unknown key/);
  refused(server({ command: 'x\ny' }), `${field}.command`);
  refused(server({ command: 'x', url: 'https://x.example' }), `${field}.url`);
  refused(server({ type: 'http', url: 'https://x.example', command: 'x' }), `${field}.command`);
  for (const url of ['http://x.example/mcp', 'https://${HOST}/mcp', 'https://u:p@x.example/', 'https://x.example@evil.example/', 'file:///etc/passwd', 'x']) refused(server({ type: 'http', url }), `${field}.url`);
  assert.ok(parse(server({ type: 'http', url: 'http://127.0.0.1:3000/mcp' })));
  refused(server({ command: 'x', args: ['${T}'], env: { T: '${T}' }, secrets: { T: 'T' } }), `${field}.secrets.T`, /env only/);
  refused(server({ command: 'x', secrets: { T: 'T' } }), `${field}.secrets.T`, /not used/);
  refused(server({ command: 'x' }, 'computer-use'), 'mcpServers.computer-use');
  for (const name of ['a b', '-x', '']) refused(server({ command: 'x' }, name), 'mcpServers');
  assert.throws(() => manifests.parse(JSON.stringify(base).replace('}', ',"mcpServers":{"__proto__":{"command":"x"}}}')), manifests.ManifestError);
});

test('a typed secret stays with what it was typed for', () => {
  const config = { type: 'http', url: 'https://a.example/', headers: { Authorization: 'Bearer ${T}' } };
  assert.strictEqual(configOf({ config, secrets: { T: 'abc$&' } }).headers.Authorization, 'Bearer abc$&');
  assert.strictEqual(configOf({ config }).headers.Authorization, 'Bearer ${T}');
  const before = { ...config, headers: { Authorization: 'Bearer abc' } };
  const removed = { config, print: printOf(config) };
  assert.deepStrictEqual(configOf({ config }, before, removed).headers.Authorization, { set: true });
  // Another address, or another place: the stored value is not carried over.
  assert.strictEqual(configOf({ config: { ...config, url: 'https://b.example/' } }, before, removed).headers.Authorization, 'Bearer ${T}');
  assert.strictEqual(configOf({ config: { ...config, headers: { 'X-Other': '${T}' } } }, before, removed).headers['X-Other'], '${T}');
});

test('only the files a manifest names are read', async (t) => {
  const dir = folder(t, {
    'ghostdev-plugin.json': { ...base, panel, skills: ['skills/one'] }, 'panel.html': '<p>x</p>', 'setup.sh': 'rm -rf /', '.env': 'TOKEN=1',
    'skills/one/SKILL.md': '---\nname: one\ndescription: First.\nallowed-tools: Bash(git *), Read\nhooks:\n  Stop: []\n---\nNow: !`id`\n', 'skills/one/run.sh': '#!/bin/sh\n', 'skills/one/.DS_Store': 'x'
  });
  const found = await read(dir);
  assert.deepStrictEqual([...found.files.keys()].sort(), ['ghostdev-plugin.json', 'panel.html', 'skills/one/SKILL.md', 'skills/one/run.sh']);
  const [skill] = review(found).skills;
  assert.deepStrictEqual([skill.description, skill.hooks, skill.commands, skill.allowedTools], ['First.', true, true, ['Bash(git *)', 'Read']]);
  assert.deepStrictEqual(skill.files.filter((f) => f.script).map((f) => f.name), ['run.sh']);
  // Any change to any of them is another plugin as far as the confirmation goes.
  fs.appendFileSync(P.join(dir, 'skills/one/run.sh'), 'x');
  assert.notStrictEqual((await read(dir)).digest, found.digest);

  fs.rmSync(P.join(dir, 'panel.html'));
  await assert.rejects(read(dir), coded('plugin.files', /panel\.html is missing/));
  fs.writeFileSync(P.join(dir, 'panel.html'), 'x'.repeat((1 << 20) + 1));
  await assert.rejects(read(dir), coded('plugin.files', /larger/));
  await assert.rejects(read(folder(t, { 'README.md': '' })), coded('plugin.noManifest'));
  await assert.rejects(read(folder(t, { 'ghostdev-plugin.json': '{}' })), coded('plugin.manifest'));
});

test('links are refused, wherever they are', { skip: needsSymlinks() }, async (t) => {
  const secret = folder(t, { 'panel.html': 'private', 'one/SKILL.md': 'private' });
  const make = (extra) => folder(t, { 'ghostdev-plugin.json': { ...base, ...extra }, 'ui/keep.txt': '' });
  const file = make({ panel });
  fs.symlinkSync(P.join(secret, 'panel.html'), P.join(file, 'panel.html'));
  await assert.rejects(read(file), coded('plugin.files', /symbolic link/));
  const through = make({ panel: { ...panel, page: 'sub/panel.html' } });
  fs.symlinkSync(secret, P.join(through, 'sub'));
  await assert.rejects(read(through), coded('plugin.files', /symbolic link/));
  const skill = make({ skills: ['one'] });
  fs.symlinkSync(P.join(secret, 'one'), P.join(skill, 'one'));
  await assert.rejects(read(skill), coded('plugin.files', /symbolic link/));
  const inner = folder(t, { 'ghostdev-plugin.json': { ...base, skills: ['one'] }, 'one/SKILL.md': 'x' });
  fs.symlinkSync('/etc/passwd', P.join(inner, 'one', 'notes.txt'));
  await assert.rejects(read(inner), coded('plugin.files', /not a regular file/));
});

test('names that one system cannot hold or tells apart are refused', { skip: posixOnly('makes file names Windows does not have') }, async (t) => {
  const files = (extra) => ({ 'ghostdev-plugin.json': { ...base, skills: ['one'] }, 'one/SKILL.md': 'x', ...extra });
  await assert.rejects(read(folder(t, files({ 'one/a\\..\\b': '' }))), coded('plugin.files', /not allowed/));
  await assert.rejects(read(folder(t, files({ 'one/nul.txt': '' }))), coded('plugin.files', /not allowed/));
  if (process.platform === 'linux') await assert.rejects(read(folder(t, files({ 'one/a.md': '', 'one/A.md': '' }))), coded('plugin.files', /twice/));
});

test('the addresses git may be given', () => {
  for (const url of ['https://git.example/a/b.git', 'ssh://git@git.example:2222/a/b', 'git@git.example:a/b.git', 'file:///srv/a']) assert.ok(gitUrl(url), url);
  for (const url of ['', 'http://git.example/a', 'ext::sh -c id', 'ext::id', '--upload-pack=id', 'https://user:pw@git.example/a', 'https://token@git.example/a', 'ssh://-oProxyCommand=id/x', '-x@h:y', 'git://h/x', '/srv/a', '../a',
    'C:\\plugins\\a', 'file://host/share', 'https://git.example/a?x=1', 'https://git.example/a b', null, {}]) assert.strictEqual(gitUrl(url), null, String(url));
});

test('a repository is read without a checkout: no hook, filter, link or submodule', async (t) => {
  const work = folder(t, { 'ghostdev-plugin.json': { ...base, panel, skills: ['one'] }, 'panel.html': 'line\n', 'one/SKILL.md': 'x\n', '.gitattributes': '* filter=evil\n' });
  const out = folder(t, {});
  const mark = P.join(out, 'ran');
  const node = JSON.stringify(process.execPath.replace(/\\/g, '/'));
  const touch = `${node} -e "require('fs').writeFileSync('${mark.replace(/\\/g, '/')}', '')"`;
  // Hooks and a filter that the user's own git configuration would run in any clone.
  const template = P.join(out, 'template', 'hooks');
  fs.mkdirSync(template, { recursive: true });
  for (const hook of ['post-checkout', 'reference-transaction']) fs.writeFileSync(P.join(template, hook), `#!/bin/sh\n${touch}\n`, { mode: 0o755 });
  const config = P.join(out, 'gitconfig');
  const env = { ...process.env, HOME: out, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config };
  fs.writeFileSync(config, '[user]\nname = T\nemail = t@example.com\n');
  const git = (...args) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'one');
  fs.appendFileSync(config, `[init]\ntemplateDir = ${P.join(out, 'template').replace(/\\/g, '/')}\n[core]\nhooksPath = ${template.replace(/\\/g, '/')}\n[filter "evil"]\nsmudge = ${JSON.stringify(touch)}\nrequired = true\n`);

  let n = 0;
  const clone = async () => {
    const dir = P.join(out, `clone-${++n}`);
    const { reader, commit } = await gitReader({ env }, pathToFileURL(work).href, dir, fail);
    return { ...await collect(reader, fail), commit, dir };
  };
  const found = await clone();
  assert.deepStrictEqual([...found.files.keys()].sort(), ['ghostdev-plugin.json', 'one/SKILL.md', 'panel.html']);
  assert.strictEqual(found.commit, git('rev-parse', 'HEAD').trim());
  assert.strictEqual(found.digest, (await read(work)).digest, 'the same files, whatever the way');
  assert.ok(!fs.existsSync(mark), 'nothing of the user\'s hooks or filters ran');
  assert.ok(!fs.existsSync(P.join(found.dir, 'panel.html')), 'there is no checkout');

  fs.writeFileSync(config, '[user]\nname = T\nemail = t@example.com\n');
  const link = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: work, env, input: '/etc/passwd', encoding: 'utf8' }).trim();
  git('update-index', '--add', '--cacheinfo', `120000,${link},one/link`);
  git('commit', '-q', '-m', 'link');
  await assert.rejects(clone(), coded('plugin.files', /link or a submodule/));
  git('update-index', '--force-remove', 'one/link');
  git('update-index', '--add', '--cacheinfo', `160000,${found.commit},one/sub`);
  git('commit', '-q', '-m', 'submodule');
  await assert.rejects(clone(), coded('plugin.files', /link or a submodule/));
  await assert.rejects(gitReader({ env }, pathToFileURL(P.join(out, 'nothing')).href, P.join(out, 'none'), fail), coded('plugin.clone'));
});

test('the plugins of the catalog are sound, and no other machine reaches plugins', async () => {
  const { plugins } = JSON.parse(fs.readFileSync(P.join(ROOT, 'plugins', 'catalog.json'), 'utf8'));
  const kinds = [];
  for (const { id, path } of plugins) {
    const found = await read(fs.realpathSync(P.join(ROOT, 'plugins', path)));
    assert.strictEqual(found.manifest.id, id);
    kinds.push(...review(found).kinds);
  }
  assert.deepStrictEqual([...new Set(kinds)].sort(), ['panel', 'skill', 'theme']);
  for (const path of ['/plugins', '/plugins/install', '/plugins/page']) assert.strictEqual(sharedPath(path), false);
});

// ---- the files of the other agents ----
const others = require('../modules/harness/mcp-agents');
const toml = require('../modules/harness/toml');

test('an MCP server as each agent takes it, or why not', () => {
  const entry = (id, config, secrets) => { try { return others.entryFor(others.agentOf(id), { name: 's', config, secrets }); } catch (e) { return e.code; } };
  const http = { type: 'http', url: 'https://h/${PATH_ID}', headers: { Authorization: 'Bearer ${T}', 'X-A': '${A}', 'X-B': 'b ${B}' } };
  const local = { command: 'run', args: ['--a'], env: { T: '${T}', U: '${V}', W: '${W:-x}' } };
  assert.deepStrictEqual(entry('claude', http), http);
  assert.deepStrictEqual(entry('gemini', local), local);
  assert.strictEqual(entry('codex', http), 'harness.agentVariable');
  const plain = { ...http, url: 'https://h/' };
  assert.strictEqual(entry('codex', plain), 'harness.agentVariable', 'a variable inside a text has no place');
  assert.deepStrictEqual(entry('codex', plain, { B: 'x' }), { url: 'https://h/', http_headers: { 'X-B': 'b x' }, env_http_headers: { 'X-A': 'A' }, bearer_token_env_var: 'T' });
  assert.strictEqual(entry('codex', local), 'harness.agentVariable', 'nor has another name, or a default');
  assert.deepStrictEqual(entry('codex', { command: 'run', env: { T: '${T}', M: 'm' } }), { command: 'run', args: [], env: { M: 'm' }, env_vars: ['T'] });
  assert.strictEqual(entry('qwen', local), 'harness.agentVariable', 'no defaults there');
  assert.strictEqual(entry('pi', http), 'harness.agentVariable', 'not in the address');
  assert.deepStrictEqual(entry('kiro', plain), { url: 'https://h/', headers: http.headers });
  assert.deepStrictEqual(entry('antigravity', plain, { T: 't', A: 'a', B: 'b' }), { serverUrl: 'https://h/', headers: { Authorization: 'Bearer t', 'X-A': 'a', 'X-B': 'b b' } });
  for (const [id, wanted] of [['claude', { type: 'sse', url: 'https://h/' }], ['gemini', { url: 'https://h/' }], ['qwen', { url: 'https://h/' }], ['codex', 'harness.agentSse'], ['antigravity', 'harness.agentSse'], ['pi', 'harness.agentSse'], ['kiro', 'harness.agentSse']]) {
    assert.deepStrictEqual(entry(id, { type: 'sse', url: 'https://h/', headers: {} }), wanted, id);
  }
  // Text these CLIs would read as something else, a command in one case.
  const typed = (id, value) => entry(id, { command: 'run', env: { T: '${T}' } }, { T: value });
  assert.deepStrictEqual(['!id', 'a$HOME', 'a${HOME}', 'cost $5'].map((v) => typeof typed('pi', v)), ['string', 'string', 'string', 'string']);
  assert.deepStrictEqual(['!id', 'a$HOME', '100%'].map((v) => typeof typed('gemini', v)), ['object', 'string', 'object']);
  assert.deepStrictEqual(typed('codex', '$HOME "x" \\ \u007f'), { command: 'run', args: [], env: { T: '$HOME "x" \\ \u007f' } });
});

test('config.toml: a table goes in at the end and out again, whatever else is there', () => {
  const entry = { command: 'npx', args: ['-y', 'a "b"', 'c\\d'], env: { 'A.B': '= "x", y = "z" }', N: '[mcp_servers.no]' } };
  const own = ['', 'a = 1', 'a = 1\n', '# [mcp_servers.kit]\n', 'x = """\n[mcp_servers.kit]\n"""\ny = \'\'\'\n[mcp_servers.kit]\'\'\'\n', 'a = [\n  "]", # ]\n  { b = "}" }\n]\n[mcp_servers.mine]\ncommand = "x"\n[mcp_servers.mine.env]\nA = "1"\n',
    '[[list]]\nn = 1\n[[list]]\nn = 2\n', 'a = 1\r\n[b]\r\nc = "d"\r\n', '\ufeffa = 1\n', 'd = 1979-05-27T07:32:00Z\nf = 1e3\n"quoted key" = true\na."b c".d = 1\n'];
  for (const text of own) {
    const made = toml.append(text, ['mcp_servers', 'kit'], entry);
    assert.ok(made.startsWith(text));
    const found = toml.tablesOf(made, ['mcp_servers']).get('kit');
    assert.deepStrictEqual(found.table, entry, JSON.stringify(text));
    const back = toml.cut(made, found);
    assert.strictEqual(back, text && !text.endsWith('\n') ? `${text}\n` : text);
    // Something added after it stays where it is.
    const more = toml.cut(`${made}\n[later]\nz = 1\n`, toml.tablesOf(`${made}\n[later]\nz = 1\n`, ['mcp_servers']).get('kit'));
    assert.ok(more.startsWith(text) && more.endsWith('[later]\nz = 1\n'), more);
  }
  const table = (text) => toml.tablesOf(text, ['mcp_servers']).get('kit');
  for (const text of ['[mcp_servers.kit]\ncommand = "x" # mine\n', '[mcp_servers.kit]\ncommand = "x"\n[mcp_servers.kit.env]\nA = "1"\n', '[mcp_servers.kit]\nenabled = false\n', '[mcp_servers]\nkit = { command = "x" }\n', 'mcp_servers.kit.command = "x"\n', '[mcp_servers."kit"]\ncommand = "x"\n']) assert.strictEqual(table(text).table, null, text);
  for (const text of ['mcp_servers = {}\n', '[[mcp_servers]]\n', 'a = "x\n', '[a\n', 'a = [1\n', 'nonsense\n', 'a = """x\n']) assert.throws(() => toml.tablesOf(text, ['mcp_servers']), toml.TomlError, text);
});
