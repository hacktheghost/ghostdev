'use strict';
// What deserves the user's attention: a dialog or a question does, a failure does, a turn that
// merely finished does not.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { applyEvent } = require('../lib/hook-state');
const { createTracker, createWatching } = require('../lib/notices');
const { createCrewBox, waitFor } = require('./helpers/orch-crew');

const FAKE_AGENT = P.join(__dirname, 'fake-agent.js');
const recorded = (name) => JSON.parse(fs.readFileSync(P.join(__dirname, 'fixtures/hooks', `${name}.json`), 'utf8'));
// Notification payloads keep the recorded shape; only type and message vary (per the hooks docs).
const notification = (type, message = 'm') => Object.assign(recorded('notification-permission'), { notification_type: type, message });

test('only what stops the agent is waiting on the user', () => {
  const busy = applyEvent(null, recorded('user-prompt-submit')).next;
  for (const type of ['elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input', 'quota_auto_resume_stale']) {
    const { next } = applyEvent(busy, notification(type));
    assert.deepStrictEqual([next.state, next.asked], ['perms', true], type);
  }
  assert.strictEqual(applyEvent(busy, notification('permission_prompt')).next.asked, false);
  for (const name of ['pre-tool-use-question', 'permission-request-question']) assert.strictEqual(applyEvent(busy, recorded(name)).next.asked, true, name);
  assert.strictEqual(applyEvent(busy, recorded('permission-request')).next.asked, false);
  // A finished turn, and the reminder Claude sends a minute later, ask for nothing.
  const done = applyEvent(busy, recorded('stop')).next;
  assert.strictEqual(done.state, 'input');
  assert.strictEqual(applyEvent(done, recorded('notification-idle')), null);
  assert.strictEqual(applyEvent(busy, recorded('notification-idle')).next.state, 'input', 'a missed Stop');
  for (const type of ['auth_success', 'agent_completed']) assert.strictEqual(applyEvent(busy, notification(type)), null, type);
});

test('the tracker names a finished turn, a question, a permission and a failure apart', () => {
  const told = [];
  const tracker = createTracker({ announce: (n) => told.push([n.level, n.code]) });
  let at = 0;
  const see = (state, extra) => tracker.observe('s', Object.assign({ state, source: 'hooks' }, extra), at += 10000);
  see('input');
  assert.strictEqual(tracker.finished('s'), false, 'never had a turn');
  see('busy'); see('input');
  assert.strictEqual(tracker.finished('s'), true);
  see('busy'); see('perms', { asked: true }); see('busy'); see('perms'); see('busy'); see('error');
  see('busy'); see('input', { quiet: true });
  assert.strictEqual(tracker.finished('s'), false, 'interrupted');
  assert.deepStrictEqual(told, [['info', 'session.finished'], ['attention', 'session.question'],
    ['attention', 'session.approval'], ['error', 'session.error']]);
});

test('a page that shows a session says so for a while', () => {
  let now = 1000;
  const watching = createWatching({ now: () => now });
  assert.strictEqual(watching.report({ client: 'a', sessions: ['g-one'] }).ttlMs, 45000);
  assert.strictEqual(watching.has('g-one'), true);
  watching.report({ client: 'b', sessions: ['g-two'] });
  watching.report({ client: 'a', sessions: [] }); // the tab was hidden
  assert.deepStrictEqual([watching.has('g-one'), watching.has('g-two')], [false, true]);
  now += 46000;
  assert.strictEqual(watching.has('g-two'), false);
  for (const bad of [{}, { client: 'a' }, { client: 'a b', sessions: [] }, { client: 'a', sessions: [1] }]) {
    assert.throws(() => watching.report(bad), { status: 400 }, JSON.stringify(bad));
  }
});

test('notices and sessions, end to end with a fake agent', async (context) => {
  const t = await createCrewBox('gdnote-');
  context.after(() => t.cleanup());
  await t.ok(t.post('/agents/save', { id: 'claudish', name: 'Claudish', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks' }));
  const session = async (name, match) => waitFor(async () => (await t.get('/sessions')).find((s) => s.name === name && match(s)),
    { what: `session ${name}`, timeout: 30000 });
  const notices = async (name) => (await t.get('/notices')).filter((n) => n.session === name);
  const notice = async (name, code, count = 1) => waitFor(async () => {
    const found = (await notices(name)).filter((n) => n.code === code);
    return found.length >= count && found[found.length - 1];
  }, { what: `${count} x ${code}`, timeout: 30000 });
  const prompted = (name) => waitFor(async () => /fake> *$/.test(String((await t.get(`/sessions/peek?s=${name}&lines=50`)).text).trimEnd()),
    { what: 'fake prompt', timeout: 30000 });
  const say = async (name, text) => t.ok(t.post('/sessions/send', { s: name, text, enter: true }));

  const ws = await t.make('alone', { agent: 'claudish', prompt: 'say hello' });
  const name = (await t.who(ws.id)).session;
  const first = await notice(name, 'session.finished');
  assert.deepStrictEqual([first.level, first.body], ['info', 'Finished: All tests pass.']);
  const finished = await session(name, (s) => s.attention === 'finished');
  assert.deepStrictEqual([finished.state, finished.asked, finished.quietFinish], ['input', false, false]);

  await prompted(name);
  await say(name, 'permission please');
  assert.strictEqual((await notice(name, 'session.approval')).level, 'attention');
  assert.strictEqual((await session(name, (s) => s.state === 'perms')).attention, 'needs-you');
  await say(name, 'y');
  await notice(name, 'session.finished', 2);

  await prompted(name);
  await say(name, 'ask:question');
  const question = await notice(name, 'session.question');
  assert.deepStrictEqual([question.level, question.body], ['attention', 'Has a question: Red or blue?']);
  const asking = await session(name, (s) => s.state === 'perms');
  assert.deepStrictEqual([asking.attention, asking.asked], ['needs-you', true]);
  await say(name, '1');
  await notice(name, 'session.finished', 3);

  await prompted(name);
  await say(name, 'fail:api');
  assert.strictEqual((await notice(name, 'session.error')).level, 'error');
  assert.strictEqual((await session(name, (s) => s.state === 'error')).attention, 'error');

  // On somebody's screen: finishing is not news, a dialog still is.
  await t.ok(t.post('/sessions/watching', { client: 'page1', sessions: [name] }));
  await prompted(name);
  await say(name, 'permission again');
  await notice(name, 'session.approval', 2);
  await say(name, 'y');
  assert.strictEqual((await session(name, (s) => s.attention === 'finished')).quietFinish, true);
  assert.strictEqual((await notices(name)).filter((n) => n.code === 'session.finished').length, 3);
  await t.ok(t.post('/sessions/watching', { client: 'page1', sessions: [] }));
  await session(name, (s) => s.quietFinish === false);

  // A crew: members report to the lead, so their turns end without a word.
  const crew = await t.squad({}, { lead: { agent: 'claudish' }, builder: { agent: 'claudish' } });
  const { mission, lead } = await t.assign(crew);
  await notice(lead.session, 'session.finished');
  const given = await t.hand(lead, 'builder', 'write the greeting');
  const builder = given.who;
  const member = await session(builder.session, (s) => s.attention === 'finished');
  assert.strictEqual(member.quietFinish, true);
  assert.strictEqual((await session(lead.session, (s) => s.state === 'input')).quietFinish, true, 'it is waiting for the builder');
  assert.deepStrictEqual(await notices(builder.session), []);

  // Blocked on a delegated task: the lead is told, the user only gets a line in the inbox.
  await t.ok(t.agent(builder, 'POST', '/agent/tasks/block', { id: given.task.id, reason: 'no access' }));
  const blocked = await waitFor(async () => (await t.get('/notices')).find((n) => n.code === 'task.blocked'), { what: 'blocked' });
  assert.strictEqual(blocked.level, 'info');

  await t.ok(t.report(lead, 'done', { force: true }));
  const over = await waitFor(async () => (await t.get('/notices')).find((n) => n.code === 'mission.done'), { what: 'mission done' });
  assert.deepStrictEqual([over.level, over.params.mission], ['info', mission.id]);
});
