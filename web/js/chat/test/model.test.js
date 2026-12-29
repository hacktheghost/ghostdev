// The pure rules of the chat view: merging by cursor pages, turns, runs, rows, answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  composerState, conversationMarkdown, fileLabel, groupTurns, hasChat, isDestructive, loadFailure, lowestSeq, markOf, mergeSteps,
  permissionKey, promptHistory, resultKey, runWindow, seconds, tokens, trimSteps, turnBlocks, turnMarkdown, unreadable,
} from '../model.js';
import { messageSend, permissionSends, planSends, questionSends } from '../keys.js';

const user = (seq, turn, text = 'do it', extra = {}) => ({ id: 'u' + seq, type: 'user', kind: 'prompt', seq, rev: seq, turn, text, ...extra });
const say = (seq, turn, text = 'ok') => ({ id: 'a' + seq, type: 'assistant', seq, rev: seq, turn, text });
const tool = (seq, turn, extra = {}) => ({ id: 'tool' + seq, type: 'tool', tool: 'Bash', title: 'ls', seq, rev: seq, turn, status: 'ok', durationMs: 1000, ...extra });
const done = (seq, turn, durationMs = 5000) => ({ id: 's' + seq, type: 'system', kind: 'turn_duration', seq, rev: seq, turn, durationMs });

test('a page merges by id and stays sorted by seq; an older version never replaces a newer one', () => {
  const first = [user(1, 1), tool(2, 1, { status: 'running', rev: 2 })];
  const merged = mergeSteps(first, [say(3, 1), tool(2, 1, { status: 'ok', rev: 4 })]);
  assert.deepEqual(merged.map((s) => [s.seq, s.status || null]), [[1, null], [2, 'ok'], [3, null]]);
  assert.equal(mergeSteps(merged, [tool(2, 1, { status: 'running', rev: 2 })])[1].status, 'ok');
  assert.deepEqual(mergeSteps([say(9, 2)], [user(1, 1)]).map((s) => s.seq), [1, 9]); // a page of history goes in front
  assert.equal(lowestSeq(merged), 1);
  assert.equal(lowestSeq([]), null);
});

test('the page keeps a bounded number of steps: the end when following, the start when reading back', () => {
  const steps = Array.from({ length: 10 }, (_, i) => say(i + 1, 1));
  assert.deepEqual(trimSteps(steps, 4).steps.map((s) => s.seq), [7, 8, 9, 10]);
  assert.deepEqual(trimSteps(steps, 4, 'oldest').steps.map((s) => s.seq), [1, 2, 3, 4]);
  assert.equal(trimSteps(steps, 4).dropped, 6);
  assert.equal(trimSteps(steps, 20).steps, steps);
});

test('a turn is every step with the same number, with its duration, tokens and files', () => {
  const turns = groupTurns([
    user(1, 1), tool(2, 1, { file: { path: '/r/a.js' }, usage: { outputTokens: 30 } }), tool(3, 1, { file: { path: '/r/a.js' } }), say(4, 1), done(5, 1, 7000),
    user(6, 2), tool(7, 2, { at: 1000, endedAt: 4000, usage: { outputTokens: 5 } }), say(8, 2, 'x'),
  ].map((s, i) => ({ at: i * 1000, ...s })));
  assert.deepEqual(turns.map((t) => [t.turn, t.steps.length, t.ended, t.durationMs, t.tokens, t.files]), [[1, 5, true, 7000, 30, 1], [2, 3, false, 3000, 5, 0]]);
  assert.equal(groupTurns([say(4, 1), done(5, 1)])[0].partial, true); // its start is on an earlier page
});

test('tool and thinking steps between two replies form a run, folded once the turn is over', () => {
  const turn = groupTurns([user(1, 1), { id: 'th', type: 'thinking', seq: 2, rev: 2, turn: 1, durationMs: 1200 }, tool(3, 1), tool(4, 1, { status: 'error' }),
    say(5, 1), tool(6, 1), say(7, 1), done(8, 1)])[0];
  const blocks = turnBlocks(turn);
  assert.deepEqual(blocks.map((b) => b.kind), ['user', 'run', 'assistant', 'run', 'assistant']);
  assert.deepEqual([blocks[1].steps.length, blocks[1].folded, blocks[1].summary.failed, blocks[1].summary.durationMs], [3, true, 1, 3200]);
  assert.equal(blocks[3].folded, false); // one or two steps stay as rows
  assert.equal(turnBlocks(turn, { live: true })[1].folded, false); // open while it runs
  assert.equal(blocks[1].key, 'run:th'); // stable while steps are added to it
});

test('context notes are hidden unless asked for, and the turn footer is never a row', () => {
  const turn = groupTurns([user(1, 1), user(2, 1, 'skill text', { kind: 'meta' }), say(3, 1), done(4, 1)])[0];
  assert.deepEqual(turnBlocks(turn).map((b) => b.key), ['u1', 'a3']);
  assert.deepEqual(turnBlocks(turn, { showMeta: true }).map((b) => b.key), ['u1', 'u2', 'a3']);
});

test('a long open run draws its last steps and counts the ones above', () => {
  const steps = Array.from({ length: 120 }, (_, i) => tool(i + 1, 1));
  assert.deepEqual([runWindow(steps).hidden, runWindow(steps).steps.length, runWindow(steps).steps[0].seq], [70, 50, 71]);
  assert.equal(runWindow(steps, 250).hidden, 0);
});

test('a row says how the call ended and how it was let through', () => {
  assert.equal(resultKey(tool(1, 1)), null);
  assert.equal(resultKey(tool(1, 1, { status: 'error' })), 'chat_stFailed');
  assert.equal(resultKey(tool(1, 1, { status: 'denied' })), 'chat_stDenied');
  assert.equal(resultKey(tool(1, 1, { status: 'error', interrupted: true })), 'chat_interrupted');
  assert.equal(permissionKey(tool(1, 1, { permission: { decision: 'accept', source: 'user_temporary' } })), 'chat_allowedYou');
  assert.equal(permissionKey(tool(1, 1, { permission: { decision: 'accept', source: 'config' } })), 'chat_allowedRule');
  assert.equal(permissionKey(tool(1, 1, { permission: { decision: 'accept', source: 'user_permanent' } })), 'chat_allowedAlways');
  assert.equal(permissionKey(tool(1, 1, { permission: { decision: 'reject', source: 'user' } })), null);
  assert.equal(markOf(tool(1, 1, { status: 'running' }), new Set(['tool1'])), 'waiting');
  assert.equal(markOf(tool(1, 1, { status: 'running' })), 'running');
  assert.equal(fileLabel({ path: '/home/u/repo/src/app.js', rel: 'src/app.js' }), 'src/app.js');
  assert.equal(fileLabel({ path: '/etc/nginx/sites/app.conf', rel: null }), 'sites/app.conf');
});

test('requests that can delete work are told apart', () => {
  for (const cmd of ['rm -rf build', 'rm -r ./x', 'git push --force origin main', 'git push -f', 'git reset --hard HEAD~1', 'git clean -fd', 'git branch -D old',
    'psql -c "DROP TABLE users"', 'mkfs.ext4 /dev/sdb1', 'dd if=/dev/zero of=/dev/sda']) assert.equal(isDestructive(cmd), true, cmd);
  for (const cmd of ['git push origin fix-login', 'rm notes.txt', 'npm test', 'git branch -d merged', 'git reset HEAD file', 'echo format']) assert.equal(isDestructive(cmd), false, cmd);
  assert.equal(isDestructive('Push', 'git push --force'), true); // the title or the command
});

test('durations and token counts read short', () => {
  assert.deepEqual([200, 6800, 12000, 102000, 3780000].map(seconds), ['0.2 s', '6.8 s', '12 s', '1m 42s', '1h 3m']);
  assert.equal(seconds(null), '');
  assert.deepEqual([305, 3400, 21000, 1200000].map(tokens), ['305', '3.4k', '21k', '1.2M']);
});

test('copying takes what was said, not the tool rows', () => {
  const turns = groupTurns([user(1, 1, 'Add it'), tool(2, 1), say(3, 1, 'Done.'), say(4, 1, 'Tests pass.'), user(5, 2, 'thanks', { kind: 'queued' }), user(6, 2, 'note', { kind: 'meta' })]);
  assert.equal(turnMarkdown(turns[0]), 'Done.\n\nTests pass.');
  assert.equal(conversationMarkdown(turns, { you: 'You', agent: 'Claude Code' }),
    '**You:**\n\nAdd it\n\n---\n\n**Claude Code:**\n\nDone.\n\n---\n\n**Claude Code:**\n\nTests pass.\n\n---\n\n**You:**\n\nthanks');
  assert.deepEqual(promptHistory([user(1, 1, 'a'), user(2, 2, 'a'), user(3, 3, 'b'), user(4, 4, 'cut', { truncated: true }), user(5, 5, 'n', { kind: 'notification' })]), ['a', 'b']);
});

test('a transcript from a version that is not understood is noticed', () => {
  assert.equal(unreadable({ user: 10, assistant: 80, unknown: 4 }, []), false);
  assert.equal(unreadable({ user: 10, assistant: 80, unknown: 6 }, []), true);
  assert.equal(unreadable({}, Array.from({ length: 10 }, (_, i) => ({ type: 'unknown', seq: i }))), true);
  assert.equal(unreadable({}, [{ type: 'unknown' }, { type: 'assistant' }, { type: 'unknown' }]), false);
});

test('a first load that fails is waiting, no record, gone or an error', () => {
  const none = { code: 'chat.noTranscript' };
  assert.equal(loadFailure(none, { startedAt: 1000, now: 20000, tries: 3 }), 'waiting');
  assert.equal(loadFailure(none, { startedAt: 1000, now: 40000 }), 'none');
  assert.equal(loadFailure(none, { startedAt: 1000, now: 20000, tries: 15 }), 'none');
  assert.equal(loadFailure(none), 'none');
  assert.equal(loadFailure({ data: { code: 'chat.transcriptMissing' } }), 'gone');
  assert.equal(loadFailure({ status: 502 }), 'error');
});

test('the composer follows the session, and agents with an adapter have a chat', () => {
  assert.deepEqual(['input', 'done', 'busy', 'perms', 'shell', 'unknown'].map((s) => composerState(s)), ['idle', 'idle', 'working', 'waiting', 'stopped', 'unknown']);
  assert.equal(composerState('busy', 1), 'waiting');
  assert.deepEqual([
    { id: 'claude' },
    { id: 'mine', detect: 'claude-hooks' },
    { id: 'antigravity', detect: 'activity' },
    { id: 'custom-agy', command: 'agy', detect: 'activity' },
    { id: 'path-agy', command: '/home/user/.local/bin/agy', detect: 'activity' },
    { id: 'win-agy', command: 'C:\\Users\\dev\\bin\\agy.exe', detect: 'activity' },
    { id: 'codex', command: 'codex', detect: 'activity' },
    null,
  ].map(hasChat), [true, true, true, true, true, true, false, false]);
});

test('cards answer with the keys of the agent’s own dialogs', () => {
  assert.deepEqual(permissionSends('allow'), [{ text: '1' }]);
  assert.deepEqual(permissionSends('allow_session'), [{ text: '2' }]);
  assert.deepEqual(permissionSends('deny'), [{ text: '3' }]);
  assert.deepEqual(permissionSends('deny', ' use npm ci '), [{ keys: ['Escape'] }, { text: 'use npm ci', enter: true, settle: true }]);
  assert.deepEqual(permissionSends('whatever'), []);
  const q = (n, multiSelect = false) => ({ question: 'Q' + n, multiSelect, options: [{ label: 'A' }, { label: 'B' }] });
  assert.deepEqual(questionSends([q(1)], [{ option: 1 }]), [{ text: '2' }]);
  assert.deepEqual(questionSends([q(1), q(2)], [{ option: 0 }, { other: 'Neither' }]), [{ text: '1' }, { text: '3' }, { text: 'Neither', enter: true }, { keys: ['Enter'], settle: true }]);
  assert.equal(questionSends([q(1, true)], [{ option: 0 }]), null);
  assert.equal(questionSends([q(1)], [{ option: 5 }]), null);
  assert.equal(questionSends([q(1), q(2)], [{ option: 0 }]), null);
  assert.deepEqual(planSends(true), [{ text: '2' }]);
  assert.deepEqual(planSends(true, { mode: 'acceptEdits' }), [{ text: '1' }]);
  assert.deepEqual(planSends(false, { text: 'smaller steps' }), [{ text: '3' }, { text: 'smaller steps', enter: true, settle: true }]);
  assert.deepEqual(planSends(false), []);
  assert.deepEqual(messageSend('one line'), { text: 'one line', enter: true });
  assert.deepEqual(messageSend('two\nlines'), { text: 'two\nlines', paste: true, enter: true });
});
