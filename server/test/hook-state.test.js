'use strict';
// The hook state machine against payloads recorded from Claude Code 2.1.358.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { applyEvent, describeTool } = require('../lib/hook-state');
const { classifyPane } = require('../lib/detect');

const fixture = (name) => JSON.parse(fs.readFileSync(P.join(__dirname, 'fixtures/hooks', `${name}.json`), 'utf8'));
const screen = (name) => fs.readFileSync(P.join(__dirname, 'fixtures/screens', `${name}.txt`), 'utf8');

// Feeds recorded events in order; returns the state after each one ("-" when ignored).
function replay(names, state) {
  return names.map((name) => {
    const result = applyEvent(state, fixture(name), 1000);
    if (result) state = result.next;
    return result ? `${result.next.state}${result.quiet ? ' quiet' : ''}` : '-';
  });
}

test('a denied permission: busy, waiting for approval, idle again without a notice', () => {
  assert.deepStrictEqual(
    replay(['session-start', 'user-prompt-submit', 'pre-tool-use', 'permission-request', 'notification-permission', 'interrupt-denied']),
    ['input quiet', 'busy', 'busy', 'perms', '-', 'input quiet']);
});

test('a shell in the background leaves Claude waiting for the user, and is counted', () => {
  assert.deepStrictEqual(
    replay(['user-prompt-submit', 'post-tool-use-background', 'stop-background-shell', 'subagent-stop-internal',
      'user-prompt-task-notification', 'stop']),
    ['busy', 'busy', 'input', '-', 'busy', 'input']);
  const idle = applyEvent(null, fixture('stop-background-shell')).next;
  assert.deepStrictEqual([idle.state, idle.background, idle.detail], ['input', 1, 'ok']);
  // The count stays while the next turn runs, until a Stop or a new session says otherwise.
  const busy = applyEvent(idle, fixture('user-prompt-submit')).next;
  assert.strictEqual(busy.background, 1);
  assert.strictEqual(applyEvent(busy, fixture('stop')).next.background, 0);
  for (const name of ['session-start-resume', 'session-end']) assert.strictEqual(applyEvent(busy, fixture(name)).next.background, 0);
  assert.strictEqual(applyEvent(null, fixture('stop')).next.detail, 'The background command finished with exit code 0.');
});

test('subagents and other background work keep the session busy', () => {
  const stop = fixture('stop-background-agent');
  const [agent] = stop.background_tasks;
  const shell = fixture('stop-background-shell').background_tasks[0];
  for (const [tasks, count] of [[[agent], 1], [[shell, agent], 2], [[{ id: 'm', type: 'monitor' }], 1]]) {
    const next = applyEvent(null, { ...stop, background_tasks: tasks }).next;
    assert.deepStrictEqual([next.state, next.background], ['busy', count]);
  }
  assert.strictEqual(applyEvent(null, { ...stop, background_tasks: [shell, agent] }).next.detail, '2 background tasks');
  const waiting = applyEvent(null, fixture('permission-request-subagent')).next;
  const still = applyEvent(waiting, stop).next;
  assert.deepStrictEqual([still.state, still.background], ['perms', 1], 'its dialog is still open');
});

test('a question is waiting for the user until it is answered', () => {
  assert.deepStrictEqual(
    replay(['user-prompt-submit', 'pre-tool-use-question', 'permission-request-question', 'notification-permission',
      'post-tool-use-question']),
    ['busy', 'perms', 'perms', '-', 'busy']);
  const asked = applyEvent(null, fixture('pre-tool-use-question')).next;
  assert.deepStrictEqual([asked.detail, asked.permsKey], ['Do you prefer red or blue?', 'AskUserQuestion']);
});

test('subagents only matter while they need approval', () => {
  assert.deepStrictEqual(
    replay(['user-prompt-submit', 'pre-tool-use-subagent', 'stop-background-agent', 'pre-tool-use-subagent',
      'permission-request-subagent', 'subagent-stop-internal', 'notification-permission', 'post-tool-use-subagent',
      'subagent-stop', 'user-prompt-task-notification', 'stop']),
    ['busy', '-', 'busy', '-', 'perms', '-', '-', 'busy', '-', 'busy', 'input']);
});

test('the end of a session, resuming and idle reminders', () => {
  assert.deepStrictEqual(replay(['session-start-resume', 'notification-idle', 'session-end']), ['input quiet', '-', 'shell quiet']);
  const busy = { state: 'busy', detail: '', at: 1 };
  assert.strictEqual(applyEvent(busy, fixture('notification-idle')).next.state, 'input', 'a missed Stop is recovered');
  for (const reason of ['clear', 'resume']) assert.strictEqual(applyEvent(busy, { ...fixture('session-end'), reason }), null);
  assert.strictEqual(applyEvent(busy, { ...fixture('session-start'), source: 'compact' }), null);
});

test('parallel tool calls do not close a dialog; only the matching call does', () => {
  const waiting = applyEvent(null, fixture('permission-request')).next;
  assert.strictEqual(applyEvent(waiting, fixture('pre-tool-use-subagent')), null);
  assert.strictEqual(applyEvent(waiting, fixture('post-tool-use-background')), null);
  assert.strictEqual(applyEvent(waiting, { ...fixture('pre-tool-use'), hook_event_name: 'PostToolUse' }).next.state, 'busy');
});

test('API errors, and tool descriptions', () => {
  const failed = applyEvent(null, { hook_event_name: 'StopFailure', error: 'rate_limit', error_details: '429' });
  assert.deepStrictEqual([failed.next.state, failed.next.detail], ['error', 'rate_limit: 429']);
  assert.strictEqual(applyEvent(null, { hook_event_name: 'Unknown' }), null);
  assert.strictEqual(describeTool('Edit', { file_path: '/a/b/app.js' }), 'Edit: app.js');
  assert.strictEqual(describeTool('Bash', { command: 'npm test\nnpm run build' }), 'Bash: npm test');
  assert.strictEqual(describeTool('ExitPlanMode', { plan: '# The plan\n...' }), 'The plan');
  assert.strictEqual(describeTool('Mcp', null), 'Mcp');
  assert.ok(describeTool('Bash', { command: 'x'.repeat(500) }).length <= 200);
});

test('recorded dialogs are recognised on screen when there are no hooks', () => {
  for (const name of ['permission-dialog', 'question-dialog', 'trust-repository']) {
    assert.strictEqual(classifyPane(screen(name)), 'perms', name);
  }
});
