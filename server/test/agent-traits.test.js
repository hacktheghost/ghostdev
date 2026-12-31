'use strict';
// What each agent can do, and how the screen of one without hooks reads.
const test = require('node:test');
const assert = require('node:assert');
const { BUILTINS, buildCommand, checkOptions } = require('../lib/agents');
const { createTraits, readScreen } = require('../lib/agent-traits');
const { typingHazard } = require('../lib/typing-guard');
const { plainState } = require('../lib/sessions');

const traits = createTraits(BUILTINS);
const def = (id) => BUILTINS.find((d) => d.id === id);

// The approval dialog as Codex's own snapshots draw it (codex-rs/tui, approval_modal_exec.snap)
// and opencode's (packages/tui, permission prompt): see docs/qa/agent-parity.md, "Sources".
const CODEX_ASKS = '  Would you like to run the following command?\n\n  $ npm test\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel\n';
const CODEX_BUSY = '› Fix it\n\n• Working (3s • esc to interrupt)\n\n›\n';
const OPENCODE_ASKS = '┃ △ Permission required\n┃   $ npm test\n┃ Allow once   Allow always   Reject\n';

test('capabilities say what an agent has, and what it has not', () => {
  const claude = traits.capabilities(def('claude'));
  assert.deepStrictEqual([claude.state, claude.approvals, claude.chat, claude.modelSwitch, claude.modelSaved], ['hooks', 'cards', 'claude', 'command', true]);
  const codex = traits.capabilities(def('codex'));
  assert.deepStrictEqual([codex.state, codex.approvals, codex.chat, codex.resume, codex.modelSwitch], ['log', 'terminal', 'codex', 'conversation', 'menu']);
  const opencode = traits.capabilities(def('opencode'));
  assert.deepStrictEqual([opencode.state, opencode.chat, opencode.model, opencode.modelSwitch], ['screen', null, false, 'menu']);
  const shell = traits.capabilities(def('shell'));
  assert.deepStrictEqual([shell.state, shell.chat, shell.prompt, shell.family], [null, null, null, 'shell'].slice(0, 3).concat(null));
});

test('read-only: the CLI enforces it, where it can', () => {
  const argv = (agent, prompt = 'look') => buildCommand(Object.assign({ path: 'x' }, agent), checkOptions(agent, { permission: 'readonly', prompt }), null).argv.slice(1);
  assert.deepStrictEqual(argv(def('claude')), ['--permission-mode', 'manual', '--disallowedTools', 'Edit,Write,NotebookEdit', '--', 'look']);
  assert.deepStrictEqual(argv(def('codex')), ['--sandbox', 'read-only', '--ask-for-approval', 'on-request', '--', 'look']);
  assert.deepStrictEqual(argv(def('antigravity')).slice(0, 2), ['--mode', 'plan']);
  assert.deepStrictEqual(argv({ id: 'mine', name: 'Mine', command: '/opt/codex', args: ['-x'], promptArg: 'none', detect: 'activity' }, null), ['-x', '--sandbox', 'read-only', '--ask-for-approval', 'on-request']);
  assert.deepStrictEqual(BUILTINS.filter((d) => !traits.capabilities(d).readOnly).map((d) => d.id), ['opencode', 'kiro', 'shell']);
  assert.throws(() => argv(def('kiro')), (e) => e.extra.code === 'agent.noPermissionMode');
});

test('what a CLI itself can do: yes, no, or not known', () => {
  const of = (id) => traits.capabilities(def(id));
  assert.deepStrictEqual([of('claude').features.imageGeneration, of('antigravity').features.imageGeneration, of('antigravity').features.images], [false, true, null]);
  assert.ok(Object.values(of('kiro').features).every((v) => v === null), 'nothing was checked, nothing is claimed');
  assert.deepStrictEqual(['claude', 'codex', 'antigravity', 'qwen', 'shell'].map((id) => of(id).usage), ['statusline', 'log', 'command', 'file', null]);
  assert.strictEqual(of('shell').features, null);
  assert.deepStrictEqual([of('qwen').modelSwitch, of('qwen').modelSaved], ['command', true]);
});

test('a custom agent is the CLI its command runs', () => {
  const mine = { id: 'mine', command: 'C:\\tools\\codex.cmd', detect: 'activity', args: [] };
  assert.strictEqual(traits.family(mine).id, 'codex');
  assert.strictEqual(traits.capabilities(mine).chat, 'codex');
  assert.strictEqual(traits.trait(mine, 'provider'), 'openai');
  assert.strictEqual(traits.family({ id: 'x', command: 'claude-nightly', detect: 'claude-hooks' }).id, 'claude');
  // Claude Code without its hooks: its conversation cannot be found.
  assert.strictEqual(traits.capabilities({ id: 'x', command: 'claude', detect: 'activity' }).chat, null);
  const other = traits.capabilities({ id: 'other', command: 'other', detect: 'activity' });
  assert.deepStrictEqual([other.family, other.state, other.chat, other.modelSwitch], [null, 'screen', null, null]);
});

test('screens: a dialog, work and a limit are told apart', () => {
  const codex = def('codex').screen;
  assert.deepStrictEqual(readScreen(codex, CODEX_ASKS), { asks: 'Would you like to run the following command?', busy: false, limit: false, limitText: null });
  assert.deepStrictEqual(readScreen(codex, CODEX_BUSY), { asks: null, busy: true, limit: false, limitText: null });
  assert.strictEqual(readScreen(codex, '■ You’ve hit your usage limit. Try again later.\n\n›\n').limit, true);
  assert.match(readScreen(def('opencode').screen, OPENCODE_ASKS).asks, /^Permission required/);
  assert.strictEqual(readScreen(def('opencode').screen, 'esc interrupt\n').busy, true);
  // Agents that declare nothing: the common dialogs, and no question in prose.
  assert.ok(readScreen(null, 'Run it?\n❯ 1. Yes\n  2. No\n').asks);
  assert.strictEqual(readScreen(null, 'Would you like me to go on?\n> \n').asks, null);
  // An old dialog far above is part of the conversation.
  assert.strictEqual(readScreen(codex, CODEX_ASKS + 'line\n'.repeat(20)).asks, null);
  // Qwen's quota stop: the sentence is carried for the usage view to read.
  const qwen = readScreen(def('qwen').screen, '✕ Quota exhausted: weekly quota resets at 2027-01-02T00:00:00Z\n\n›\n');
  assert.strictEqual(qwen.limit, true);
  assert.match(qwen.limitText, /Quota exhausted:/);
  assert.strictEqual(readScreen(def('qwen').screen, '› \n').limit, false);
});

test('state without hooks: the dialog from the screen, the rest from the record, else the movement', () => {
  const now = 1e12;
  const busy = { state: 'busy', detail: 'npm test', at: now };
  const asks = { asks: 'Run it?', busy: false, limit: false };
  assert.strictEqual(plainState({ log: busy, seen: asks, moving: true, now }).state, 'perms');
  assert.deepStrictEqual(plainState({ log: null, seen: asks, moving: true, now }).state, 'busy');
  assert.strictEqual(plainState({ log: busy, seen: null, moving: false, now }).source, 'log');
  // The record stopped mid-turn and nothing moves: not working for ever.
  assert.deepStrictEqual(plainState({ log: Object.assign({}, busy, { at: now - 3600e3 }), seen: { asks: null, busy: false, limit: false }, moving: false, now }).state, 'input');
  assert.strictEqual(plainState({ log: null, seen: { asks: null, busy: true, limit: false }, moving: false, now }).sure, true);
  assert.strictEqual(plainState({ log: { state: 'error', limit: true, detail: 'x', at: now }, seen: null, moving: false, now }).limit, true);
});

test('nothing is typed over what the user left in the composer of Codex', () => {
  const screen = def('codex').screen;
  assert.strictEqual(typingHazard('activity', '• Done.\n\n› half a thou', screen), 'draft');
  assert.strictEqual(typingHazard('activity', '› said before\n\n• Done.\n\n› \x1b[2mAsk Codex to do anything\x1b[22m', screen), null);
  assert.strictEqual(typingHazard('activity', CODEX_ASKS, screen), 'approval');
});
