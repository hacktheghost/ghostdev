'use strict';
/*
 * A terminal without ttyd: tmux attached in a pty that `script` makes (util-linux; on every
 * Linux with a shell, and in macOS). For the server a machine added by SSH runs, where nothing
 * may be installed and nothing more may listen. It behaves like the connection to a ttyd
 * (modules/shared/attach-tty.js), for join() in modules/machines/shared.js.
 */
const { EventEmitter } = require('events');
const { spawn, execFile } = require('child_process');
const { cleanEnv } = require('../../lib/exec');
const { tmuxSocketArgs } = require('../../lib/config');

// `script` turns the end of its input into Ctrl-D, and that would close the shell of the session
// if this server were killed. So its input never ends: when ours does, or script itself, the
// whole group goes at once, and tmux only sees a client that hung up.
const HOLD = '{ cat; kill -KILL 0; } | { "$@"; kill -KILL 0; }';

const MAC = process.platform === 'darwin';
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const side = (value, fallback) => (Number.isInteger(value) && value >= 1 && value <= 1000 ? value : fallback);
function sizeOf(bytes) {
  let said = null;
  try { said = JSON.parse(bytes.toString('utf8')); } catch (e) { /* the usual size */ }
  return { columns: side(said && said.columns, 80), rows: side(said && said.rows, 24) };
}

class PtyConn extends EventEmitter {
  constructor(cfg, session) {
    super();
    this.cfg = cfg;
    this.session = session;
    this.closed = false;
    this.child = null;
    this.tty = '';
    this.held = false;
  }
  get socket() { return this.child ? this.child.stdin : new EventEmitter(); }
  get buffered() { return this.child ? this.child.stdin.writableLength : 0; }

  // The first message says the size, and the terminal starts with it.
  open({ columns, rows }) {
    const command = `tty; stty rows ${rows} cols ${columns}; exec tmux -u ${tmuxSocketArgs(this.cfg.tmuxSocket).map(quote).join(' ')} attach-session -t ${quote(`=${this.session}`)}`;
    const env = Object.assign(cleanEnv(this.cfg.env), { TERM: 'xterm-256color' });
    if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = 'C.UTF-8';
    const child = this.child = spawn('sh', ['-c', HOLD, 'sh', 'script', ...(MAC ? ['-q', '/dev/null', 'sh', '-c', command] : ['-qfc', command, '/dev/null'])], { detached: true, env: Object.assign(env, { SHELL: '/bin/sh' }), stdio: ['pipe', 'pipe', 'ignore'] });
    let first = Buffer.alloc(0);
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      if (!this.tty) { // the name of the pty, on a line before everything else
        first = Buffer.concat([first, chunk]);
        const end = first.indexOf(10);
        if (end < 0) return;
        this.tty = first.subarray(0, end).toString().trim();
        chunk = first.subarray(end + 1);
        if (this.wanted) this.resize(this.wanted);
      }
      if (chunk.length) this.emit('message', Buffer.concat([Buffer.from('0'), chunk]));
    });
    if (this.held) child.stdout.pause();
    child.on('error', () => this.end(1013, 'no terminal'));
    child.on('close', () => this.end(1000, ''));
  }
  resize(size) {
    if (!/^\/dev\/[\w/.]+$/.test(this.tty)) { this.wanted = size; return; }
    execFile('stty', [MAC ? '-f' : '-F', this.tty, 'rows', String(size.rows), 'cols', String(size.columns)], () => {});
  }

  send(data) {
    if (this.closed) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    if (!this.child) { this.open(sizeOf(bytes)); return; }
    if (bytes[0] === 0x30) this.child.stdin.write(bytes.subarray(1));
    else if (bytes[0] === 0x31) this.resize(sizeOf(bytes.subarray(1)));
    else if (bytes[0] === 0x32) this.pause();
    else if (bytes[0] === 0x33) this.resume();
  }
  pause() { this.held = true; if (this.child) this.child.stdout.pause(); }
  resume() { this.held = false; if (this.child) this.child.stdout.resume(); }
  ping() { setImmediate(() => this.emit('pong')); } // nothing between here and a child to go quiet
  end(code, reason) {
    if (this.closed) return;
    this.closed = true;
    if (this.child) {
      this.child.stdout.resume();
      try { process.kill(-this.child.pid, 'SIGKILL'); } catch (e) { /* gone by itself */ }
    }
    this.emit('close', code, reason);
  }
  close() { this.end(1000, ''); }
  destroy() { this.end(1006, ''); }
}

module.exports = { attachPty: (cfg, session) => new PtyConn(cfg, session) };
