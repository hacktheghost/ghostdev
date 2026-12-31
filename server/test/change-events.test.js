'use strict';
// `git` {ws} events for what agents and terminals do to a workspace.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createChanges } = require('../lib/changes');
const { createHarness, waitFor, FAKE_AGENT } = require('./helpers/server-harness');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const box = createHarness('gdchg-');
let app, ws, stream;

const count = () => stream.events.filter((e) => e.type === 'git' && e.data.ws === ws.id).length;
const announced = (n) => waitFor(() => count() >= n, { timeout: 30000, what: `git event ${n}` });
const open = async (fields) => (await app.post('/workspaces/terminal', Object.assign({ id: ws.id }, fields))).json.session;
const kill = (session) => app.post('/sessions/kill', { s: session });
// How many events so far, once those of earlier tests have arrived.
const settled = async () => {
  await sleep(1500);
  return count();
};

test.before(async () => {
  app = await box.boot();
  box.repo('demo');
  const project = (await app.post('/projects/add', { path: 'demo' })).json;
  await app.post('/agents/save', {
    id: 'fake-claude', name: 'Fake Claude', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks'
  });
  const created = (await app.post('/workspaces/create', { projectId: project.id, name: 'changing' })).json;
  ws = await app.status(created.id, 'ready');
  stream = app.subscribe();
  await stream.wait('sessions');
  // The workspace's first shell announces itself when its startup output has been quiet for a
  // while; let that happen now rather than in the middle of a test that counts events.
  await sleep(6000);
});
test.after(async () => {
  stream.close();
  await app.close();
  await box.cleanup();
});

test('announced once changes settle, once per interval, and always after the last one', async () => {
  const sent = [];
  const changes = createChanges({ emit: (type, data) => sent.push({ type, ws: data.ws, at: Date.now() }) },
    { settleMs: 50, intervalMs: 200, exists: (id) => id !== 'gone' });
  for (const id of ['a', 'a', 'b', 'gone', null]) changes.changed(id);
  assert.strictEqual(sent.length, 0);
  await sleep(150);
  assert.deepStrictEqual(sent.map((e) => [e.type, e.ws]).sort(), [['git', 'a'], ['git', 'b']]);

  sent.length = 0;
  const until = Date.now() + 700;
  let last = 0;
  while (Date.now() < until) {
    changes.changed('a');
    last = Date.now();
    await sleep(10);
  }
  await sleep(300);
  assert.ok(sent.length >= 2 && sent.length <= 5, `${sent.length} events`);
  assert.ok(sent.every((e, i) => !i || e.at - sent[i - 1].at >= 190), 'one per interval');
  assert.ok(sent[sent.length - 1].at >= last, 'the last change is followed by an event');

  // Output that stops, or a session that ends while printing, is a change; hooks taking over is not.
  sent.length = 0;
  changes.output('s1', 'c', true);
  changes.output('s2', 'd', true);
  changes.output('s3', 'e', true);
  changes.output('s1', 'c', false);
  changes.output('s1', 'c', false);
  changes.forget('s2');
  changes.output('s2', 'd', false);
  changes.prune(new Set(['s1', 's2']));
  await sleep(150);
  assert.deepStrictEqual(sent.map((e) => e.ws).sort(), ['c', 'e']);
  changes.stop();
});

test('with hooks: after every tool and at the end of a turn, not before', async () => {
  const session = await open({ agent: 'fake-claude' });
  await app.session(session, (s) => s.state === 'input' && s.source === 'hooks');
  const file = P.join(app.server.config.stateDir, 'hooks', `${session}.json`);
  const { headers } = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop[0].hooks[0];
  const hook = async (name, fields) => {
    const body = Object.assign({ hook_event_name: name }, fields);
    assert.strictEqual((await app.api('POST', `/hooks/claude?s=${session}`, { body, headers })).status, 200);
  };
  let expected = await settled();
  await hook('UserPromptSubmit', { prompt: 'go' });
  await hook('PreToolUse', { tool_name: 'Edit' });
  await sleep(800);
  assert.strictEqual(count(), expected);

  for (const [name, fields] of [
    ['PostToolUse', { tool_name: 'Edit' }], ['PostToolUseFailure', { tool_name: 'Bash' }],
    ['PostToolUse', { tool_name: 'Write', agent_id: 'sub1' }], ['SubagentStop', { agent_id: 'sub1' }], ['Stop', {}]
  ]) {
    await hook(name, fields);
    await announced(++expected);
  }
  // A turn of the agent itself, through the hooks it was configured with.
  await app.post('/sessions/send', { s: session, text: 'edit something', enter: true });
  await announced(++expected);
  await kill(session);
});

test('a plain terminal: once, when its output stops', async () => {
  let expected = await settled() + 1;
  const session = await open({});
  await announced(expected); // the shell's first prompt
  await app.post('/sessions/send', { s: session, text: 'echo data > made-here.txt', enter: true });
  await announced(++expected);
  await sleep(2500);
  assert.strictEqual(count(), expected);
  await kill(session);
});

test('an agent without hooks: once, when it falls quiet', async () => {
  const expected = await settled() + 1;
  const session = await open({ agent: 'fake', prompt: 'busy:2' });
  await app.session(session, (s) => s.state === 'busy');
  assert.strictEqual(count(), expected - 1);
  await announced(expected);
  await app.session(session, (s) => s.state === 'input');
  await sleep(2500);
  assert.strictEqual(count(), expected);
  await kill(session);
});
