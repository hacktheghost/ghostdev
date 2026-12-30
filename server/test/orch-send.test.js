'use strict';
// Multi-line text sent to a session arrives as one paste: no line of it runs by itself.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { HOST_BACKEND, openOnWindows } = require('./helpers/platform');

const box = createHarness('gdsnd-');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let app, ws, session;
// Not seen to pass on Windows yet, see docs/qa/windows-server-tests.md: these run there and their result is printed.
const todo = openOnWindows('several lines as one paste, fixed but not confirmed there');
const file = (name) => P.join(ws.path, name);
const send = async (body) => {
  const res = await app.post('/sessions/send', Object.assign({ s: session }, body));
  assert.strictEqual(res.status, 200, res.text);
};
const screen = async () => (await app.get(`/sessions/peek?s=${session}`)).text;
const ran = (name) => waitFor(() => fs.existsSync(file(name)), { what: name });

test.before(async () => {
  // bash has bracketed paste, like the shells and agents people use.
  app = await box.boot({ SHELL: '/bin/bash' });
  fs.writeFileSync(P.join(box.home, '.inputrc'), 'set enable-bracketed-paste on\n');
});

// Each test types into a shell of its own: what one leaves half typed is not the next one's.
async function open(name) {
  fs.mkdirSync(P.join(box.root, name));
  const res = await app.post('/workspaces/create', { kind: 'dir', path: name, name, agent: 'shell' });
  ws = await app.status(res.json.id, 'ready');
  session = ws.sessions[0];
  await send({ text: 'echo ready-$((40+2))', enter: true });
  // The prompt after it, too: bash turns bracketed paste off while a command runs and on again
  // with the next prompt, which takes Git Bash a moment.
  await waitFor(async () => /ready-42\s[^]*[$#]\s*$/.test(await screen()), { what: 'shell prompt' });
}
test.after(async () => {
  await app.close();
  await box.cleanup();
});

test('without enter nothing runs; with enter it is submitted once, as a whole', { todo }, async () => {
  await open('whole');
  await send({ text: 'touch one\ntouch two\r\ntouch three' });
  await waitFor(async () => (await screen()).includes('touch three'), { what: 'pasted text' });
  await sleep(700);
  for (const name of ['one', 'two', 'three']) assert.ok(!fs.existsSync(file(name)), `${name} ran by itself`);
  await send({ keys: ['Enter'] });
  await ran('three');
  assert.ok(fs.existsSync(file('one')) && fs.existsSync(file('two')));

  await send({ text: 'touch four\ntouch five;', enter: true });
  await ran('five');
  assert.ok(fs.existsSync(file('four')));
});

test('an escape sequence cannot close the paste early, and no buffer is left behind', { todo }, async () => {
  await open('escape');
  await send({ text: 'true\u001b[201~\ntouch escaped\n' });
  await sleep(700);
  assert.ok(!fs.existsSync(file('escaped')));
  if (!HOST_BACKEND) assert.strictEqual(box.tmux('list-buffers').trim(), ''); // tmux pastes through a buffer; the host has none
  await send({ keys: ['C-c'] });
});

test('a single line is typed as keys, a trailing semicolon included', async () => {
  await open('single');
  await send({ text: 'touch single;', enter: true });
  await ran('single');
});

test('an unknown session is still a 404', async () => {
  assert.strictEqual((await app.post('/sessions/send', { s: 'nope', text: 'a\nb' })).status, 404);
});
