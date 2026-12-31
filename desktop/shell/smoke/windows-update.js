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
 *   Unlike a user's, this OLD is elevated, as everything a runner starts is, and the click is a
 *   script's, through the debugging port of the window (window.js).
 *
 * It installs and removes %USERPROFILE%\.ghostdev: only on a CI machine. No dependencies.
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const P = require('path');
const { connect: hostClient } = require('../../host/examples/client');
const { openPage, knowsSession, pressUpdate } = require('./window');

const [mode, OLD, NEW, VERSION, SITE] = process.argv.slice(2);
if (!process.env.CI || process.platform !== 'win32') { console.error('only on a CI machine with Windows: this removes the ghostdev of the user who runs it'); process.exit(2); }
if (!VERSION || (mode === 'app' && !SITE)) { console.error('usage: node windows-update.js installer|app OLD.exe NEW.exe VERSION [SITE]'); process.exit(2); }

const dir = P.join(process.env.LOCALAPPDATA, 'ghostdev');
const state = P.join(os.homedir(), '.ghostdev');
// What a failure leaves for whoever looks into it: artifact windows-update-logs.
const LOGS = P.join(process.env.RUNNER_TEMP || os.tmpdir(), 'update-logs', mode);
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
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', env: { ...process.env, SMOKE_DIR: `${dir}\\`, SMOKE_LOGS: LOGS } });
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
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GHOSTDEV|WEBVIEW2)_/i.test(name)));
  const log = fs.openSync(P.join(LOGS, 'app.log'), 'a');
  spawn(P.join(dir, 'ghostdev.exe'), [], { env: { ...clean, ...env }, detached: true, stdio: ['ignore', log, log] }).unref();
  fs.closeSync(log);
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
  // A browser process of the window before would be used again, with the arguments it was started with.
  powershell("$mine = { @(Get-CimInstance Win32_Process -Filter \"Name = 'msedgewebview2.exe'\" | Where-Object { $_.CommandLine -like '*dev.ghostdev.desktop*' }) }; for ($i = 0; $i -lt 40 -and @(& $mine).Count; $i++) { Start-Sleep -Milliseconds 250 }; & $mine | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; exit 0");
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

// The debugging port of WebView2. A runner's programs are elevated, and WebView2 takes no
// WEBVIEW2_* variable and nothing of HKCU for an elevated program, only what an administrator wrote
// for the whole machine; and that only when the variable is not there.
// https://learn.microsoft.com/microsoft-edge/webview2/concepts/security (elevated host apps)
const BROWSER_ARGUMENTS = 'HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments';
const DEBUG_PORT = 9333;
function openDebugPort() {
  const flag = `--remote-debugging-port=${DEBUG_PORT}`;
  const run = spawnSync('reg.exe', ['add', BROWSER_ARGUMENTS, '/v', 'ghostdev.exe', '/t', 'REG_SZ', '/d', flag, '/f'], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`cannot give WebView2 its debugging port: ${run.stderr}`);
  equal('the debugging port of WebView2, written', value(BROWSER_ARGUMENTS, 'ghostdev.exe'), flag);
}
const closeDebugPort = () => spawnSync('reg.exe', ['delete', BROWSER_ARGUMENTS, '/v', 'ghostdev.exe', '/f']);

async function itself() {
  const server = await serve();
  openDebugPort();
  const { pid, pane } = await begin({ GHOSTDEV_UPDATE_URL: `http://127.0.0.1:${server.address().port}` });
  const window = await openPage(DEBUG_PORT);
  ok('the interface is in the window');
  const { ask } = window;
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
  await knowsSession(window, 'smoke-update');
  await pressUpdate(window);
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

// What the machine looks like when something did not come.
function diagnose() {
  const look = {
    'this program': "whoami /groups | Select-String 'Mandatory Label'",
    'processes': "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(ghostdev|ghostdev-host|node|msedgewebview2|older-setup|uninstall)|setup' } | ForEach-Object { \"$($_.ProcessId) of $($_.ParentProcessId) $($_.Name): $($_.CommandLine)\" }",
    'listening': "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -in '127.0.0.1', '::1', '0.0.0.0', '::' } | Sort-Object LocalPort | ForEach-Object { \"$($_.LocalAddress) $($_.LocalPort) of $($_.OwningProcess)\" }",
    'WebView2': "Get-ItemProperty 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue | ForEach-Object { $_.pv }; Get-ItemProperty 'HKLM:\\Software\\Policies\\Microsoft\\Edge\\WebView2\\*' -ErrorAction SilentlyContinue | Out-String",
    'picture': "Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $b = New-Object System.Drawing.Bitmap $s.Width, $s.Height; $g = [System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(0, 0, 0, 0, $b.Size); $b.Save((Join-Path $env:SMOKE_LOGS 'screen.png')); 'screen.png'"
  };
  for (const [name, command] of Object.entries(look)) {
    let said;
    try { said = powershell(`${command}; exit 0`); } catch (e) { said = e.message; }
    console.log(`---- ${name} ----\n${said.slice(0, 12000)}`);
    try { fs.writeFileSync(P.join(LOGS, `${name}.txt`), said); } catch (e) { /* it was printed */ }
  }
  console.log(`in the folder: ${fs.existsSync(dir) ? fs.readdirSync(dir).join(', ') : 'nothing'}`);
  const files = { 'app.log': P.join(LOGS, 'app.log') };
  for (const name of ['logs/server.log', 'logs/host.log', 'updates/attempt.json', 'updates/ready.json']) files[name] = P.join(state, name);
  for (const [name, file] of Object.entries(files)) {
    try {
      console.log(`---- end of ${name} ----\n${fs.readFileSync(file, 'utf8').slice(-4000)}`);
      if (!file.startsWith(LOGS)) fs.copyFileSync(file, P.join(LOGS, P.basename(file)));
    } catch (e) { /* it is not there */ }
  }
}

(async () => {
  let code = 0;
  fs.mkdirSync(LOGS, { recursive: true });
  try { await (mode === 'app' ? itself() : installer()); } catch (e) {
    code = 1;
    console.log(`::error::${e.message.replace(/\r?\n/g, ' ')}`);
    diagnose();
  }
  closeDebugPort();
  try { await clean(); } catch (e) { console.log(`not cleaned up: ${e.message}`); }
  process.exit(code);
})();
