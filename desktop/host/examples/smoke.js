'use strict';
// Checks a running ghostdev-host from outside, the way the server reaches it: `hello` over
// the control channel named in host.json (a socket, or a named pipe on Windows), one session
// whose output shows up on its screen, the session's processes, `kill`, then `shutdown`.
// Usage:
//   ghostdev-host --state-dir <dir> --idle-exit 0 &
//   node smoke.js <dir>
// Exits 0 when every step worked; the host exits by itself after the shutdown.
const os = require('os');
const { connect } = require('./client');

const STEP_MS = 20000;

function within(promise, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), STEP_MS); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function main() {
  const stateDir = process.argv[2];
  if (!stateDir) throw new Error('usage: node smoke.js <state dir>');
  const host = connect(stateDir);
  const call = (m, p) => within(host.call(m, p), m);

  const hello = await within(host.ready, 'hello');
  console.log('hello', JSON.stringify(hello));

  // The shell expands the variable: the line on the screen is not the line that was sent.
  const argv = hello.platform === 'win32'
    ? ['cmd.exe', '/d', '/c', 'echo smoke-%GD_SMOKE%& ping -n 120 127.0.0.1 >nul']
    : ['sh', '-c', 'echo "smoke-$GD_SMOKE"; sleep 120'];
  const { pane } = await call('create', { name: 'smoke', argv, cwd: os.tmpdir(), env: { GD_SMOKE: 'ok' } });

  const deadline = Date.now() + STEP_MS;
  let screen = '';
  while (!screen.includes('smoke-ok')) {
    if (Date.now() > deadline) throw new Error(`the session never printed its line; screen: ${JSON.stringify(screen.trimEnd())}`);
    await new Promise((r) => setTimeout(r, 100));
    screen = (await call('capture', { panes: [pane] })).screens[pane] || '';
  }
  console.log('screen', JSON.stringify(screen.trimEnd()));

  const tree = await call('tree');
  console.log('tree', JSON.stringify(tree));
  if (!Array.isArray(tree.smoke) || tree.smoke.length === 0) throw new Error('the session has no process in its tree');

  await call('kill', { name: 'smoke' });
  if ((await call('has', { name: 'smoke' })).exists) throw new Error('the session is still there after kill');

  const stop = await call('shutdown', { force: true });
  if (!stop.stopping) throw new Error(`shutdown was refused: ${JSON.stringify(stop)}`);
  host.close();
  console.log('ok');
}

main().catch((e) => { console.error(`smoke test failed: ${e.message}`); process.exit(1); });
