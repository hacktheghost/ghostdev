#!/usr/bin/env node
'use strict';
/*
 * Test support (no tests here): a stand-in for `ssh` and `ssh-keyscan`. The "other machine" is a
 * folder, FAKE_SSH_DIR: its home, its tmux and its host key. A command runs on this computer
 * under that home, and -L forwards a port with a small server. It takes the options
 * modules/machines/ssh.js passes and refuses any other, says what OpenSSH 10 says where
 * ghostdev reads it, and checks host keys against FAKE_SSH_DIR/known_hosts, never ~/.ssh.
 *
 *   mode.json   { down, noAuth, noNode, noTmux, denyForward, jump, hash, key }: what goes wrong
 *   log         one JSON line per call: { name, args, pid }
 *
 * This is not SSH: no network, no encryption, no key exchange. What it cannot show is in
 * docs/machines.md.
 *
 *   setup(dir, bin)     the folder, and `ssh` and `ssh-keyscan` in bin
 *   cleanup(dir)        ends what the "machine" left running; also `fake-ssh.js --cleanup DIR`
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const P = require('path');
const { spawn, execFileSync } = require('child_process');

const read = (file, otherwise) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return otherwise; } };
// What the machine has: enough for ghostdev, and no agent CLI of this computer.
const TOOLS = ['sh', 'bash', 'cat', 'dirname', 'basename', 'ls', 'mkdir', 'rm', 'stty', 'tty', 'script', 'tmux', 'node', 'git', 'ps', 'env', 'sleep', 'id', 'uname', 'clear', 'printf', 'grep', 'sed', 'true', 'pwd'];
const keyOf = (n) => { const type = Buffer.from('ssh-ed25519'); const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; }; return Buffer.concat([u32(11), type, u32(32), crypto.createHash('sha256').update(String(n)).digest()]).toString('base64'); };

function setup(dir, bin) {
  for (const d of ['home', 'tmux', 'tools', 'no-node', 'no-tmux', 'agents', 'home/.ghostdev/remote']) fs.mkdirSync(P.join(dir, d), { recursive: true, mode: 0o700 });
  for (const tool of TOOLS) {
    const path = (process.env.PATH || '').split(':').map((d) => P.join(d, tool)).find((f) => fs.existsSync(f));
    if (!path) continue;
    fs.symlinkSync(path, P.join(dir, 'tools', tool));
    if (tool !== 'node') fs.symlinkSync(path, P.join(dir, 'no-node', tool));
    if (tool !== 'tmux') fs.symlinkSync(path, P.join(dir, 'no-tmux', tool));
  }
  fs.writeFileSync(P.join(dir, 'home', '.gitconfig'), '[user]\nname = Test User\nemail = test@example.com\n[init]\ndefaultBranch = main\n');
  // Nothing of the copy asks a registry, a login shell or a real CLI.
  fs.writeFileSync(P.join(dir, 'home', '.ghostdev', 'remote', 'env'), `GHOSTDEV_NODE_LABEL=closet\nGHOSTDEV_AGENT_UPDATES=off\nGHOSTDEV_LOGIN_PATH=false\nGHOSTDEV_AGENT_MODELS=off\nGHOSTDEV_AGENT_PATH=${P.join(dir, 'agents')}\nGHOSTDEV_ANTIGRAVITY_USAGE=off\nGHOSTDEV_CODEX_USAGE=off\nGHOSTDEV_QWEN_USAGE=log\n`);
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['ssh', 'ssh-keyscan']) fs.symlinkSync(__filename, P.join(bin, name));
}
function cleanup(dir) {
  const { pid } = read(P.join(dir, 'home', '.ghostdev', 'remote', 'server.json'), {});
  let command = '';
  try { command = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }); } catch (e) { /* gone */ }
  if (command.includes(P.join(dir, 'home'))) try { process.kill(pid, 'SIGKILL'); } catch (e) { /* gone */ }
  for (const folder of fs.readdirSync(P.join(dir, 'tmux'))) for (const socket of fs.readdirSync(P.join(dir, 'tmux', folder))) {
    try { execFileSync('tmux', ['-S', P.join(dir, 'tmux', folder, socket), 'kill-server'], { stdio: 'ignore' }); } catch (e) { /* none */ }
  }
}

function main(name, args) {
  const dir = process.env.FAKE_SSH_DIR;
  const mode = read(P.join(dir, 'mode.json'), {});
  fs.appendFileSync(P.join(dir, 'log'), JSON.stringify({ name, args, pid: process.pid }) + '\n');
  const die = (message, code = 255) => { process.stderr.write(`${message}\r\n`); process.exitCode = code; };
  const key = keyOf(mode.key || 1);

  const takes = name === 'ssh' ? 'oLpl' : 'Tpt', flags = name === 'ssh' ? 'TaxG' : '';
  const given = { o: {} };
  let i = 0;
  for (; i < args.length && args[i] !== '--'; i++) {
    const letter = args[i].slice(1);
    if (args[i][0] !== '-' || letter.length !== 1 || !(takes + flags).includes(letter)) return die(`stand-in ${name}: unknown argument ${args[i]}`, 254);
    if (flags.includes(letter)) given[letter] = true;
    else if (letter === 'o') { const [k, v] = args[++i].split('='); given.o[k] = v; } else given[letter] = args[++i];
  }
  const [host, ...command] = args.slice(i + 1);
  if (args[i] !== '--' || !host || host.startsWith('-')) return die(`stand-in ${name}: no "--" and host`, 254);
  const port = Number(given.p) || 22;
  const known = port === 22 ? host : `[${host}]:${port}`;

  if (name === 'ssh-keyscan') { if (!mode.down) process.stdout.write(`# ${host}:${port} SSH-2.0-StandIn\n${known} ssh-ed25519 ${key}\n`); return undefined; }
  if (given.G) { process.stdout.write(`user ${given.l || 'dev'}\nhostname ${host}\nport ${port}\nhashknownhosts ${mode.hash ? 'yes' : 'no'}\n${mode.jump ? 'proxyjump bastion\n' : ''}userknownhostsfile ${P.join(dir, 'known_hosts')} ${P.join(dir, 'known_hosts2')}\n`); return undefined; }

  if (given.o.BatchMode !== 'yes' || given.o.StrictHostKeyChecking !== 'yes') return die('stand-in ssh: it would ask', 254);
  if (host === 'nowhere') return die(`ssh: Could not resolve hostname ${host}: Name or service not known`);
  if (mode.down) return die(`ssh: connect to host ${host} port ${port}: Connection refused`);
  const lines = (fs.existsSync(P.join(dir, 'known_hosts')) ? fs.readFileSync(P.join(dir, 'known_hosts'), 'utf8') : '').split('\n').map((l) => l.split(' '));
  const mine = lines.filter(([n]) => { const [, , salt, sum] = String(n).split('|'); return sum ? crypto.createHmac('sha1', Buffer.from(salt, 'base64')).update(known).digest('base64') === sum : n === known; });
  if (!mine.length) return die(`No ED25519 host key is known for ${known} and you have requested strict checking.\r\nHost key verification failed.`);
  if (!mine.some((l) => l[2] === key)) return die(`@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\nHost key for ${known} has changed and you have requested strict checking.\r\nHost key verification failed.`);
  if (mode.noAuth) return die(`${given.l || 'dev'}@${host}: Permission denied (publickey,password).`);

  const run = () => {
    const home = P.join(dir, 'home');
    const env = { HOME: home, USER: 'dev', LOGNAME: 'dev', SHELL: '/bin/sh', LANG: 'C.UTF-8', TMUX_TMPDIR: P.join(dir, 'tmux'), PATH: P.join(dir, mode.noNode ? 'no-node' : mode.noTmux ? 'no-tmux' : 'tools'), SSH_CONNECTION: '192.0.2.1 5000 192.0.2.2 22' };
    // Folders of this computer the command looks in by itself.
    const text = command.join(' ').replace(/\/(usr\/local|opt\/homebrew)\/bin/g, '/nonexistent');
    // As sshd does: one line for the login shell.
    const child = spawn('/bin/sh', ['-c', text], { cwd: home, env, stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.on('error', () => {});
    process.stdin.pipe(child.stdin);
    child.on('exit', (code) => process.exit(code === null ? 255 : code));
  };
  if (!given.L) return run();
  const m = /^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/.exec(given.L);
  if (!m) return die('stand-in ssh: a forward that is not from loopback to loopback', 254);
  const server = net.createServer((a) => {
    if (mode.denyForward) { a.destroy(); return; }
    const b = net.connect(Number(m[2]), '127.0.0.1');
    for (const [x, y] of [[a, b], [b, a]]) x.on('error', () => y.destroy()).on('close', () => y.destroy());
    a.pipe(b).pipe(a);
  });
  server.on('error', () => { die(`bind [127.0.0.1]:${m[1]}: Address already in use\r\nCould not request local forwarding.`); process.exit(255); });
  server.listen(Number(m[1]), '127.0.0.1', run);
  return undefined;
}

module.exports = { setup, cleanup };
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--cleanup') cleanup(args[1]);
  else if (args[0] === '--setup') setup(args[1], args[2]);
  else if (/^ssh(-keyscan)?$/.test(P.basename(process.argv[1]))) main(P.basename(process.argv[1]), args); // not when `node --test` runs this folder
}
