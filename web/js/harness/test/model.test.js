import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarkers } from '../secrets.js';
import { allowsEverything, factsFor, findHook, frontmatterOf, handlerFromForm, hookPatch, jsonFacts, markdownFacts, serverFromForm, widensMode } from '../model.js';

const codes = (facts) => facts.map((f) => `${f.code}:${f.value}`);
const json = (v) => JSON.stringify(v);
const SECRET = '__ghostdev_secret_0123456789ab__';

test('rules that let a whole kind of tool through are recognised', () => {
  for (const rule of ['*', 'Bash', 'Bash(*)', 'Bash(:*)', 'Bash(**)', 'PowerShell', 'Edit', 'Write(**)', 'WebFetch', 'WebFetch(*)']) {
    assert.ok(allowsEverything(rule), rule);
  }
  for (const rule of ['Read', 'Bash(npm test)', 'Bash(git push:*)', 'Edit(src/**)', 'WebFetch(domain:example.com)', 'mcp__db__query']) {
    assert.ok(!allowsEverything(rule), rule);
  }
});

test('only a looser default mode counts as widening', () => {
  assert.ok(widensMode(null, 'acceptEdits'));
  assert.ok(widensMode('plan', 'default'));
  assert.ok(widensMode('acceptEdits', 'bypassPermissions'));
  assert.ok(!widensMode('acceptEdits', null));
  assert.ok(!widensMode('default', 'plan'));
  assert.ok(!widensMode('manual', 'default'));
});

test('a settings save is described by everything it newly allows, runs or stops guarding', () => {
  const before = {
    permissions: { allow: ['Read'], deny: ['Read(.env)'], ask: ['WebFetch'], defaultMode: 'default' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'old.sh' }] }] },
    sandbox: { enabled: true },
  };
  const after = {
    permissions: { allow: ['Read', 'Bash'], deny: [], ask: [], defaultMode: 'bypassPermissions', additionalDirectories: ['/srv'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'new.sh', args: ['-x'] }] }] },
    env: { NODE_OPTIONS: '--require ./x.js' },
    apiKeyHelper: 'get-key.sh',
    enableAllProjectMcpServers: true,
    enabledMcpjsonServers: ['db'],
    skipDangerousModePermissionPrompt: true,
    sandbox: { enabled: false, excludedCommands: ['docker'] },
  };
  const facts = jsonFacts(json(before), json(after));
  assert.deepEqual(codes(facts), [
    'allow:Bash', 'undeny:Read(.env)', 'unask:WebFetch', 'mode:bypassPermissions', 'dir:/srv', 'mcpAll:', 'mcpApprove:db',
    'hookRun:PreToolUse (Bash): new.sh -x', 'hookStop:Stop: old.sh', 'env:NODE_OPTIONS', 'helper:apiKeyHelper: get-key.sh',
    'bypassPrompt:', 'sandboxOff:', 'sandboxSkip:docker',
  ]);
  assert.ok(facts.find((f) => f.code === 'allow').danger);
  assert.ok(facts.find((f) => f.code === 'mode').danger);
});

test('narrowing needs no confirmation and unreadable JSON is left to the server', () => {
  const before = { permissions: { allow: ['Bash'], defaultMode: 'acceptEdits' } };
  assert.deepEqual(jsonFacts(json(before), json({ permissions: { allow: [], deny: ['Bash'], defaultMode: 'plan' } })), []);
  assert.deepEqual(jsonFacts(json(before), '{ nope'), []);
  assert.deepEqual(jsonFacts('', json({})), []);
});

test('new and changed MCP servers say what starts or connects', () => {
  const before = { mcpServers: { a: { command: 'a' } } };
  const after = { mcpServers: { a: { command: 'a', args: ['--all'] }, web: { type: 'http', url: 'https://x.example/mcp' } } };
  assert.deepEqual(codes(factsFor('mcp', json(before), json(after))), ['start:a: a --all', 'connect:web: https://x.example/mcp']);
});

test('frontmatter is read line by line, lists included', () => {
  const text = '---\nname: x\ntools:\n  - Read\n  - Bash(git log:*)\ndescription: d\n---\nbody';
  assert.deepEqual(frontmatterOf(text), { name: 'x', tools: '\n- Read\n- Bash(git log:*)', description: 'd' });
  assert.deepEqual(frontmatterOf('no frontmatter'), {});
});

test('a subagent that gains tools, a mode or hooks is described', () => {
  const before = '---\nname: a\ntools: Read, Grep\n---\nbody';
  const after = '---\nname: a\ntools: Read, Grep, Bash\npermissionMode: acceptEdits\nhooks:\n  Stop: []\n---\nbody';
  assert.deepEqual(codes(markdownFacts('agent', before, after)), ['agentTool:Bash', 'agentMode:acceptEdits', 'frontHooks:']);
  assert.deepEqual(codes(markdownFacts('agent', before, '---\nname: a\n---\nbody')), ['allTools:']);
  assert.deepEqual(markdownFacts('agent', after, before), []);
});

test('a skill or command that pre-approves tools or runs shell lines is described', () => {
  const before = '---\ndescription: d\n---\nRun !`git status`\n';
  const after = '---\ndescription: d\nallowed-tools: Bash(git add:*), Edit\n---\nRun !`git status` and !`rm -r build`\n\n```!\nnpm publish\n```\n';
  assert.deepEqual(codes(markdownFacts('command', before, after)), ['tool:Bash(git add:*)', 'tool:Edit', 'inline:rm -r build', 'inline:npm publish']);
  assert.deepEqual(markdownFacts('memory', before, after), []);
  assert.deepEqual(markdownFacts('rule', before, after), []);
});

const form = (over) => ({
  event: 'PreToolUse', matcher: '', type: 'command', command: '', args: '', url: '', headers: [], allowedEnvVars: '',
  server: '', tool: '', input: [], prompt: '', model: '', timeout: '', async: false, statusMessage: '', if: '', ...over,
});

test('a form becomes a handler with only what was filled in', () => {
  assert.deepEqual(handlerFromForm(form({ command: ' npm test ', args: 'a\n\n b ', timeout: '30', if: 'Bash(git *)' })),
    { type: 'command', command: 'npm test', args: ['a', 'b'], timeout: 30, if: 'Bash(git *)' });
  assert.deepEqual(handlerFromForm(form({ event: 'Stop', type: 'prompt', prompt: 'Check it', if: 'ignored here' })), { type: 'prompt', prompt: 'Check it' });
  assert.deepEqual(handlerFromForm(form({
    type: 'http', url: 'https://x', headers: [{ key: 'A', value: '', kept: true, original: SECRET }, { key: 'B', value: 'new', kept: false }, { key: ' ', value: 'x' }],
  })), { type: 'http', url: 'https://x', headers: { A: SECRET, B: 'new' } });
  assert.deepEqual(handlerFromForm(form({
    type: 'mcp_tool', server: 's', tool: 't', input: [{ key: 'n', value: '1', originalText: '1', original: '1' }, { key: 'm', value: '2' }, { key: 'o', value: 'two' }],
  })).input, { n: '1', m: 2, o: 'two' });
});

test('a hook patch holds only what changed, and clears what the new type does not have', () => {
  const initial = form({ command: 'a.sh', timeout: '10', statusMessage: 'x' });
  const base = handlerFromForm(initial);
  assert.deepEqual(hookPatch(base, handlerFromForm(initial)), {});
  assert.deepEqual(hookPatch(base, handlerFromForm({ ...initial, command: 'b.sh', statusMessage: '' })), { command: 'b.sh', statusMessage: null });
  assert.deepEqual(hookPatch(base, handlerFromForm({ ...initial, type: 'http', url: 'https://x' })), { type: 'http', url: 'https://x', command: null });
});

test('an untouched hook field is not rewritten even if the file formats it differently', () => {
  // What the form was filled with: a command ending in a newline and an argument that is empty.
  const initial = form({ command: 'run.sh\n', args: '-c\n' });
  assert.deepEqual(hookPatch(handlerFromForm(initial), handlerFromForm({ ...initial, timeout: '5' })), { timeout: 5 });
});

test('a new server is sent whole, an edited one only where it changed', () => {
  const m = createMarkers();
  const blank = { transport: 'stdio', command: '', args: '', url: '', env: [], headers: [], timeout: '', alwaysLoad: false };
  assert.deepEqual(serverFromForm(null, { ...blank, command: 'mcp', args: '-v', env: [{ key: 'T', value: '${T}' }] }, m),
    { command: 'mcp', args: ['-v'], env: { T: '${T}' } });
  assert.deepEqual(serverFromForm(null, { ...blank, transport: 'http', url: 'https://x' }, m), { type: 'http', url: 'https://x' });

  const before = { name: 'db', transport: 'stdio', command: 'npx', args: ['-c', '', SECRET], env: { PASS: { set: true }, HOST: { set: true, ref: 'H' } } };
  const filled = {
    ...blank, command: 'npx', args: before.args.map(m.show).join('\n'),
    env: [{ key: 'PASS', value: '', kept: true }, { key: 'HOST', value: '', kept: true }],
  };
  assert.deepEqual(serverFromForm(before, filled, m), {}, 'nothing typed, nothing sent');
  assert.deepEqual(serverFromForm(before, { ...filled, timeout: '500' }, m), { timeout: 500 }, 'empty argument left alone');
  assert.deepEqual(serverFromForm(before, { ...filled, args: `-x\n${m.show(SECRET)}` }, m), { args: ['-x', SECRET] }, 'markers go back');
  assert.deepEqual(serverFromForm(before, { ...filled, env: [{ key: 'PASS', value: '', kept: true }] }, m), { env: { PASS: { set: true } } });
  assert.deepEqual(serverFromForm(before, { ...filled, env: [] }, m), { env: null });
});

test('changing transport names the new type', () => {
  const m = createMarkers();
  const before = { name: 'w', transport: 'http', type: 'http', url: 'https://x', headers: { A: { set: true } } };
  const next = { transport: 'stdio', command: 'w-mcp', args: '', url: 'https://x', env: [], headers: [], timeout: '', alwaysLoad: false };
  assert.deepEqual(serverFromForm(before, next, m), { type: null, command: 'w-mcp' });
});

test('a hook is found again by what it is after the list moved', () => {
  const handler = { type: 'command', command: 'check.sh', timeout: 10 };
  const text = json({ hooks: { PreToolUse: [{ matcher: 'WebFetch', hooks: [{ type: 'command', command: 'x' }] }, { matcher: 'Bash', hooks: [handler] }] } });
  assert.deepEqual(findHook(text, 'PreToolUse', 'Bash', handler), [{ group: 1, index: 0 }]);
  assert.deepEqual(findHook(text, 'PreToolUse', 'Edit', handler), []);
  assert.deepEqual(findHook(text, 'Stop', '', handler), []);
  assert.deepEqual(findHook('{broken', 'PreToolUse', 'Bash', handler), []);
});
