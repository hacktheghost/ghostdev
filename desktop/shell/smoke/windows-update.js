'use strict';
/*
 * A newer ghostdev over an older one on Windows, with a session running. For CI.
 *
 *   node windows-update.js installer OLD.exe NEW.exe VERSION
 *   node windows-update.js app       OLD.exe NEW.exe VERSION SITE
 *
 * installer: OLD is installed, choices of the user are changed, ghostdev runs with a session;
 *   then NEW runs over it as the updater runs it (/P /UPDATE /R). The version, the choices, the
 *   data, the session host and the session are looked at. Then OLD over NEW: refused, and done
 *   when it is asked for with /DOWNGRADE.
 * app: OLD is installed and updates itself, as a user has it do it: it finds VERSION on an
 *   update server that hands out SITE (made by scripts/publish-update.mjs, signed with a key OLD
 *   was built with), fetches it, and the button "Update and restart" is pressed in its window.
 *
 * It installs and removes %USERPROFILE%\.ghostdev: only on a CI machine. No dependencies.
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const P = require('path');
const { connect: hostClient } = require('../../host/examples/client');
const ws = require('../../../server/modules/relay/ws');

const [mode, OLD, NEW, VERSION, SITE] = process.argv.slice(2);
if (!process.env.CI || process.platform !== 'win32') { console.error('only on a CI machine with Windows: this removes the ghostdev of the user who runs it'); process.exit(2); }
if (!VERSION || (mode === 'app' && !SITE)) { console.error('usage: node windows-update.js installer|app OLD.exe NEW.exe VERSION [SITE]'); process.exit(2); }

const dir = P.join(process.env.LOCALAPPDATA, 'ghostdev');
const state = P.join(os.homedir(), '.ghostdev');
const UNINSTALL = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ghostdev';
const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (what) => console.log(`ok   ${what}`);
const equal = (what, got, wanted) => { if (got !== wanted) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`); };
async function until(what, check, ms = 90000) {
  let last = null;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    try { const value = await check(); if (value) return value; } catch (e) { last = e; }
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

const powershell = (command) => {
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', env: { ...process.env, SMOKE_DIR: `${dir}\\` } });
  if (run.status !== 0) throw new Error(`powershell: ${run.stderr}`);
  return run.stdout.trim();
};
function value(key, name) {
  const run = spawnSync('reg.exe', ['query', key, '/v', name], { encoding: 'utf8' });
  const found = run.status === 0 && new RegExp(`^\\s+${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, 'm').exec(run.stdout);
  return found ? found[1] : null;
}
const listed = () => value(UNINSTALL, 'DisplayVersion');
// What runs from the install folder: [{ name, id }].
const running = () => powershell("Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($env:SMOKE_DIR, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { \"$($_.Name) $($_.Id)\" }")
  .split(/\r?\n/).filter(Boolean).map((line) => ({ name: line.slice(0, line.lastIndexOf(' ')), id: Number(line.slice(line.lastIndexOf(' ') + 1)) }));
const app = () => running().find((p) => p.name === 'ghostdev');

// The exit code of an installer. The programs it starts must not hold this one open: no pipes.
const setup = (file, ...args) => new Promise((done, broken) => {
  console.log(`     ${P.basename(file)} ${args.join(' ')}`);
  const child = spawn(file, args, { stdio: 'ignore' });
  const late = setTimeout(() => broken(new Error(`${P.basename(file)} did not end`)), 240000);
  child.on('error', broken).on('exit', (code) => { clearTimeout(late); done(code); });
});

const healthy = (port) => new Promise((resolve) => {
  http.get({ host: '127.0.0.1', port, path: '/api/healthz', agent: false, timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode === 200); }).on('error', () => resolve(false)).on('timeout', function late() { this.destroy(); });
});
const port = () => Number(fs.readFileSync(P.join(state, 'desktop-port'), 'utf8').trim());
const hostPid = () => JSON.parse(fs.readFileSync(P.join(state, 'host.json'), 'utf8')).pid;
const stackUp = () => until('ghostdev and its server', async () => app() && await healthy(port()));

function start(env = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GHOSTDEV_')));
  spawn(P.join(dir, 'ghostdev.exe'), [], { env: { ...clean, ...env }, detached: true, stdio: 'ignore' }).unref();
  return stackUp();
}
async function withHost(fn) {
  const host = hostClient(state);
  try { await host.ready; return await fn(host); } finally { host.close(); }
}
const openSession = () => withHost((host) => host.call('create', { name: 'smoke-update', argv: ['cmd.exe', '/d', '/c', 'echo before-%GD_SMOKE%& ping -n 3000 127.0.0.1 >nul'], cwd: os.tmpdir(), env: { GD_SMOKE: 'ok' } }))
  .then(({ pane }) => pane);
async function sessionGoesOn(pane, pid) {
  equal('the session host', hostPid(), pid);
  await withHost(async (host) => {
    equal('the session', (await host.call('has', { name: 'smoke-update' })).exists, true);
    const screen = (await host.call('capture', { panes: [pane] })).screens[pane] || '';
    if (!screen.includes('before-ok')) throw new Error(`the screen of the session is not what it was: ${JSON.stringify(screen)}`);
    if (!((await host.call('tree'))['smoke-update'] || []).length) throw new Error('nothing runs in the session any more');
  });
  ok('the session host is the same one, and what ran in its session runs');
}

const shortcut = P.join(os.homedir(), 'Desktop', 'ghostdev.lnk');
const RUN_VALUE = `"${dir}\\ghostdev.exe" --background`;
function choices() {
  fs.rmSync(shortcut, { force: true });
  spawnSync('reg.exe', ['add', RUN, '/v', 'ghostdev', '/t', 'REG_SZ', '/d', RUN_VALUE, '/f']);
  equal('the Run key, written', value(RUN, 'ghostdev'), RUN_VALUE);
  fs.writeFileSync(P.join(state, 'kept.txt'), 'the user\'s');
}
function choicesKept() {
  equal('a desktop shortcut the user had removed', fs.existsSync(shortcut), false);
  equal('start with Windows', value(RUN, 'ghostdev'), RUN_VALUE);
  equal('a file in the state folder', fs.readFileSync(P.join(state, 'kept.txt'), 'utf8'), 'the user\'s');
  ok('the choices and the data are as they were');
}
function isVersion(version) {
  equal('the version Windows lists', listed(), version);
  const program = powershell("(Get-Item (Join-Path $env:SMOKE_DIR 'ghostdev.exe')).VersionInfo.ProductVersion");
  if (program !== version) throw new Error(`ghostdev.exe says it is ${program}, not ${version}`);
  ok(`Windows and the program say ${version}`);
}

async function clean() {
  if (fs.existsSync(P.join(dir, 'uninstall.exe'))) await setup(P.join(dir, 'uninstall.exe'), '/S');
  await until('the uninstaller', () => !fs.existsSync(P.join(dir, 'ghostdev.exe')) && !running().length);
  spawnSync('reg.exe', ['delete', RUN, '/v', 'ghostdev', '/f']);
  fs.rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
async function begin(env) {
  await clean();
  equal('the exit code of the older installer', await setup(OLD, '/S'), 0);
  const before = listed();
  if (!before || before === VERSION) throw new Error(`the older installer has version ${before}`);
  await start(env);
  choices();
  const pid = hostPid(), pane = await openSession();
  await until('the first line of the session', () => withHost(async (host) => (await host.call('capture', { panes: [pane] })).screens[pane].includes('before-ok')));
  ok(`${before} runs, with a session (host ${pid})`);
  return { before, pid, pane };
}

async function installer() {
  const { before, pid, pane } = await begin({ GHOSTDEV_UPDATE_URL: 'off' });
  const old = app().id;
  equal('the exit code of the newer installer', await setup(NEW, '/P', '/UPDATE', '/R'), 0);
  await until('the new ghostdev', () => app() && app().id !== old);
  await stackUp();
  isVersion(VERSION);
  choicesKept();
  await sessionGoesOn(pane, pid);

  equal('an older version over a newer one', await setup(OLD, '/S'), 3);
  isVersion(VERSION);
  equal('the same, asked for', await setup(OLD, '/S', '/DOWNGRADE'), 0);
  isVersion(before);
  await sessionGoesOn(pane, pid);
}

// The update server: the folder, and nothing else.
const serve = () => new Promise((done) => {
  const server = http.createServer((req, res) => {
    const file = P.join(SITE, P.normalize(decodeURIComponent(req.url.split('?')[0])));
    console.log(`     asked: ${req.url}`);
    if (!file.startsWith(P.resolve(SITE)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Length': fs.statSync(file).size });
    fs.createReadStream(file).pipe(res);
  });
  server.listen(0, '127.0.0.1', () => done(server));
});

// The page in the window of ghostdev, through WebView2's debugging port.
async function page(debugPort) {
  const target = await until('the interface in the window', async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
    return list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
  });
  const conn = await ws.connect(target.webSocketDebuggerUrl, { maxMessage: 16 << 20 });
  const waiting = new Map();
  let id = 0;
  conn.on('message', (data) => { const m = JSON.parse(data.toString()); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } });
  return {
    async run(expression) {
      const answer = await new Promise((r) => { waiting.set(++id, r); conn.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
      if (answer.error || answer.result.exceptionDetails) throw new Error(JSON.stringify(answer.error || answer.result.exceptionDetails));
      return answer.result.result.value;
    },
    close: () => conn.close()
  };
}

async function itself() {
  const server = await serve();
  const debugPort = 9333;
  const { pid, pane } = await begin({ GHOSTDEV_UPDATE_URL: `http://127.0.0.1:${server.address().port}`, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}` });
  const window = await page(debugPort);
  const ask = (method, path, body) => window.run(`fetch('/api${path}', { method: '${method}', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: ${body ? `'${JSON.stringify(body)}'` : 'undefined'} }).then((r) => r.json())`);
  await ask('POST', '/setup', { done: true });
  await ask('POST', '/desktop/update', { channel: /-/.test(VERSION) ? 'preview' : 'stable' });
  await ask('POST', '/desktop/update/check', {});
  const ready = await until('the update to be fetched and checked', async () => {
    const now = await ask('GET', '/desktop/update');
    if (now.error || now.update?.failure || now.update?.byHand) console.log(`     ${JSON.stringify({ error: now.error, failure: now.update?.failure, byHand: now.update?.byHand })}`);
    return now.update?.ready && now;
  });
  equal('the version that is ready', ready.update.version, VERSION);
  ok('found, fetched, and its signature accepted by the server');

  const old = app().id;
  await window.run(`new Promise((done) => { const press = () => { const ask = document.querySelector('dialog.small[open] .btn.primary'), act = document.querySelector('#update-act');
    if (ask) { ask.click(); done(true); } else { if (act?.checkVisibility()) act.click(); else document.querySelector('#update-chip')?.click(); setTimeout(press, 500); } }; press(); })`);
  window.close();
  ok('"Update and restart" pressed, and confirmed');
  await until('the new ghostdev', () => listed() === VERSION && app() && app().id !== old, 240000);
  await stackUp();
  isVersion(VERSION);
  choicesKept();
  await sessionGoesOn(pane, pid);
  // The new one knows that it is new; there is nothing about an attempt that failed.
  await until('what is new, noted', () => JSON.parse(fs.readFileSync(P.join(state, 'state.json'), 'utf8')).data['mod:desktop:update']?.news?.version === VERSION);
  equal('a note about an attempt', fs.existsSync(P.join(state, 'updates', 'attempt.json')), false);
  ok('the new version says what is new');
  server.close();
}

(async () => {
  let code = 0;
  try { await (mode === 'app' ? itself() : installer()); } catch (e) {
    code = 1;
    console.log(`::error::${e.message}`);
    console.log(`running: ${JSON.stringify((() => { try { return running(); } catch (x) { return x.message; } })())}`);
    console.log(`in the folder: ${fs.existsSync(dir) ? fs.readdirSync(dir).join(', ') : 'nothing'}`);
    for (const name of ['logs/server.log', 'logs/host.log', 'updates/attempt.json', 'updates/ready.json']) try { console.log(`---- end of ${name} ----\n${fs.readFileSync(P.join(state, name), 'utf8').slice(-4000)}`); } catch (x) { /* it is not there */ }
  }
  try { await clean(); } catch (e) { console.log(`not cleaned up: ${e.message}`); }
  process.exit(code);
})();
