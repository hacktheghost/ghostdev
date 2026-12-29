'use strict';
// The /harness routes over real project trees: inventory, edits that keep secrets and formatting,
// conflicts, confinement, the trash, and the user's own configuration.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness } = require('./helpers/server-harness');

const h = createHarness('gdhn-');
const SECRETS = ['local-secret-value-123', 'mcp-secret-value-456', 'mcpheader789xyz000', 'ghp_abcdefghij0123456789abcdefghij012345'];
let app, dir, project, outside;

const file = (...parts) => P.join(...parts);
const write = (path, content, mode) => {
  fs.mkdirSync(P.dirname(path), { recursive: true });
  fs.writeFileSync(path, content);
  if (mode) fs.chmodSync(path, mode);
};
const read = (path) => fs.readFileSync(path, 'utf8');
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const md = (front, body = 'Body.\n') => `---\n${front.join('\n')}\n---\n\n${body}`;

const inventory = async (server = app, id = project.id) => (await server.get(`/harness?project=${id}`));
const getFile = (path, server = app, id = project.id) => server.api('GET', `/harness/file?project=${id}&path=${encodeURIComponent(path)}`);
const save = (path, content, hash, extra) => app.post('/harness/file/save', Object.assign({ project: project.id, path, content, hash }, extra));
const patch = (path, ops, hash, extra) => app.post('/harness/settings/patch', Object.assign({ project: project.id, path, ops, hash }, extra));
const create = (kind, name, extra) => app.post('/harness/item/create', Object.assign({ project: project.id, kind, name }, extra));
const remove = (path, extra) => app.post('/harness/item/delete', Object.assign({ project: project.id, path }, extra));
const restore = (id, extra) => app.post('/harness/item/restore', Object.assign({ project: project.id, id }, extra));
const hashOf = async (path) => (await getFile(path)).json.hash;
const by = (list, key, value) => list.find((item) => item[key] === value);
const codes = (item) => item.problems.map((p) => p.code);
const noSecrets = (text) => { for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`); };

function tree(root) {
  write(file(root, 'CLAUDE.md'), '# Demo project\n\nSee @docs/guide.md and @docs/missing.md.\nToken: ghp_abcdefghij0123456789abcdefghij012345\n');
  write(file(root, 'docs/guide.md'), '# Guide\n');
  write(file(root, 'AGENTS.md'), '# For other agents\n');
  write(file(root, 'apps/web/CLAUDE.md'), '# Web app\n');
  write(file(root, '.claude/rules/api.md'), md(['paths:', '  - "src/api/**"'], '# API rules\n'));
  write(file(root, '.claude/skills/release/SKILL.md'), md(['name: release', 'description: Cut a release.'], '# Release\n'));
  write(file(root, '.claude/skills/release/scripts/tag.sh'), '#!/bin/sh\necho tag\n', 0o755);
  write(file(root, '.claude/skills/empty/notes.md'), 'no SKILL.md here\n');
  write(file(root, '.claude/agents/reviewer.md'), md(['name: reviewer', 'description: Reviews.', 'tools: Read, Grep', 'model: haiku']));
  write(file(root, '.claude/agents/broken.md'), md(['name: broken']));
  write(file(root, '.claude/commands/release.md'), 'Old release command.\n');
  write(file(root, '.claude/commands/git/pr.md'), md(['description: Open a PR', 'argument-hint: "[title]"'], 'Open a PR for $ARGUMENTS.\n'));
  write(file(root, '.claude/hooks/check.sh'), '#!/bin/sh\nexit 0\n', 0o755);
  write(file(root, '.claude/settings.json'), json({
    permissions: { allow: ['Read', 'Bash'], deny: ['Read(.env)'], defaultMode: 'acceptEdits' },
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/check.sh', timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command: '.claude/hooks/missing.sh' }] }]
    },
    custom: { keep: true }
  }));
  write(file(root, '.claude/settings.local.json'), json({ env: { API_TOKEN: SECRETS[0] }, permissions: { allow: ['Bash(npm test)'] } }));
  write(file(root, '.mcp.json'), json({
    mcpServers: {
      db: { command: 'npx', args: ['-y', 'pg'], env: { DB_PASSWORD: SECRETS[1], DB_HOST: '${DB_HOST}' } },
      web: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: `Bearer ${SECRETS[2]}` } }
    }
  }));
}

test.before(async () => {
  dir = h.repo('demo');
  tree(dir);
  write(file(h.root, 'CLAUDE.md'), '# Everything below this folder\n');
  outside = h.outside;
  app = await h.boot();
  project = (await app.post('/projects/add', { path: 'demo' })).json;
});
test.after(async () => {
  await app.close();
  await h.cleanup();
});

test('the inventory lists what Claude Code would load, and what is wrong with it', async () => {
  const response = await app.api('GET', `/harness?project=${project.id}`);
  assert.strictEqual(response.status, 200, response.text);
  noSecrets(response.text);
  const inv = response.json;
  assert.deepStrictEqual(inv.project, { id: project.id, name: project.name, path: dir });
  assert.deepStrictEqual(inv.user, { available: false, writable: false, reason: 'outside-files-root' });
  assert.strictEqual(inv.writable, true);

  const memory = Object.fromEntries(inv.memory.map((m) => [m.path, m]));
  assert.deepStrictEqual(Object.keys(memory).sort(), ['../CLAUDE.md', 'AGENTS.md', 'CLAUDE.md', 'apps/web/CLAUDE.md']);
  assert.deepStrictEqual([memory['CLAUDE.md'].load, memory['apps/web/CLAUDE.md'].load, memory['AGENTS.md'].load], ['launch', 'on-demand', 'ignored']);
  assert.deepStrictEqual([memory['../CLAUDE.md'].scope, memory['../CLAUDE.md'].writable], ['parent', false]);
  assert.strictEqual(memory['CLAUDE.md'].title, 'Demo project');
  assert.deepStrictEqual(codes(memory['CLAUDE.md']), ['import-missing']);
  assert.deepStrictEqual(codes(memory['AGENTS.md']), ['agents-md-ignored']);

  assert.deepStrictEqual(inv.rules.map((r) => [r.path, r.load, r.paths]), [['.claude/rules/api.md', 'paths', ['src/api/**']]]);

  const release = by(inv.skills, 'name', 'release');
  assert.deepStrictEqual([release.valid, release.description, release.files],
    [true, 'Cut a release.', ['.claude/skills/release/scripts/tag.sh']]);
  const empty = by(inv.skills, 'name', 'empty');
  assert.deepStrictEqual([empty.exists, empty.valid, codes(empty)], [false, false, ['no-skill-file']]);

  const reviewer = by(inv.agents, 'name', 'reviewer');
  assert.deepStrictEqual([reviewer.valid, reviewer.model, reviewer.tools], [true, 'haiku', ['Read', 'Grep']]);
  assert.strictEqual(by(inv.agents, 'name', 'broken').valid, false);

  assert.strictEqual(by(inv.commands, 'command', 'release').shadowedBy, 'skill');
  assert.strictEqual(by(inv.commands, 'command', 'git:pr').argumentHint, '[title]');

  assert.deepStrictEqual(inv.hooks.map((hook) => [hook.event, hook.matcher, hook.type, hook.source, hook.script]), [
    ['PreToolUse', 'Bash', 'command', '.claude/settings.json', { path: '.claude/hooks/check.sh', exists: true }],
    ['Stop', null, 'command', '.claude/settings.json', { path: '.claude/hooks/missing.sh', exists: false }]
  ]);

  const db = by(inv.mcp, 'name', 'db');
  assert.deepStrictEqual([db.scope, db.transport, db.command, db.args, db.approval, db.editable, db.effective],
    ['project', 'stdio', 'npx', ['-y', 'pg'], 'pending', true, true]);
  assert.deepStrictEqual(db.env, { DB_PASSWORD: { set: true }, DB_HOST: { set: true, ref: 'DB_HOST' } });
  assert.deepStrictEqual(by(inv.mcp, 'name', 'web').headers, { Authorization: { set: true } });

  const { effective } = inv.permissions;
  assert.deepStrictEqual(effective.allow.map((r) => r.rule), ['Read', 'Bash', 'Bash(npm test)']);
  assert.deepStrictEqual(effective.allow[2].sources, ['.claude/settings.local.json']);
  assert.deepStrictEqual(effective.defaultMode, { value: 'acceptEdits', source: '.claude/settings.json' });

  assert.deepStrictEqual(inv.settings.map((s) => [s.path, s.exists]),
    [['.claude/settings.json', true], ['.claude/settings.local.json', true], ['.mcp.json', true]]);

  const found = inv.warnings.map((w) => w.code);
  for (const code of ['import-missing', 'agents-md-ignored', 'allows-all-shell', 'hook-script-missing', 'no-skill-file', 'agent-no-description']) {
    assert.ok(found.includes(code), code);
  }
  assert.strictEqual(inv.truncated, false);
});

test('a file is shown with its secrets hidden, and saving puts them back', async () => {
  const shown = await getFile('.claude/settings.local.json');
  assert.strictEqual(shown.status, 200);
  noSecrets(shown.text);
  assert.strictEqual(shown.json.masked, 1);

  const doc = JSON.parse(shown.json.content);
  doc.env.EDITOR = 'vim';
  const saved = await save('.claude/settings.local.json', json(doc), shown.json.hash);
  assert.strictEqual(saved.status, 200, saved.text);
  assert.strictEqual(saved.json.changed, true);
  noSecrets(saved.text);
  assert.strictEqual(JSON.parse(read(file(dir, '.claude/settings.local.json'))).env.API_TOKEN, SECRETS[0]);

  const memory = await getFile('CLAUDE.md');
  noSecrets(memory.text);
  const edited = await save('CLAUDE.md', `${memory.json.content}\nMore.\n`, memory.json.hash);
  assert.strictEqual(edited.status, 200, edited.text);
  assert.ok(read(file(dir, 'CLAUDE.md')).includes(SECRETS[3]) && read(file(dir, 'CLAUDE.md')).endsWith('More.\n'));

  const unknown = await save('CLAUDE.md', 'x __ghostdev_secret_0123456789ab__', edited.json.hash);
  assert.deepStrictEqual([unknown.status, unknown.json.code], [400, 'harness.secret']);
});

test('saving: conflicts, broken JSON, new files and line endings', async () => {
  const before = await getFile('.claude/settings.local.json');
  const stale = await save('.claude/settings.local.json', '{}\n', 'f'.repeat(32));
  assert.deepStrictEqual([stale.status, stale.json.code, stale.json.current.hash], [409, 'harness.changed', before.json.hash]);
  assert.strictEqual(stale.json.current.content, before.json.content);
  noSecrets(stale.text);
  assert.strictEqual((await save('.claude/settings.local.json', '{}\n', null)).status, 409);
  assert.strictEqual((await save('CLAUDE.md', 'x', undefined)).status, 400);

  const broken = await save('.claude/settings.local.json', '{\n  "a": 1,\n}', before.json.hash);
  assert.deepStrictEqual([broken.status, broken.json.code, broken.json.line], [400, 'harness.json', 3]);
  assert.strictEqual((await save('.mcp.json', '[]', await hashOf('.mcp.json'))).status, 400);

  const missing = await getFile('CLAUDE.local.md');
  assert.deepStrictEqual([missing.json.exists, missing.json.hash, missing.json.content], [false, null, '']);
  const created = await save('CLAUDE.local.md', '# Mine\n', null);
  assert.strictEqual(created.status, 200);
  assert.strictEqual(read(file(dir, 'CLAUDE.local.md')), '# Mine\n');

  write(file(dir, '.claude/rules/crlf.md'), 'one\r\ntwo\r\n');
  await save('.claude/rules/crlf.md', 'one\ntwo\nthree\n', await hashOf('.claude/rules/crlf.md'));
  assert.strictEqual(read(file(dir, '.claude/rules/crlf.md')), 'one\r\ntwo\r\nthree\r\n');
  const same = await save('.claude/rules/crlf.md', 'one\ntwo\nthree\n', await hashOf('.claude/rules/crlf.md'));
  assert.strictEqual(same.json.changed, false);

  // A script keeps its mode through a save.
  const script = '.claude/hooks/check.sh';
  await save(script, '#!/bin/sh\nexit 1\n', await hashOf(script));
  assert.strictEqual(fs.statSync(file(dir, script)).mode & 0o777, 0o755);
  assert.deepStrictEqual(fs.readdirSync(file(dir, '.claude/hooks')), ['check.sh']); // no temporary files left
});

test('typed edits keep unknown keys, order and formatting', async () => {
  const path = file(dir, '.claude/settings.json');
  const original = [
    '{', '    "custom": { "keep": true },', '    "permissions": { "allow": ["Read", "Bash"], "deny": [] },', '    "hooks": {',
    '        "PreToolUse": [',
    '            { "matcher": "Bash", "hooks": [{ "type": "command", "command": "a.sh", "extra": 1 }] }',
    '        ]', '    }', '}', ''
  ].join('\r\n');
  fs.writeFileSync(path, original);
  const done = await patch('.claude/settings.json', [
    { op: 'permission.remove', list: 'allow', rule: 'Bash' },
    { op: 'permission.add', list: 'deny', rule: 'Bash(git push *)' },
    { op: 'permission.add', list: 'ask', rule: 'WebFetch' },
    { op: 'hook.replace', event: 'PreToolUse', group: 0, index: 0, hook: { command: 'b.sh', timeout: 5 } },
    { op: 'hook.add', event: 'Stop', hook: { type: 'command', command: 'c.sh' } }
  ], await hashOf('.claude/settings.json'));
  assert.strictEqual(done.status, 200, done.text);
  const text = read(path);
  assert.ok(!/[^\r]\n/.test(text), 'line endings changed');
  assert.deepStrictEqual(text.split('\r\n').slice(0, 3),
    ['{', '    "custom": { "keep": true },', '    "permissions": { "allow": ["Read"], "deny": ["Bash(git push *)"], "ask": ["WebFetch"] },']);
  assert.ok(text.includes('{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "b.sh", "extra": 1, "timeout": 5 }] }'), text);
  assert.deepStrictEqual(JSON.parse(text).hooks.Stop, [{ hooks: [{ type: 'command', command: 'c.sh' }] }]);
  assert.deepStrictEqual(done.json.problems, []);

  const undone = await patch('.claude/settings.json', [
    { op: 'hook.remove', event: 'Stop', group: 0, index: 0 },
    { op: 'hooks.disableAll', value: true },
    { op: 'permission.defaultMode', mode: 'plan' }
  ], done.json.hash);
  assert.strictEqual(undone.status, 200, undone.text);
  const now = JSON.parse(read(path));
  assert.deepStrictEqual([now.disableAllHooks, now.permissions.defaultMode, Object.keys(now.hooks)], [true, 'plan', ['PreToolUse']]);
  assert.ok((await inventory()).hooks.every((hook) => hook.disabled));

  // Refusals leave the file alone.
  const hash = undone.json.hash;
  const refused = [
    [{ op: 'permission.add', list: 'allow', rule: 'Bash(' }, 'harness.rule-malformed'],
    [{ op: 'permission.remove', list: 'allow', rule: 'Nope' }, 'harness.rule-missing'],
    [{ op: 'hook.add', event: 'Nope', hook: { type: 'command', command: 'x' } }, 'harness.hook-event'],
    [{ op: 'hook.add', event: 'Stop', hook: { type: 'command' } }, 'harness.hook-field'],
    [{ op: 'hook.add', event: 'Stop', hook: { type: 'command', command: 'x', surprise: 1 } }, 'harness.op'],
    [{ op: 'hook.remove', event: 'PreToolUse', group: 3, index: 0 }, 'harness.hook-missing'],
    [{ op: 'mcp.remove', name: 'db' }, 'harness.op']
  ];
  for (const [op, code] of refused) {
    const response = await patch('.claude/settings.json', [op], hash);
    assert.deepStrictEqual([response.status, response.json.code], [400, code], `${op.op}: ${response.text}`);
  }
  assert.strictEqual(await hashOf('.claude/settings.json'), hash);
  assert.strictEqual((await patch('.claude/settings.json', [{ op: 'permission.add', list: 'allow', rule: 'Read' }], 'f'.repeat(32))).status, 409);
  assert.strictEqual((await patch('CLAUDE.md', [{ op: 'permission.add', list: 'allow', rule: 'Read' }], null)).status, 400);
});

test('MCP servers are edited without ever seeing their secrets', async () => {
  const inv = await inventory();
  const set = await patch('.mcp.json', [
    { op: 'mcp.set', name: 'db', server: { args: ['-y', 'pg@2'], env: { DB_PASSWORD: { set: true }, MODE: 'ro' } } },
    { op: 'mcp.set', name: 'files', server: { command: 'npx', args: ['-y', 'fs'] } }
  ], by(inv.settings, 'path', '.mcp.json').hash);
  assert.strictEqual(set.status, 200, set.text);
  noSecrets(set.text);
  let now = JSON.parse(read(file(dir, '.mcp.json')));
  assert.deepStrictEqual(now.mcpServers.db, { command: 'npx', args: ['-y', 'pg@2'], env: { DB_PASSWORD: SECRETS[1], MODE: 'ro' } });
  assert.deepStrictEqual(now.mcpServers.web.headers, { Authorization: `Bearer ${SECRETS[2]}` });
  assert.deepStrictEqual(Object.keys(now.mcpServers), ['db', 'web', 'files']);

  // The masked text of a value can be sent back and means the value.
  const shown = JSON.parse((await getFile('.mcp.json')).json.content);
  const again = await patch('.mcp.json', [
    { op: 'mcp.set', name: 'web', server: { headers: shown.mcpServers.web.headers } },
    { op: 'mcp.remove', name: 'files' }
  ], set.json.hash);
  assert.strictEqual(again.status, 200, again.text);
  now = JSON.parse(read(file(dir, '.mcp.json')));
  assert.deepStrictEqual([Object.keys(now.mcpServers), now.mcpServers.web.headers.Authorization], [['db', 'web'], `Bearer ${SECRETS[2]}`]);

  const invented = await patch('.mcp.json', [{ op: 'mcp.set', name: 'db', server: { env: { NEW: { set: true } } } }], again.json.hash);
  assert.deepStrictEqual([invented.status, invented.json.code], [400, 'harness.secret']);
  const reserved = await patch('.mcp.json', [{ op: 'mcp.set', name: 'workspace', server: { command: 'x' } }], again.json.hash);
  assert.strictEqual(reserved.json.code, 'harness.mcp-name');

  const approve = await patch('.claude/settings.local.json', [{ op: 'mcp.approval', name: 'db', value: 'approved' }, { op: 'mcp.approval', name: 'web', value: 'rejected' }],
    await hashOf('.claude/settings.local.json'));
  assert.strictEqual(approve.status, 200, approve.text);
  const after = await inventory();
  assert.deepStrictEqual(after.mcp.map((s) => [s.name, s.approval, s.effective]), [['db', 'approved', true], ['web', 'rejected', false]]);
  assert.strictEqual(JSON.parse(read(file(dir, '.claude/settings.local.json'))).env.API_TOKEN, SECRETS[0]);
});

test('new items start from a starter and are valid', async () => {
  const skill = await create('skill', 'triage', { starter: 'skill-verify', description: 'Triage: the "inbox"' });
  assert.strictEqual(skill.status, 200, skill.text);
  assert.deepStrictEqual([skill.json.path, skill.json.problems], ['.claude/skills/triage/SKILL.md', []]);
  assert.ok(read(file(dir, skill.json.path)).includes('name: triage\ndescription: "Triage: the \\"inbox\\""\n'));
  const agent = await create('agent', 'tester', { starter: 'agent-tests' });
  assert.deepStrictEqual([agent.status, agent.json.path, agent.json.problems], [200, '.claude/agents/tester.md', []]);
  const command = await create('command', 'git:commit');
  assert.deepStrictEqual([command.status, command.json.path], [200, '.claude/commands/git/commit.md']);
  assert.strictEqual((await create('rule', 'style')).json.path, '.claude/rules/style.md');

  const inv = await inventory();
  assert.strictEqual(by(inv.skills, 'name', 'triage').description, 'Triage: the "inbox"');
  assert.strictEqual(by(inv.agents, 'name', 'tester').valid, true);
  assert.ok(by(inv.commands, 'command', 'git:commit'));

  assert.deepStrictEqual([(await create('skill', 'triage')).status, (await create('agent', 'tester')).json.code], [409, 'harness.exists']);
  for (const [kind, name] of [['skill', '../x'], ['skill', 'A'], ['agent', 'a:b'], ['skill', 'synced'], ['command', 'a::b'], ['hook', 'x'], ['skill', '']]) {
    assert.strictEqual((await create(kind, name)).status, 400, `${kind} ${name}`);
  }
  assert.strictEqual((await create('skill', 'x', { starter: 'agent-tests' })).status, 400);
  const starters = (await app.get('/harness/starters')).starters;
  assert.deepStrictEqual([...new Set(starters.map((s) => s.kind))].sort(), ['agent', 'command', 'rule', 'skill']);
});

test('deleted items go to the trash and come back', async () => {
  const gone = await remove('.claude/skills/release/SKILL.md');
  assert.strictEqual(gone.status, 200, gone.text);
  assert.deepStrictEqual([gone.json.trashed.kind, gone.json.trashed.directory], ['skill', true]);
  assert.ok(!fs.existsSync(file(dir, '.claude/skills/release')));
  assert.ok(!by((await inventory()).skills, 'name', 'release'));
  const items = (await app.get(`/harness/trash?project=${project.id}`)).items;
  assert.deepStrictEqual(items.map((i) => i.path), ['.claude/skills/release/SKILL.md']);

  const back = await restore(gone.json.trashed.id);
  assert.strictEqual(back.status, 200, back.text);
  assert.strictEqual(fs.statSync(file(dir, '.claude/skills/release/scripts/tag.sh')).mode & 0o777, 0o755);
  assert.strictEqual((await restore(gone.json.trashed.id)).status, 404);
  assert.strictEqual((await restore('../../etc')).status, 404);

  const agent = await remove('.claude/agents/tester.md', { hash: await hashOf('.claude/agents/tester.md') });
  assert.strictEqual(agent.status, 200);
  await create('agent', 'tester');
  const occupied = await restore(agent.json.trashed.id);
  assert.deepStrictEqual([occupied.status, occupied.json.code], [409, 'harness.exists']);

  assert.strictEqual((await remove('.claude/agents/reviewer.md', { hash: 'f'.repeat(32) })).status, 409);
  assert.strictEqual((await remove('.claude/settings.json')).json.code, 'harness.not-deletable');
  assert.strictEqual((await remove('.claude/agents/nope.md')).status, 404);
});

test('nothing outside the project can be read or written through it', async () => {
  for (const path of ['../../etc/passwd', '.claude/../../x', 'README.md', '.git/config', '/etc/passwd', '~/.claude.json', '.claude/skills/x/.env']) {
    assert.strictEqual((await getFile(path)).status, 400, path);
    assert.strictEqual((await save(path, 'x', null)).status, 400, path);
  }
  assert.strictEqual((await getFile('~/.claude/CLAUDE.md')).json.code, 'harness.user-unavailable');
  assert.strictEqual((await save('~/.claude/CLAUDE.md', 'x', null, { scope: 'user' })).json.code, 'harness.user-unavailable');
  assert.strictEqual((await save('../CLAUDE.md', 'x', await hashOf('../CLAUDE.md'))).status, 403);
  assert.strictEqual((await remove('../CLAUDE.md')).status, 403);

  // Links that leave the project.
  const trap = P.join(outside, 'trap.json');
  fs.writeFileSync(trap, json({ env: { PASSWORD: SECRETS[0] } }));
  fs.mkdirSync(P.join(outside, 'agents'));
  fs.writeFileSync(P.join(outside, 'agents/evil.md'), md(['name: evil', 'description: outside']));
  const linked = h.repo('linked');
  fs.mkdirSync(file(linked, '.claude'));
  fs.symlinkSync(trap, file(linked, '.claude/settings.json'));
  fs.symlinkSync(P.join(outside, 'agents'), file(linked, '.claude/agents'));
  fs.symlinkSync(trap, file(linked, 'CLAUDE.md'));
  fs.symlinkSync(P.join(outside, 'not-there.md'), file(linked, 'CLAUDE.local.md'));
  const other = (await app.post('/projects/add', { path: 'linked' })).json;

  const response = await app.api('GET', `/harness?project=${other.id}`);
  assert.strictEqual(response.status, 200, response.text);
  noSecrets(response.text);
  assert.ok(!response.text.includes('evil'));
  const inv = response.json;
  assert.strictEqual(by(inv.settings, 'path', '.claude/settings.json').external, true);
  assert.deepStrictEqual([by(inv.memory, 'path', 'CLAUDE.md').external, by(inv.memory, 'path', 'CLAUDE.local.md').external], [true, true]);
  assert.ok(inv.warnings.some((w) => w.code === 'link-outside' && w.path === '.claude/agents/'));

  const id = { project: other.id };
  for (const path of ['.claude/settings.json', 'CLAUDE.md', 'CLAUDE.local.md', '.claude/agents/evil.md']) {
    assert.strictEqual((await getFile(path, app, other.id)).status, 403, path);
    assert.strictEqual((await save(path, '{}', null, id)).status, 403, path);
  }
  assert.strictEqual((await patch('.claude/settings.json', [{ op: 'hooks.disableAll', value: true }], null, id)).status, 403);
  assert.strictEqual((await create('agent', 'planted', id)).status, 403);
  assert.strictEqual((await remove('.claude/agents/evil.md', id)).status, 403);
  assert.deepStrictEqual(fs.readdirSync(P.join(outside, 'agents')), ['evil.md']);
  assert.ok(!fs.existsSync(P.join(outside, 'not-there.md')));
  // Deleting a link moves the link, not what it points to.
  assert.strictEqual((await remove('CLAUDE.md', id)).status, 200);
  assert.ok(fs.existsSync(trap));
  assert.strictEqual(read(trap), json({ env: { PASSWORD: SECRETS[0] } }));
});

test('only a person changes the harness, and every change is logged and announced', async () => {
  const body = { project: project.id, path: 'CLAUDE.md', content: 'x', hash: null };
  const agent = await app.api('POST', '/harness/file/save', { body, headers: { 'X-Ghostdev-Agent': 'token' } });
  assert.deepStrictEqual([agent.status, agent.json.code], [403, 'harness.agent']);
  const bare = await app.api('POST', '/harness/file/save', { body, headers: { 'X-Ghostdev': '' } });
  assert.strictEqual(bare.status, 403);
  assert.strictEqual((await app.api('GET', '/harness?project=nope')).status, 404);
  assert.strictEqual((await app.api('GET', '/harness')).status, 400);

  const stream = app.subscribe('/events');
  try {
    await new Promise((r) => setTimeout(r, 100));
    await app.api('POST', '/harness/settings/patch', {
      body: { project: project.id, path: '.claude/settings.local.json', hash: await hashOf('.claude/settings.local.json'), ops: [{ op: 'permission.add', list: 'allow', rule: 'Bash(make test)' }] },
      headers: { 'X-Forwarded-User': 'daniel' }
    });
    await stream.wait('harness', (data) => data.project === project.id);
  } finally { stream.close(); }

  const { entries } = await app.get(`/harness/audit?project=${project.id}`);
  // No trusted proxy is configured: what a header claims about the user is not recorded.
  assert.deepStrictEqual([entries[0].action, entries[0].path, entries[0].user, entries[0].via, entries[0].ops],
    ['patch', '.claude/settings.local.json', null, 'local', ['permission.add']]);
  assert.ok(entries.some((e) => e.action === 'delete') && entries.some((e) => e.action === 'restore') && entries.some((e) => e.action === 'create'));
  noSecrets(JSON.stringify(entries));
  assert.ok(!JSON.stringify(entries).includes('make test'), 'contents are not logged');
});

test('read-only and disabled file access are honoured', async () => {
  const readOnly = await h.boot({ GHOSTDEV_FILES_READONLY: 'true', GHOSTDEV_STATE_DIR: P.join(h.tmp, 'state-ro') });
  const added = (await readOnly.post('/projects/add', { path: 'demo' })).json;
  const inv = await inventory(readOnly, added.id);
  assert.strictEqual(inv.writable, false);
  assert.ok(inv.settings.every((s) => !s.writable));
  const refused = await readOnly.post('/harness/file/save', { project: added.id, path: 'CLAUDE.md', content: 'x', hash: null });
  assert.deepStrictEqual([refused.status, refused.json.code], [403, 'harness.read-only']);
  await readOnly.close();

  const off = await h.boot({ GHOSTDEV_FILES_ENABLED: 'false', GHOSTDEV_STATE_DIR: P.join(h.tmp, 'state-off') });
  const id = (await off.post('/projects/add', { path: 'demo' })).json.id;
  assert.strictEqual((await off.api('GET', `/harness?project=${id}`)).json.code, 'harness.disabled');
  await off.close();
});

test('the user level: listed when inside the files root, read-only unless allowed', async () => {
  const home = P.join(h.root, 'userhome');
  write(file(home, '.claude/CLAUDE.md'), '# Mine\n');
  write(file(home, '.claude/settings.json'), json({ env: { API_TOKEN: SECRETS[0] }, permissions: { allow: ['Read'] } }));
  write(file(home, '.claude/skills/release/SKILL.md'), md(['description: My own release.']));
  write(file(home, '.claude/agents/reviewer.md'), md(['name: reviewer', 'description: Mine.']));
  write(file(home, '.claude.json'), json({
    oauthAccount: { emailAddress: 'someone@example.com' },
    mcpServers: { db: { command: 'mine', env: { KEY: SECRETS[1] } } },
    projects: { [dir]: { mcpServers: { db: { command: 'local-db' } }, hasTrustDialogAccepted: true } }
  }));

  const env = { HOME: home, GHOSTDEV_STATE_DIR: P.join(h.tmp, 'state-user') };
  let server = await h.boot(env);
  let id = (await server.post('/projects/add', { path: 'demo' })).json.id;
  const response = await server.api('GET', `/harness?project=${id}`);
  noSecrets(response.text);
  assert.ok(!response.text.includes('someone@example.com'));
  const inv = response.json;
  assert.deepStrictEqual(inv.user, { available: true, writable: false, reason: 'not-enabled' });
  assert.strictEqual(by(inv.memory, 'path', '~/.claude/CLAUDE.md').scope, 'user');
  assert.ok(!by(inv.memory, 'path', '../../.claude/CLAUDE.md'), 'listed twice');
  assert.deepStrictEqual(inv.skills.filter((s) => s.command === 'release').map((s) => [s.scope, s.shadowedBy]),
    [['project', 'user'], ['user', undefined]]);
  assert.deepStrictEqual(inv.agents.filter((a) => a.name === 'reviewer').map((a) => [a.scope, a.shadowedBy]),
    [['project', undefined], ['user', 'project']]);
  assert.deepStrictEqual(inv.mcp.filter((s) => s.name === 'db').map((s) => [s.scope, s.command, s.effective, s.editable]),
    [['local', 'local-db', true, false], ['project', 'npx', false, true], ['user', 'mine', false, false]]);
  assert.ok(inv.warnings.some((w) => w.code === 'mcp-conflict'));

  const shown = await getFile('~/.claude/settings.json', server, id);
  assert.strictEqual(shown.status, 200);
  noSecrets(shown.text);
  assert.strictEqual(shown.json.writable, false);
  const body = { project: id, path: '~/.claude/CLAUDE.md', content: '# Changed\n', hash: shown.json.hash };
  assert.strictEqual((await server.post('/harness/file/save', body)).json.code, 'harness.user-scope');
  assert.strictEqual((await server.post('/harness/file/save', Object.assign({ scope: 'user' }, body))).json.code, 'harness.user-read-only');
  await server.close();

  server = await h.boot(Object.assign({}, env, { GHOSTDEV_HARNESS_USER_WRITE: 'true', GHOSTDEV_STATE_DIR: P.join(h.tmp, 'state-user-rw') }));
  id = (await server.post('/projects/add', { path: 'demo' })).json.id;
  const hash = (await getFile('~/.claude/CLAUDE.md', server, id)).json.hash;
  const unscoped = await server.post('/harness/file/save', { project: id, path: '~/.claude/CLAUDE.md', content: '# Changed\n', hash });
  assert.strictEqual(unscoped.json.code, 'harness.user-scope');
  const saved = await server.post('/harness/file/save', { project: id, path: '~/.claude/CLAUDE.md', content: '# Changed\n', hash, scope: 'user' });
  assert.strictEqual(saved.status, 200, saved.text);
  assert.strictEqual(read(file(home, '.claude/CLAUDE.md')), '# Changed\n');
  const made = await server.post('/harness/item/create', { project: id, kind: 'skill', name: 'mine', scope: 'user' });
  assert.strictEqual(made.json.path, '~/.claude/skills/mine/SKILL.md');
  const gone = await server.post('/harness/item/delete', { project: id, path: made.json.path, scope: 'user' });
  assert.strictEqual(gone.status, 200, gone.text);
  const unallowed = await server.post('/harness/item/restore', { project: id, id: gone.json.trashed.id });
  assert.strictEqual(unallowed.json.code, 'harness.user-scope');
  assert.strictEqual((await server.post('/harness/item/restore', { project: id, id: gone.json.trashed.id, scope: 'user' })).status, 200);
  await server.close();
});

test('a project that is the home folder cannot reach the user configuration as its own', async () => {
  const home = P.join(h.root, 'homerepo');
  h.repo('homerepo', { 'README.md': 'dotfiles\n' });
  write(file(home, '.claude/settings.json'), json({ permissions: { allow: ['Read'] } }));
  write(file(home, '.claude/skills/own/SKILL.md'), md(['description: Own.']));
  const server = await h.boot({ HOME: home, GHOSTDEV_STATE_DIR: P.join(h.tmp, 'state-home') });
  const id = (await server.post('/projects/add', { path: 'homerepo' })).json.id;
  const inv = await inventory(server, id);
  assert.strictEqual(by(inv.settings, 'path', '.claude/settings.json').external, true);
  assert.strictEqual(by(inv.settings, 'path', '~/.claude/settings.json').exists, true);
  const patched = await server.post('/harness/settings/patch',
    { project: id, path: '.claude/settings.json', hash: null, ops: [{ op: 'hooks.disableAll', value: true }] });
  assert.strictEqual(patched.status, 403);
  for (const path of ['.claude/skills/own/SKILL.md', '.claude/settings.json']) {
    assert.strictEqual((await server.post('/harness/file/save', { project: id, path, content: '{}', hash: null })).status, 403, path);
  }
  assert.strictEqual((await server.post('/harness/item/delete', { project: id, path: '.claude/skills/own/SKILL.md' })).status, 403);
  assert.strictEqual((await server.post('/harness/item/create', { project: id, kind: 'agent', name: 'x' })).status, 403);
  await server.close();
});

test('a placeholder moved to where its value would show is refused (SEC-06)', async () => {
  const path = '.claude/settings.local.json';
  const before = read(file(dir, path));
  const shown = await getFile(path);
  const doc = JSON.parse(shown.json.content);
  const placeholder = doc.env.API_TOKEN;
  assert.match(placeholder, /^__ghostdev_secret_/);

  // Saved as text: under a name that is not secret, or inside a permission rule.
  for (const moved of [{ ...doc, note: placeholder }, { ...doc, permissions: { allow: [`Read(${placeholder})`] } }]) {
    const reply = await save(path, json(moved), shown.json.hash);
    assert.deepStrictEqual([reply.status, reply.json.code], [400, 'harness.secret'], reply.text);
    noSecrets(reply.text);
  }
  // Patched: the same rule as an operation.
  for (const list of ['allow', 'deny']) {
    const reply = await patch(path, [{ op: 'permission.add', list, rule: `Read(${placeholder})` }], shown.json.hash);
    assert.deepStrictEqual([reply.status, reply.json.code], [400, 'harness.secret'], reply.text);
  }
  assert.strictEqual(read(file(dir, path)), before, 'nothing was written');
  noSecrets((await getFile(path)).text);

  // Left where it is, or moved to another place that is hidden, it still means the value.
  const kept = await save(path, json({ ...doc, env: { ...doc.env, OTHER_TOKEN: placeholder, EDITOR: 'nano' } }), shown.json.hash);
  assert.strictEqual(kept.status, 200, kept.text);
  const now = JSON.parse(read(file(dir, path)));
  assert.deepStrictEqual([now.env.API_TOKEN, now.env.OTHER_TOKEN, now.env.EDITOR], [SECRETS[0], SECRETS[0], 'nano']);
  noSecrets((await getFile(path)).text);
});

test('the tool lists of a subagent are shown with their secrets hidden (SEC-07)', async () => {
  const path = '.claude/agents/caller.md';
  write(file(dir, path), md(['name: caller', 'description: Calls.',
    `tools: Read, Bash(curl -H "Authorization: Bearer ${SECRETS[3]}" *)`, `disallowedTools: Bash(deploy --token ${SECRETS[2]} *)`]));
  const reply = await app.api('GET', `/harness?project=${project.id}`);
  const agent = by(reply.json.agents, 'path', path);
  assert.deepStrictEqual([agent.tools.length, agent.tools[0], agent.disallowedTools.length], [2, 'Read', 1]);
  assert.match(agent.tools[1], /^Bash\(curl -H "Authorization: Bearer __ghostdev_secret_[0-9a-f]{12}__" \*\)$/);
  noSecrets(reply.text);
  fs.rmSync(file(dir, path));
});

test('deleting through a linked folder does not reach another folder (SEC-08)', async () => {
  write(file(dir, 'src/app.js'), 'code\n');
  write(file(dir, '.claude/skills/linked/SKILL.md'), md(['name: linked', 'description: Has a link.']));
  fs.symlinkSync('../../src', file(dir, '.claude/hooks/l'));
  fs.symlinkSync('../../../src', file(dir, '.claude/skills/linked/docs'));
  for (const path of ['.claude/hooks/l/app.js', '.claude/skills/linked/docs/app.js']) {
    const reply = await remove(path);
    assert.deepStrictEqual([reply.status, reply.json.code], [403, 'harness.outside'], `${path}: ${reply.text}`);
  }
  assert.strictEqual(read(file(dir, 'src/app.js')), 'code\n');
  // A file that is in the folder is still deleted, and comes back.
  write(file(dir, '.claude/hooks/old.sh'), '#!/bin/sh\n');
  const gone = await remove('.claude/hooks/old.sh');
  assert.strictEqual(gone.status, 200, gone.text);
  assert.ok(!fs.existsSync(file(dir, '.claude/hooks/old.sh')));
  assert.strictEqual((await restore(gone.json.trashed.id)).status, 200);
  assert.ok(fs.existsSync(file(dir, '.claude/hooks/old.sh')));
  for (const path of ['.claude/hooks/l', '.claude/skills/linked', '.claude/hooks/old.sh', 'src']) fs.rmSync(file(dir, path), { recursive: true });
});
