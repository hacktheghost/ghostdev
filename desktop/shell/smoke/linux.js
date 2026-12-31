'use strict';
/*
 * Starts the packaged Linux application the way a desktop does and looks at it from outside.
 *
 *   dbus-run-session -- xvfb-run -a node linux.js <output folder> <command> [arguments]
 *
 * What it checks, in this order:
 *   1. the application starts the session host and the server it brings, in a state directory
 *      of its own under a throwaway home;
 *   2. the server answers /api/healthz on loopback, and nothing else without the access cookie;
 *   3. the window loads: it trades the one-time key for the cookie, and the interface runs far
 *      enough in WebKitGTK to open its event stream with that cookie;
 *   4. a terminal over the session host's websocket, as the terminal page opens it: the login
 *      shell runs a line, and has nothing of an AppImage in its environment;
 *   5. the application is killed: its server goes, the host and the session stay and work;
 *   6. started again, it takes that host over.
 * The output folder gets the logs, the requests the server answered and, with ImageMagick's
 * `import`, pictures of the screen, which nothing compares: look at them.
 *
 * What it does not prove: anything about a real desktop (tray, close button, GPU, Wayland,
 * input methods, opening a browser), and nothing is clicked or typed in the window.
 * No dependencies. Exit status 0 when everything held.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const P = require('path');
const { spawn, spawnSync } = require('child_process');
const { connect: hostClient } = require('../../host/examples/client');
const ws = require('../../../server/modules/relay/ws');
const { manifest, updateSite } = require('../../../server/test/helpers/update-site');

const [outArg, command, ...args] = process.argv.slice(2);
if (!command) { console.error('usage: node linux.js <output folder> <command> [arguments]'); process.exit(2); }

const out = P.resolve(outArg);
const work = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-smoke-'));
const home = P.join(work, 'home');
const state = P.join(home, '.local', 'share', 'ghostdev-desktop');
const trace = P.join(out, 'requests.log');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (what) => console.log(`ok   ${what}`);

async function until(what, check, ms = 60000) {
  let last = null;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    try { const value = await check(); if (value) return value; } catch (e) { if (e.fatal) throw e; last = e; }
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

// [{ pid, exe, argv, env }] of the processes of this test: those whose HOME is ours.
function processes() {
  const found = [];
  const pairs = (text) => Object.fromEntries(text.split('\0').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  for (const pid of fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const env = pairs(fs.readFileSync(`/proc/${pid}/environ`, 'utf8'));
      if (env.HOME !== home) continue;
      found.push({ pid: Number(pid), exe: P.basename(fs.readlinkSync(`/proc/${pid}/exe`)), argv: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'), env });
    } catch (e) { /* gone meanwhile, or not ours to read */ }
  }
  return found;
}
const server = () => processes().find((p) => p.exe === 'ghostdev-node' && /server\/index\.js$/.test(p.argv[1] || ''));
const app = () => processes().find((p) => p.exe === 'ghostdev-desktop');
const hostInfo = () => JSON.parse(fs.readFileSync(P.join(state, 'host.json'), 'utf8'));

const status = (port, path) => new Promise((resolve, reject) => {
  const req = http.get({ host: '127.0.0.1', port, path, agent: false, timeout: 5000 }, (res) => { res.destroy(); resolve(res.statusCode); });
  req.on('timeout', () => req.destroy(new Error('no answer')));
  req.on('error', reject);
});
const equal = (what, got, wanted) => { if (got !== wanted) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`); };

let starts = 0;
function start(manifestUrl) {
  // What a desktop session has, and nothing of the CI machine's own setup.
  const env = {};
  for (const name of ['PATH', 'LANG', 'DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'USER', 'LOGNAME', 'TMPDIR']) if (process.env[name]) env[name] = process.env[name];
  const runtime = P.join(work, 'run');
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  Object.assign(env, {
    HOME: home, SHELL: '/bin/bash', XDG_RUNTIME_DIR: runtime, GHOSTDEV_UPDATE_URL: manifestUrl,
    NODE_OPTIONS: `--require=${P.join(__dirname, 'trace.js')}`, GHOSTDEV_SMOKE_TRACE: trace
  });
  const log = fs.openSync(P.join(out, `app-${++starts}.log`), 'w');
  const child = spawn(command, args, { env, cwd: home, detached: true, stdio: ['ignore', log, log] });
  child.on('error', (e) => { child.failed = e.message; });
  fs.closeSync(log);
  return child;
}
function running(child) {
  if (child.failed || child.exitCode !== null || child.signalCode) throw Object.assign(new Error(`the application ended (${child.failed || child.signalCode || child.exitCode})`), { fatal: true });
}

// What is behind the window of `child`: { port, key, env }.
async function stack(child) {
  const found = await until('the server of the application', () => { running(child); return server(); });
  const port = Number(found.env.GHOSTDEV_STATS_PORT);
  await until('/api/healthz', async () => { running(child); return (await status(port, '/api/healthz')) === 200; });
  return { port, key: found.env.GHOSTDEV_ENTER_KEY, env: found.env };
}

// Everything the page needs has been asked for by the window, and answered. A window that was
// open before has the files in its cache, and "304 Not Modified" is the answer to them.
async function windowLoaded(what) {
  for (const line of [/^GET \/api\/local\/enter 302$/m, /^GET \/ (200|304)$/m, /^GET \/js\/main\.js (200|304)$/m, /^GET \/api\/events 200$/m]) {
    await until(`${what}: ${line}`, () => line.test(fs.readFileSync(trace, 'utf8')));
  }
}

function picture(name) {
  const shot = spawnSync('import', ['-window', 'root', P.join(out, `${name}.png`)], { timeout: 20000 });
  console.log(shot.status === 0 ? `     picture: ${name}.png` : "     no picture (ImageMagick's import did not work)");
}

// A terminal as the page has it. type(line, pattern) -> what the pattern matched in the output;
// the pattern must not match the line itself, which the shell echoes.
async function terminal(name) {
  const host = hostClient(state);
  await host.ready;
  const origin = 'http://127.0.0.1:1';
  const { url, ticket } = await host.call('ticket', { origins: [origin] });
  host.close();
  const conn = await ws.connect(`${url}?arg=${name}&t=${ticket}`, { headers: { Origin: origin }, maxMessage: 16 << 20 });
  let seen = '';
  conn.on('message', (data) => { if (data[0] === 0x30) seen += Buffer.from(data).subarray(1).toString('utf8'); });
  conn.send(JSON.stringify({ columns: 160, rows: 30 }));
  return {
    async type(line, pattern) {
      conn.send(Buffer.from(`0${line}\r`));
      try { return await until(`${pattern} in the terminal`, () => pattern.exec(seen), 20000); }
      catch (e) { throw new Error(`${e.message}; it shows ${JSON.stringify(seen.slice(-2000))}`); }
    },
    close: () => conn.close()
  };
}

async function run() {
  // A newer version to be told about, so that the picture shows the notice.
  const site = await updateSite();
  site.channels.stable = site.channels.preview = manifest(null, '99.0.0', site.content);
  const manifestUrl = site.url;

  let child = start(manifestUrl);
  const { port, key, env } = await stack(child);
  const host = hostInfo().pid;
  equal('GHOSTDEV_TERMINAL', env.GHOSTDEV_TERMINAL, 'host');
  equal('/api/sessions without the cookie', await status(port, '/api/sessions'), 401);
  ok(`the application runs its server (port ${port}, package "${env.GHOSTDEV_DESKTOP_PACKAGE}") and its session host (pid ${host})`);

  await windowLoaded('the window');
  equal('the one-time key, used by the window', await status(port, `/api/local/enter?k=${encodeURIComponent(key)}`), 403);
  ok('the window has the access cookie and its event stream');

  const first = await terminal('smoke');
  await first.type('echo gd-$((40+2))', /gd-42/);
  const [, left] = await first.type('echo "left=$(env | grep -c -e ^APPDIR= -e ^LD_LIBRARY_PATH= -e [.]mount_)"', /left=(\d+)/);
  equal("variables of the AppImage in the terminal's environment", left, '0');
  ok("a terminal runs a line, in the user's environment");

  // The first check comes 20 to 40 seconds after the start.
  await until('the window to ask the update server', () => site.asked.length, 60000);
  await sleep(2000);
  picture('window');

  process.kill(app().pid, 'SIGTERM');
  await until('the server to stop with the application', () => !server(), 20000);
  await sleep(3000); // time for an AppImage to be unmounted, if nothing held it
  await first.type('echo still-$((1+1))', /still-2/);
  first.close();
  const second = await terminal('smoke-two');
  await second.type('echo new-$((2+1))', /new-3/);
  second.close();
  ok('without the application the session goes on, and the host starts another');

  fs.writeFileSync(trace, '');
  child = start(manifestUrl);
  await stack(child);
  equal('the pid of the host after a second start', hostInfo().pid, host);
  await windowLoaded('the second window');
  picture('second-window');
  ok('a second start takes the host over');
}

async function cleanUp() {
  for (const exe of ['ghostdev-desktop', 'ghostdev-node', 'ghostdev-host']) {
    for (const p of processes()) if (p.exe === exe) try { process.kill(p.pid, 'SIGTERM'); } catch (e) { /* gone */ }
    await sleep(700);
  }
  for (const p of processes()) try { process.kill(p.pid, 'SIGKILL'); } catch (e) { /* gone */ }
  for (const name of ['server.log', 'host.log']) try { fs.copyFileSync(P.join(state, 'logs', name), P.join(out, name)); } catch (e) { /* it never started */ }
  try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.error(`left behind: ${work} (${e.message})`); }
}

async function main() {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(trace, '');
  let code = 0;
  try { await run(); } catch (e) {
    code = 1;
    console.error(`FAIL ${e.message}`);
    picture('failure');
  }
  await cleanUp();
  if (code) {
    for (const name of fs.readdirSync(out).filter((n) => n.endsWith('.log'))) console.error(`---- end of ${name} ----\n${fs.readFileSync(P.join(out, name), 'utf8').slice(-4000)}`);
  }
  process.exit(code);
}
main();
