'use strict';
// Agent files of other tools read as members of a crew, YAML and TOML included. No server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { parse, parseToml, YamlError } = require('../modules/orchestration/yaml');
const { createAgentFiles, FORMATS, read, toMember, hashOf } = require('../modules/orchestration/agent-files');
const { createRoles } = require('../modules/orchestration/roles');
const { HttpError } = require('../lib/http');
const { decode, pathArg } = require('../../bin/ghostdev');

const format = (id) => FORMATS.find((f) => f.id === id);
const linked = (target, path) => { try { fs.symlinkSync(target, path); return true; } catch (e) { return false; } }; // Windows without the right to

test('YAML as people write a crew, with either line end', () => {
  const text = '\ufeff# a crew\nname: "Metering: team"\ndescription: Keeps it # not this\nmembers:\n- name: lead\n  lead: true\n  instructions: |\n    One.\n\n      Two.\n- name: b\n  tools: [Read, "a, b"]\n  why: >\n    joined\n    lines\nlimits: { maxActive: 3 }\nempty:\npath: C:\\Projects\\x y\n';
  const want = { name: 'Metering: team', description: 'Keeps it', members: [{ name: 'lead', lead: true, instructions: 'One.\n\n  Two.' }, { name: 'b', tools: ['Read', 'a, b'], why: 'joined lines' }], limits: { maxActive: 3 }, empty: null, path: 'C:\\Projects\\x y' };
  assert.deepStrictEqual(parse(text), want);
  assert.deepStrictEqual(parse(text.replace(/\n/g, '\r\n')), want);
  assert.deepStrictEqual(parse(`\ufeff${JSON.stringify(want)}\r\n`), want);
});

test('YAML it does not know is refused with its line, never guessed', () => {
  for (const [text, line] of [['a: &x 1', 1], ['a: 1\nb: *x', 2], ['a: 1\na: 2', 2], ['a:\n\tb: 1', 2], ['a: "open', 1], ['a: 1\n---\nb: 2', 2], ['a: [1, 2', 1], ['a: "C:\\dir"', 1], ['a: 1\n   b: 2', 2], ['a: x\n   b: 2', 2], ['a: 1\nc: !!js x', 2]]) {
    assert.throws(() => parse(text), (e) => e instanceof YamlError && e.line === line, JSON.stringify(text));
  }
  const odd = parse('__proto__: { polluted: true }');
  assert.strictEqual({}.polluted, undefined);
  assert.deepStrictEqual(Object.keys(odd), ['__proto__']);
  assert.throws(() => parse(`a: ${'['.repeat(100)}${']'.repeat(100)}`), /too deep/);
});

test('TOML of an agent file', () => {
  const text = 'name = "pr"\ndescription = \'a "b"\'\nmodel = "gpt-5" # c\ndeveloper_instructions = """\nStay "in".\\\n   Same line.\nEnd\u00e9"""\nnicknames = ["a", "b"]\n[mcp_servers.x]\nname = "not this"\n';
  for (const t of [text, `\ufeff${text.replace(/\n/g, '\r\n')}`]) {
    const got = parseToml(t);
    assert.deepStrictEqual([got.name, got.description, got.model, got.developer_instructions, got.nicknames], ['pr', 'a "b"', 'gpt-5', 'Stay "in".Same line.\nEndé', ['a', 'b']]);
  }
});

test('each format gives its name, remit, model and closest permission mode', () => {
  const md = (head, body = 'Do it.') => `---\n${head}\n---\n${body}\n`;
  const of = (id, path, text) => { const d = read(format(id), path, text); return [d.name, d.description, d.model, d.permission, d.body]; };
  assert.deepStrictEqual(of('claude', '/p/.claude/agents/x.md', md('name: rev\ndescription: Reviews\ntools: Read, Grep\nmodel: inherit')), ['rev', 'Reviews', null, 'manual', 'Do it.']);
  assert.deepStrictEqual(of('claude', '/p/a.md', md('name: b\ndescription: B\ntools: [Read, Edit]\nmodel: opus'))[3], 'auto');
  assert.deepStrictEqual(of('claude', '/p/a.md', md('name: b\ndescription: B\npermissionMode: bypassPermissions'))[3], 'yolo');
  assert.deepStrictEqual(of('claude', '/p/a.md', md('name: b\ndescription: B'))[3], null);
  assert.deepStrictEqual(of('claude', '/p/a.md', md('name: b\ndescription: B\ntools: Read, Edit\ndisallowedTools: Edit'))[3], 'manual');
  assert.deepStrictEqual(of('codex', '/p/.codex/agents/x.toml', 'name = "fixer"\ndescription = "Fixes"\nmodel = "gpt-5"\ndeveloper_instructions = "Go."'), ['fixer', 'Fixes', 'gpt-5', null, 'Go.']);
  assert.deepStrictEqual(of('qwen', '/p/x.md', md('name: t\ndescription: T\napprovalMode: auto-edit'))[3], 'auto');
  assert.deepStrictEqual(of('antigravity', '/p/.agents/agents/doc/agent.md', md('description: Docs'))[0], 'doc');
  assert.deepStrictEqual(of('copilot', '/p/.github/agents/x.agent.md', md('description: C'))[0], 'x');
  assert.deepStrictEqual(of('kiro', '/p/k.json', '{"name":"k","description":"K","prompt":"P","tools":["read"]}'), ['k', 'K', null, 'manual', 'P']);
  assert.throws(() => read(format('claude'), '/p/notes.md', '# Notes'), /no frontmatter/);
  const { member, notes } = toMember(read(format('claude'), '/p/a.md', md('name: long\ndescription: Long one. Use it.', 'x'.repeat(9000))), format('claude'));
  assert.deepStrictEqual([member.role, Array.from(member.instructions).length, notes.map((n) => n.code)], ['Long one', 8000, ['cut']]);
  assert.strictEqual(hashOf('\ufeffa\r\nb'), hashOf('a\nb'));
});

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gd-agents-')));
  const project = P.join(root, 'my project'), home = P.join(root, 'home');
  const put = (path, text) => { fs.mkdirSync(P.dirname(path), { recursive: true }); fs.writeFileSync(path, text); return path; };
  const app = { HttpError, cfg: { env: { HOME: home } }, agents: {
    list: async () => [{ id: 'claude', available: true, promptArg: 'positional' }, { id: 'codex', available: false, promptArg: 'positional' }, { id: 'shell', available: true, promptArg: 'none' }],
    check: async (id, { model }) => { if (model === 'bad model!') throw new HttpError(400, 'invalid model name'); }
  } };
  return { root, project, home, put, files: createAgentFiles({ app, roles: createRoles() }), done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const agent = (name, more = '') => `---\nname: ${name}\ndescription: About ${name}\n${more}---\nBe ${name}.\n`;

test('the folders of a project and of the home folder, and what cannot be read', async () => {
  const s = setup();
  try {
    s.put(P.join(s.project, '.claude', 'agents', 'deep', 'one.md'), agent('one'));
    s.put(P.join(s.project, '.claude', 'agents', 'README.md'), '# not one');
    s.put(P.join(s.project, '.claude', 'agents', 'broken.md'), 'nothing here');
    s.put(P.join(s.project, '.codex', 'agents', 'two.toml'), 'name = "two"\ndescription = "Two"\ndeveloper_instructions = "Go."\nmodel = "gpt-5"');
    s.put(P.join(s.home, '.claude', 'agents', 'mine.md'), agent('mine'));
    const found = await s.files.sources([s.project]);
    assert.deepStrictEqual(found.map((g) => [g.format, g.scope, g.files.map((f) => f.name)]), [['claude', 'project', ['broken.md', 'one']], ['codex', 'project', ['two']], ['claude', 'user', ['mine']]]);
    assert.match(found[0].files[0].problem, /frontmatter/);
    // The whole project folder: every format. Codex is not installed: another agent does it, and that is said.
    const crew = await s.files.toCrew([s.project], [s.project], { fallback: 'claude' });
    assert.deepStrictEqual(crew.members.map((m) => [m.name, m.agent, m.model, m.lead]), [['lead', 'claude', null, true], ['one', 'claude', null, false], ['two', 'claude', null, false]]);
    assert.deepStrictEqual([crew.added, crew.skipped.length, crew.notes.map((n) => [n.member, n.code])], [true, 1, [['two', 'agent']]]);
    const led = await s.files.toCrew([P.join(s.project, '.claude', 'agents')], [s.project], { lead: 'ONE' });
    assert.deepStrictEqual([led.added, led.members.map((m) => m.lead)], [false, [true]]);
    await assert.rejects(s.files.toCrew([P.join(s.project, '.claude', 'agents')], [s.project], { lead: 'who' }), (e) => e.extra.code === 'import.noLead');
  } finally { s.done(); }
});

test('nothing outside of the project and the known folders is read, not through a link either', async () => {
  const s = setup();
  try {
    const secret = s.put(P.join(s.root, 'elsewhere', 'secret.md'), agent('secret'));
    s.put(P.join(s.home, 'private.md'), agent('private'));
    s.put(P.join(s.project, 'a.md'), agent('a'));
    const outside = (e) => e.extra.code === 'import.outside';
    await assert.rejects(s.files.toCrew([secret], [s.project]), outside);
    await assert.rejects(s.files.toCrew([P.join(s.home, 'private.md')], [s.project]), outside);
    await assert.rejects(s.files.toCrew([P.join(s.project, '..', 'elsewhere', 'secret.md')], [s.project]), outside);
    if (linked(secret, P.join(s.project, 'link.md'))) await assert.rejects(s.files.toCrew([P.join(s.project, 'link.md')], [s.project]), outside);
    await assert.rejects(s.files.toCrew([P.join(s.project, 'none.md')], [s.project]), (e) => e.extra.code === 'import.missing');
    // Exported to, neither.
    const crew = { members: [{ name: 'Ann Lee', role: 'Tester', instructions: 'Test.', agent: 'claude', model: 'opus', permission: 'yolo', lead: true }, { name: 'ann lee!', role: 'x', instructions: '', agent: 'codex', model: 'gpt-5', permission: 'auto' }] };
    if (linked(P.join(s.root, 'elsewhere'), P.join(s.project, '.claude'))) {
      await assert.rejects(s.files.exportTo(crew, s.project), outside);
      fs.rmSync(P.join(s.project, '.claude'));
    }
    const out = await s.files.exportTo(crew, s.project);
    assert.deepStrictEqual(out.written.map((p) => P.basename(p)), ['ann-lee.md']);
    const text = fs.readFileSync(out.written[0], 'utf8');
    assert.match(text, /^---\nname: ann-lee\ndescription: "Tester\. Leads the others\."\nmodel: "opus"\n---\n\nTest\.\n$/); // the yolo is not handed on
    assert.deepStrictEqual((await s.files.exportTo(crew, s.project)).written, []);
    assert.strictEqual((await s.files.exportTo(crew, s.project, { overwrite: true })).written.length, 1);
    assert.deepStrictEqual((await s.files.toCrew(out.written, [s.project])).members.map((m) => [m.name, m.lead]), [['ann-lee', true]]);
    // There and back: a role of the catalogue is that role again, and the remit is not said twice.
    const back = await s.files.exportTo({ members: [{ name: 'boss', role: 'lead', agent: 'claude', lead: true, instructions: 'Your remit: all.\n\nLead.' }] }, s.project);
    const again = (await s.files.toCrew(back.written, [s.project])).members[0];
    assert.deepStrictEqual([again.role, again.instructions], ['lead', 'Your remit: all.\n\nLead.']);
  } finally { s.done(); }
});

test('the command reads text as Windows writes it', () => {
  const text = 'name: Größe\r\nx: 1\r\n', want = 'name: Größe\nx: 1\n';
  const utf16 = Buffer.from(text, 'utf16le');
  for (const [what, bytes] of Object.entries({
    'UTF-8': Buffer.from(text), 'UTF-8 with its mark': Buffer.from(`\ufeff${text}`), 'UTF-16 of Windows PowerShell': Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]),
    'UTF-16 without a mark': utf16, 'UTF-16, the other order': Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]), ANSI: Buffer.from(text, 'latin1')
  })) assert.strictEqual(decode(bytes), want, what);
  assert.strictEqual(decode(Buffer.alloc(0)), '');
  assert.strictEqual(pathArg('C:\\My Project\\.claude\\agents"', 'win32'), 'C:\\My Project\\.claude\\agents');
  assert.strictEqual(pathArg('C:\\My Project\\crew.yaml', 'win32'), 'C:\\My Project\\crew.yaml');
  assert.throws(() => pathArg('C:\\My Project\\agents" --lead x', 'win32'), /backslash/);
  assert.strictEqual(pathArg('/odd/"name"', 'linux'), '/odd/"name"');
});
