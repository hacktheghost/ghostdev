'use strict';
/*
 * Runs on a machine added by SSH, from ~/.ghostdev/remote/app, started by home's ssh:
 *
 *   node ssh-remote.js up     reads one line of JSON, { uid, name, hash, port }: who may come in,
 *                             by the SHA-256 of their key. Starts the server of this copy if it
 *                             does not run, says where it listens, and stays until its input
 *                             ends, which is when home or the network goes away.
 *
 * The server does not end with it: it is a process of its own, and so is tmux. It listens on
 * loopback, with the gateway's one-time key made up here and forgotten, so other users of this
 * machine who find the port are let into nothing; only keys in state/machines/ssh/ open /peer.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const P = require('path');
const { spawn, spawnSync } = require('child_process');

const APP = P.resolve(__dirname, '..', '..', '..');
const ROOT = P.dirname(APP);
const STATE = P.join(ROOT, 'state'), RECORD = P.join(ROOT, 'server.json'), LOG = P.join(ROOT, 'server.log'), LOCK = P.join(ROOT, 'lock');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const say = (what, data) => process.stdout.write(`gd1 ${what} ${JSON.stringify(data)}\n`);
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; } };
const json = (text) => { try { return JSON.parse(text); } catch (e) { return null; } };
function write(file, data) {
  fs.mkdirSync(P.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The server of this folder, and not whatever got its number after a reboot.
function ours(pid) {
  if (!Number.isInteger(pid) || pid < 2) return false;
  try { process.kill(pid, 0); } catch (e) { return false; }
  const command = read(`/proc/${pid}/cmdline`).replace(/\0/g, ' ') || String(spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '');
  return command.includes(P.join(APP, 'server', 'index.js'));
}
const healthy = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/api/healthz', timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on('timeout', () => req.destroy()).on('error', () => resolve(false));
});
const free = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.on('error', () => resolve(0));
  s.listen(port, '127.0.0.1', () => { const got = s.address().port; s.close(() => resolve(got)); });
});

async function stop(pid) {
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 80 && ours(pid); i++) await sleep(100);
  if (ours(pid)) { process.kill(pid, 'SIGKILL'); await sleep(200); }
}

// Settings for this copy, if the user there wants any: lines GHOSTDEV_...=value in remote/env
// (.env.example has the names). What start() sets itself stays as it is.
function settings() {
  return Object.fromEntries(read(P.join(ROOT, 'env')).split('\n').map((l) => /^(GHOSTDEV_[A-Z0-9_]+)=(.*)$/.exec(l.trim())).filter(Boolean).map((m) => [m[1], m[2]]));
}

async function start(app, wanted) {
  const env = settings();
  for (const [name, value] of Object.entries(process.env)) if (!/^(GHOSTDEV_|SSH_|TMUX)/.test(name) || name === 'TMUX_TMPDIR') env[name] = value;
  const home = env.HOME || os.homedir();
  const own = ['.tmux.conf', '.config/tmux/tmux.conf'].some((f) => fs.existsSync(P.join(home, f)));
  const conf = P.join(APP, 'config', 'tmux.conf');
  for (let tries = 0; tries < 3; tries++) {
    const port = (tries === 0 && await free(wanted)) || await free(0);
    const log = fs.openSync(LOG, 'w', 0o600);
    const child = spawn(process.execPath, [P.join(APP, 'server', 'index.js')], { cwd: home, detached: true, stdio: ['ignore', log, log], env: Object.assign(env, {
      HOME: home, GHOSTDEV_STATE_DIR: STATE, GHOSTDEV_STATS_BIND: '127.0.0.1', GHOSTDEV_STATS_PORT: String(port), GHOSTDEV_WEB_ROOT: P.join(APP, 'web'),
      GHOSTDEV_ENTER_KEY: crypto.randomBytes(32).toString('base64url'), GHOSTDEV_SSH_KEYS: P.join(STATE, 'machines', 'ssh'),
      GHOSTDEV_PUSH: 'false', GHOSTDEV_SHOW_PUBLIC_IP: 'false', ...(!own && fs.existsSync(conf) ? { GHOSTDEV_TMUX_CONF: conf } : {}) }) });
    fs.closeSync(log);
    let ended = false;
    child.on('exit', () => { ended = true; }).on('error', () => { ended = true; });
    child.unref();
    // It says so itself once it listens: another program on that port would answer a request too.
    for (let i = 0; i < 300 && !ended; i++) {
      if (read(LOG).includes(` on 127.0.0.1:${port} `)) { write(RECORD, { pid: child.pid, port, app }); return port; }
      await sleep(100);
    }
    if (!ended) { child.kill('SIGKILL'); break; }
  }
  throw new Error(read(LOG).trim().split('\n').pop() || 'the server does not start');
}

// Two homes at once would start two servers over one state.
async function locked(work) {
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(LOCK, { mode: 0o700 }); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch (e2) { continue; }
      if (age > 90000) { fs.rmSync(LOCK, { recursive: true, force: true }); continue; }
      if (i > 600) throw new Error('another start does not end');
      await sleep(100);
    }
  }
  try { return await work(); } finally { fs.rmSync(LOCK, { recursive: true, force: true }); }
}

async function up({ uid, name, hash, port }) {
  if (!/^[\w-]{16,64}$/.test(uid) || !/^[0-9a-f]{64}$/.test(hash) || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('not an order of a ghostdev');
  const [app, version = ''] = read(P.join(APP, 'ready')).trim().split(' ');
  return locked(async () => {
    const key = P.join(STATE, 'machines', 'ssh', `${uid}.json`);
    const known = json(read(key));
    if (!known || known.hash !== hash) write(key, { uid, name: String(name || '').slice(0, 40), hash });
    const running = json(read(RECORD)) || {};
    if (ours(running.pid)) {
      if (running.app === app && await healthy(running.port)) return { port: running.port, version };
      await stop(running.pid); // of an older copy, or stuck; tmux keeps the sessions
    }
    return { port: await start(app, port), version };
  });
}

if (require.main === module) {
  let text = '', asked = false;
  const leave = () => process.exit(0);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (asked) return;
    text += chunk;
    const end = text.indexOf('\n');
    if (end < 0) return;
    asked = true;
    up(json(text.slice(0, end)) || {}).then((data) => say('up', data), (e) => { say('failed', { message: String(e.message).slice(0, 300) }); leave(); });
  });
  process.stdin.on('end', leave).on('error', leave);
  process.stdout.on('error', leave);
}
