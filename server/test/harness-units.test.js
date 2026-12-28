'use strict';
// The pieces of the harness module: the JSON editor, the frontmatter reader, secret masking, which
// paths it accepts, and what it reports as wrong.
const test = require('node:test');
const assert = require('node:assert');
const json = require('../modules/harness/json');
const frontmatter = require('../modules/harness/frontmatter');
const secrets = require('../modules/harness/secrets');
const validate = require('../modules/harness/validate');
const { classify } = require('../modules/harness/files');
const starters = require('../modules/harness/starters');

const codes = (problems) => problems.map((p) => p.code);
const errors = (problems) => problems.filter((p) => p.severity === 'error').map((p) => p.code);

test('JSON edits splice the text and leave the rest as written', () => {
  const tabs = '{\r\n\t"zeta": 1,\r\n\t"permissions": {\r\n\t\t"allow": ["Read"]\r\n\t},\r\n\t"unknown": {"deep": [1, 2]}\r\n}\r\n';
  let out = json.push(tabs, ['permissions', 'allow'], 'Grep');
  out = json.set(out, ['permissions', 'defaultMode'], 'plan');
  assert.strictEqual(out,
    '{\r\n\t"zeta": 1,\r\n\t"permissions": {\r\n\t\t"allow": ["Read", "Grep"],\r\n\t\t"defaultMode": "plan"\r\n\t},\r\n\t"unknown": {"deep": [1, 2]}\r\n}\r\n');
  assert.strictEqual(json.remove(json.remove(out, ['permissions', 'allow', 1]), ['permissions', 'defaultMode']), tabs);
  assert.strictEqual(json.set('{}', ['a', 'b'], [1]), '{\n  "a": {\n    "b": [\n      1\n    ]\n  }\n}');
  // What is written on one line stays on one line.
  assert.strictEqual(json.push('{ "a": { "b": [] }, "c": {} }', ['a', 'b'], 'x'), '{ "a": { "b": ["x"] }, "c": {} }');
  // A property written twice is removed twice, so the first does not come back.
  assert.deepStrictEqual(JSON.parse(json.remove('{"a":1,"b":2,"a":3}', ['a'])), { b: 2 });
  assert.strictEqual(json.get('{"a":{"b":[true,null,"x"]}}', ['a', 'b', 2]), 'x');
});

test('broken JSON is reported by place, without quoting it', () => {
  for (const [text, line] of [['{\n  "token": "hunter2",\n}', 3], ['{ // why\n}', 1], ['{"a": hunter2}', 1], ['{"a": "hunter2"} x', 1], ['', 1]]) {
    assert.throws(() => json.parse(text), (e) => e instanceof json.JsonError && e.line === line && e.column > 0 && !e.message.includes('hunter2'), text);
  }
});

test('frontmatter: the values Claude Code reads, and what it would choke on', () => {
  const text = ['---', 'name: reviewer', 'description: "Reviews: code"', 'tools: Read, Grep', 'disallowedTools:', '  - Write', "  - 'Edit'",
    'paths: ["src/**/*.ts", a]', 'hooks:', '  Stop:', '    - hooks:', '        - type: command', 'long: >-', '  one', '  two',
    'maxTurns: 4', 'background: true', '---', '# Body'].join('\n');
  const doc = frontmatter.parse(text);
  assert.deepStrictEqual(Object.assign({}, doc.fields), {
    name: 'reviewer', description: 'Reviews: code', tools: 'Read, Grep', disallowedTools: ['Write', 'Edit'],
    paths: ['src/**/*.ts', 'a'], long: 'one two', maxTurns: 4, background: true
  });
  assert.ok(doc.entries.some((e) => e.key === 'hooks')); // nested maps are kept, not interpreted
  assert.strictEqual(doc.body, '# Body');
  assert.deepStrictEqual(doc.problems, []);

  const bad = {
    '---\nname: a\n': 'frontmatter-unclosed', '\n---\nname: a\n---\n': 'frontmatter-not-first', '---\nfoo:bar\n---\n': 'yaml-line',
    '---\nd: [draft] x\n---\n': 'yaml-list', '---\na: "x\nb: 1\n---\n': 'yaml-quote', '---\na: 1\na: 2\n---\n': 'yaml-duplicate',
    '---\na: *x\n---\n': 'yaml-alias', '---\na: @x\n---\n': 'yaml-reserved', '---\na: Expert: x\n---\n': 'yaml-colon'
  };
  for (const [source, code] of Object.entries(bad)) assert.ok(codes(frontmatter.parse(source).problems).includes(code), source);
});

test('setting one frontmatter field leaves every other byte alone', () => {
  const text = '---\r\nname: a # keep\r\ndescription: |\r\n  old\r\n  text\r\ncolor: blue\r\n---\r\nBody\r\n';
  const out = frontmatter.setField(text, 'description', 'Use: when "asked"');
  assert.strictEqual(out, '---\r\nname: a # keep\r\ndescription: "Use: when \\"asked\\""\r\ncolor: blue\r\n---\r\nBody\r\n');
  assert.strictEqual(frontmatter.parse(out).fields.description, 'Use: when "asked"');
  assert.strictEqual(frontmatter.setField('Body\n', 'description', 'plain words'), '---\ndescription: plain words\n---\n\nBody\n');
});

test('secrets are replaced in text and put back exactly', () => {
  const token = `ghp_${'a1'.repeat(18)}`;
  const text = [`export GITHUB_TOKEN=${token}`, 'Send `Authorization: Bearer sk-proj-abcdefghijklmnop1234567890` with it.',
    'MAX_TOKENS=100000, API_KEY=your-api-key-here and token: ${TOKEN} stay.', 'db: postgres://app:s3cretpw@db/main'].join('\n');
  const { text: shown, vault, masked } = secrets.maskDocument(text, false);
  assert.strictEqual(masked, 3);
  for (const secret of [token, 'sk-proj-abc', 's3cretpw']) assert.ok(!shown.includes(secret), secret);
  for (const kept of ['MAX_TOKENS=100000', 'your-api-key-here', '${TOKEN}', 'Token', 'postgres://app:']) assert.ok(shown.toLowerCase().includes(kept.toLowerCase()), kept);
  assert.strictEqual(vault.restoreText(shown), text);
  assert.throws(() => vault.restoreText('__ghostdev_secret_000000000000__'), (e) => e.secret === true);
  // Text that merely looks like a placeholder is left as it is.
  const literal = 'see __ghostdev_secret_0123456789ab__';
  assert.strictEqual(secrets.maskDocument(literal, false).vault.restoreText(literal), literal);
});

test('a secret behind escaped quotes, over several lines or before a bracket is still hidden', () => {
  const token = 'abc123def456ghi';
  const text = JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: `curl --token "${token}" https://x` }] }] },
    permissions: { allow: [`Bash(FOO_TOKEN="${token}" x)`, `Bash(x --password ${token})`] },
    note: '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----'
  }, null, 2);
  const { text: shown, vault } = secrets.maskDocument(text, true);
  assert.ok(!shown.includes(token) && !shown.includes('MIIabc'), shown);
  assert.ok(/--password __ghostdev_secret_[0-9a-f]{12}__\)/.test(shown), 'the rule keeps its closing bracket');
  assert.strictEqual(vault.restoreText(shown), text);
  const env = `---\nmcpServers:\n  - db:\n      env:\n        DB_PASSWORD: ${token}\n        MAX_TOKENS: 200000\n---\n`;
  const block = secrets.maskDocument(env, false);
  assert.ok(!block.text.includes(token) && block.text.includes('MAX_TOKENS: 200000'), block.text);
  assert.strictEqual(block.vault.restoreText(block.text), env);
  const yaml = `---\ncommand: "curl --token \\"${token}\\""\n---\n`;
  const out = secrets.maskDocument(yaml, false);
  assert.ok(!out.text.includes(token));
  assert.strictEqual(out.vault.restoreText(out.text), yaml);
});

test('in settings and .mcp.json, values are masked by what they are', () => {
  const text = JSON.stringify({
    env: { API_TOKEN: 'abc', MAX_THINKING_TOKENS: '2000', EDITOR: 'vim' }, apiKeyHelper: '/bin/key.sh', otelHeadersHelper: 'x.sh',
    mcpServers: { a: { args: ['--token', 'plainvalue', '-v'], env: { DIR: '/srv/data', HOME: '${HOME}' }, headers: { 'X-K': 'v123', Authorization: 'Bearer ${T}' } } }
  }, null, 2);
  const { text: shown, vault } = secrets.maskDocument(text, true);
  const doc = JSON.parse(shown);
  const hidden = (v) => /^__ghostdev_secret_/.test(v);
  assert.ok(hidden(doc.env.API_TOKEN) && hidden(doc.mcpServers.a.args[1]) && hidden(doc.mcpServers.a.env.DIR) && hidden(doc.mcpServers.a.headers['X-K']));
  assert.deepStrictEqual([doc.env.MAX_THINKING_TOKENS, doc.env.EDITOR, doc.apiKeyHelper, doc.otelHeadersHelper], ['2000', 'vim', '/bin/key.sh', 'x.sh']);
  assert.deepStrictEqual([doc.mcpServers.a.env.HOME, doc.mcpServers.a.headers.Authorization, doc.mcpServers.a.args[2]], ['${HOME}', 'Bearer ${T}', '-v']);
  assert.strictEqual(vault.restoreText(shown), text);
  // A file that does not parse still has to be shown so it can be fixed.
  const broken = '{ "env": { "PASSWORD": "hunter22", "OTHER": "zzz" }, }';
  const out = secrets.maskDocument(broken, true);
  assert.ok(!out.text.includes('hunter22'));
  assert.strictEqual(out.vault.restoreText(out.text), broken);
  assert.deepStrictEqual(secrets.maskValue('Bearer ${API}'), { set: true, ref: 'API' });
  assert.deepStrictEqual(secrets.maskValue('literal'), { set: true });
});

test('only harness files can be named', () => {
  const kind = (path) => { const c = classify(path); return c && `${c.scope} ${c.kind}`; };
  const accepted = {
    'CLAUDE.md': 'project memory', 'CLAUDE.local.md': 'local memory', 'AGENTS.md': 'project memory', '.claude/CLAUDE.md': 'project memory',
    'apps/web/CLAUDE.md': 'project memory', '../CLAUDE.md': 'parent memory', '.claude/rules/api/db.md': 'project rule',
    '.claude/skills/a/SKILL.md': 'project skill', '.claude/skills/a/scripts/run.sh': 'project skill-file', '.claude/agents/x.md': 'project agent',
    '.claude/commands/git/pr.md': 'project command', '.claude/hooks/a.sh': 'project script', '.claude/settings.json': 'project settings',
    '.claude/settings.local.json': 'local settings', '.mcp.json': 'project mcp', 'apps/web/.claude/skills/b/SKILL.md': 'project skill',
    '~/.claude/CLAUDE.md': 'user memory', '~/.claude/settings.json': 'user settings', '~/.claude/skills/a/SKILL.md': 'user skill'
  };
  for (const [path, expected] of Object.entries(accepted)) assert.strictEqual(kind(path), expected, path);
  for (const path of ['README.md', '.env', '.claude', '.claude/x.md', '.claude/.env', '.claude/skills/a/.env', '.claude/skills/synced/b/SKILL.md',
    '.claude/rules/x.txt', '/etc/passwd', 'a/../CLAUDE.md', '../secret.md', '../.claude/settings.json', '.git/CLAUDE.md', 'node_modules/p/CLAUDE.md',
    'apps/.claude/settings.json', 'apps/.claude/agents/x.md', '.claude/worktrees/w/CLAUDE.md', '~/.claude.json', '~/.claude/.credentials.json',
    '~/.claude/settings.local.json', '~/.claude/projects/p/x.md', '~/.ssh/id_rsa', '', 'CLAUDE.md\0']) {
    assert.strictEqual(kind(path), null, JSON.stringify(path));
  }
});

test('skills, subagents and rules: what Claude Code would skip or ignore', () => {
  const skill = (front, name = 'a') => validate.check('skill', `---\n${front}\n---\nbody\n`, { name });
  assert.deepStrictEqual(skill('name: a\ndescription: d\nallowed-tools: Bash(git status *) Read'), []);
  assert.deepStrictEqual(codes(skill('allowed-tools: Bash\nbogus: 1\nuser-invocable: maybe', 'synced')),
    ['unknown-field', 'no-description', 'not-boolean', 'allows-all-shell', 'name-reserved']);
  assert.deepStrictEqual(codes(validate.check('agent', '---\nname: a\ndescription: d\nmodel: sonet\ncolor: teal\n---\nx')), ['model', 'value']);
  assert.deepStrictEqual(errors(validate.check('agent', '---\nname: a:b\n---\nx')), ['agent-name', 'agent-no-description']);
  assert.deepStrictEqual(codes(validate.check('agent', 'just notes')), ['agent-no-frontmatter']);
  assert.deepStrictEqual(codes(validate.check('rule', '---\npaths: "src/**/*.{ts,tsx}, photos [2024/**"\npriority: 1\n---\nx')), ['unknown-field', 'glob']);
  assert.deepStrictEqual(codes(validate.check('command', '---\nname: x\ndescription: d\n---\nx')), ['unknown-field']);
  assert.ok(codes(validate.check('memory', 'x\n'.repeat(30000))).includes('large'));
  assert.deepStrictEqual(validate.imports('See @README.md and @docs/x.md.\n`@no.md`\n```\n@no2.md\n```\n@user hi\n - @~/a.md'),
    ['README.md', 'docs/x.md', '~/a.md']);
});

test('settings, hooks and MCP servers', () => {
  const settings = (value, scope = 'project') => validate.check('settings', JSON.stringify(value), { scope });
  const allow = (rule) => codes(settings({ permissions: { allow: [rule] } }));
  assert.deepStrictEqual(allow('Bash'), ['allows-all-shell']);
  assert.deepStrictEqual(allow('Bash(*)'), ['allows-all-shell']);
  assert.deepStrictEqual(allow('Bash(git * main)'), ['wildcard-early']);
  assert.deepStrictEqual(allow('Bash(npm run * --silent)'), []);
  assert.deepStrictEqual(allow('Bash(git log *)'), []);
  assert.deepStrictEqual(allow('Edit'), ['allows-all-edits']);
  assert.deepStrictEqual(allow('mcp__*'), ['allow-ignored']);
  assert.deepStrictEqual(allow('mcp__github__get_*'), []);
  assert.deepStrictEqual(allow('Bash(ls) x'), ['rule-malformed']);
  const token = `ghp_${'a1'.repeat(18)}`;
  const reported = settings({ permissions: { allow: [`Bash(curl -H "Authorization: token ${token}" *)`, `Bash(git * ${token})`] } });
  assert.ok(!JSON.stringify(reported).includes(token), 'a rule in a warning carries no token');
  assert.deepStrictEqual(codes(settings({ permissions: { deny: ['Bash', 'mcp__*'] } })), []);
  assert.deepStrictEqual(codes(settings({ permissions: { defaultMode: 'auto' } })), ['mode-ignored']);
  assert.deepStrictEqual(codes(settings({ permissions: { defaultMode: 'auto' } }, 'user')), []);
  assert.deepStrictEqual(codes(settings({ env: { API_TOKEN: 'abc' } })), ['committed-secret']);
  assert.deepStrictEqual(codes(settings({ env: { API_TOKEN: 'abc' } }, 'local')), []);
  assert.deepStrictEqual(codes(settings({ hooks: {
    Nope: [], Stop: [{ matcher: 'x', hooks: [{ type: 'command' }] }], PreToolUse: [{ matcher: '(', hooks: [{ type: 'weird' }] }],
    SessionStart: [{ hooks: [{ type: 'command', command: 'x', if: 'Bash(ls)' }] }]
  } })), ['hook-event', 'matcher-ignored', 'hook-field', 'matcher-regex', 'hook-type', 'hook-if-never']);
  assert.strictEqual(validate.check('settings', '{\n  "a": 1,\n}')[0].line, 3);

  const mcp = validate.check('mcp', JSON.stringify({ mcpServers: {
    workspace: { command: 'x' }, 'a.b': { url: 'u' }, c: { type: 'http' }, d: { command: ' x', env: { TOKEN: 'zzz' } }, ok: { command: 'x', env: { TOKEN: '${TOKEN}' } }
  } }));
  // Names that every JavaScript object has are not transports.
  assert.deepStrictEqual(codes(validate.check('mcp', '{"mcpServers":{"a":{"type":"constructor","url":"u"}}}')), ['mcp-type']);
  assert.deepStrictEqual(mcp.map((p) => `${p.params.server}:${p.code}`),
    ['workspace:mcp-reserved', 'a.b:mcp-name', 'a.b:mcp-url-without-type', 'c:mcp-field', 'd:mcp-whitespace', 'd:committed-secret']);
});

test('every starter is valid as written', () => {
  for (const starter of starters.list()) {
    const text = starters.fill(starter.content, 'sample');
    assert.deepStrictEqual(validate.check(starter.kind, text, { name: 'sample' }), [], starter.id);
    assert.ok(!text.includes('{{'), starter.id);
  }
});

test('a user name in a header counts only when the request came through the trusted proxy', () => {
  const { createOrigin } = require('../modules/harness/origin');
  const seen = (list, socket, headers = {}) => createOrigin(list)({ socket: { remoteAddress: socket }, headers });
  const claim = { 'x-authentik-username': 'daniel' };
  const via = (chain) => Object.assign({ 'x-forwarded-for': chain }, claim);
  // Nothing configured, or a sender that is not listed: recorded as local, the claim ignored.
  assert.deepStrictEqual(seen(undefined, '127.0.0.1', claim), { user: null, address: '127.0.0.1', via: 'local' });
  assert.deepStrictEqual(seen('10.0.0.5', '127.0.0.1', via('10.0.0.5, 192.168.1.9')), { user: null, address: '192.168.1.9', via: 'local' });
  // Through the local nginx: what it appended is the proxy, what the proxy appended is the client.
  assert.deepStrictEqual(seen('10.0.0.5', '127.0.0.1', via('6.6.6.6, 192.168.1.9, 10.0.0.5')), { user: 'daniel', address: '192.168.1.9', via: 'proxy' });
  assert.deepStrictEqual(seen('10.0.0.0/24', '::1', via('192.168.1.9, ::ffff:10.0.0.7')), { user: 'daniel', address: '192.168.1.9', via: 'proxy' });
  // The proxy connecting by itself; X-Forwarded-For from elsewhere is not believed.
  assert.deepStrictEqual(seen('10.0.0.5, fd00::/8', 'fd00::1', via('192.168.1.9')), { user: 'daniel', address: '192.168.1.9', via: 'proxy' });
  assert.deepStrictEqual(seen('10.0.0.5', '192.168.1.9', via('10.0.0.5')), { user: null, address: '192.168.1.9', via: 'local' });
  assert.strictEqual(seen('127.0.0.1', '127.0.0.1', { 'x-forwarded-user': 'ana' }).user, 'ana');
  assert.strictEqual(seen('not an address, 10.0.0.5/99', '10.0.0.5', claim).via, 'local');
});
