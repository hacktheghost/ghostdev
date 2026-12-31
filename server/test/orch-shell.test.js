'use strict';
// Every terminal of a workspace has the ghostdev command and its variables, shells included:
// the login shell's profile rebuilds PATH, which used to drop the command.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { HOST_BACKEND } = require('./helpers/platform');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
const box = createHarness('gdosh-');
test.after(box.cleanup);

// Ask the shell in `session` what it sees; -> the three lines it writes.
async function probe(app, session, name) {
  const out = P.join(box.tmp, name);
  const text = `{ command -v ghostdev; echo "$GHOSTDEV_WS \${GHOSTDEV_TOKEN:+token} $GHOSTDEV_URL"; ghostdev status | head -n 1; } > ${out} 2>&1; mv ${out} ${out}.done`;
  assert.strictEqual((await app.post('/sessions/send', { s: session, text, enter: true })).status, 200);
  return waitFor(() => { try { return fs.readFileSync(`${out}.done`, 'utf8').split('\n'); } catch (e) { return null; } }, { what: `probe ${name}` });
}

// On tmux the shells are started by lib/run-agent.sh, which keeps a login shell's profile from
// dropping the command. The session host starts them itself, as login shells, and on Linux the
// profile then decides what "ghostdev" is: a gap of the host on Linux, where it is not shipped.
// On Windows nothing rebuilds PATH; desktop/shell/supervisor/tests/stack.rs asks a session there.
const hostShells = HOST_BACKEND && 'asserts what run-agent.sh does for /bin/sh and /bin/bash login shells; the session host does not use it';

for (const shell of ['/bin/sh', '/bin/bash']) {
  test(`shell workspaces, extra terminals and the shell an agent leaves behind (${shell})`, { skip: hostShells }, async () => {
    const tag = P.basename(shell);
    const app = await box.boot({ SHELL: shell, GHOSTDEV_STATE_DIR: P.join(box.tmp, `state-${tag}`) });
    fs.mkdirSync(P.join(box.root, tag));
    const res = await app.post('/workspaces/create', { kind: 'dir', path: tag, name: tag, agent: 'shell' });
    const ws = await app.status(res.json.id, 'ready');
    const extra = (await app.post('/workspaces/terminal', { id: ws.id })).json.session;
    const after = (await app.post('/workspaces/terminal', { id: ws.id, agent: 'fake', prompt: 'exit:0' })).json.session;
    await app.session(after, (s) => s.state === 'done');

    for (const [label, session] of [['first', ws.sessions[0]], ['extra', extra], ['after-agent', after]]) {
      const [where, env, status] = await probe(app, session, `${tag}-${label}`);
      assert.strictEqual(where, CLI, label);
      assert.strictEqual(env, `${ws.id} token http://127.0.0.1:${app.port}`, label);
      assert.strictEqual(status, `workspace ${ws.id}  ${tag}`, label);
    }
    await app.close();
  });
}
