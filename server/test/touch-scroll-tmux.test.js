'use strict';
// Touch scrolling under tmux: the bindings of config/tmux.conf against the wheel reports the page
// sends (web/js/terminal/scroll-target.js). The client is a tmux in a pane of a second tmux, so
// that the reports arrive as they do from a terminal. Both servers have a private socket.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { execFileSync } = require('child_process');
const { createTmux } = require('../lib/tmux');
const { noTmux } = require('./helpers/platform');

const CONF = P.join(__dirname, '../../config/tmux.conf');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = (button, n = 1, col = 10, row = 5) => `\x1b[<${button};${col};${row}M`.repeat(n);

// The page's side: the lines a program is told to move by, from the page's own module.
const target = () => import('data:text/javascript,' + encodeURIComponent(
  fs.readFileSync(P.join(__dirname, '../../web/js/terminal/scroll-target.js'), 'utf8')));

async function start(t, { conf = fs.readFileSync(CONF, 'utf8'), command = 'seq 1 500; exec cat' } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdtouch-')));
  const env = Object.assign({}, process.env, { TMUX_TMPDIR: tmp, HOME: tmp, TERM: 'xterm-256color', LANG: 'C.UTF-8' });
  for (const name of ['TMUX', 'TMUX_PANE', 'GHOSTDEV_TMUX_SOCKET', 'GHOSTDEV_SHELL', 'ENV', 'BASH_ENV', 'PROMPT_COMMAND']) delete env[name];
  fs.writeFileSync(P.join(tmp, '.tmux.conf'), conf);
  const run = (socket, args) => execFileSync('tmux', ['-L', socket, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const inner = (...args) => run('inner', args);
  const outer = (...args) => run('outer', ['-f', '/dev/null', ...args]);
  t.after(() => {
    for (const kill of [outer, inner]) try { kill('kill-server'); } catch (e) { /* none */ }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const backend = createTmux({ canLaunch: true, env: Object.assign({}, env, { GHOSTDEV_TMUX_SOCKET: 'inner' }) });
  const none = await backend.touchScroll();
  backend.touchScroll.invalidate();
  inner('new-session', '-d', '-s', 'one', '-x', '80', '-y', '24', 'sh', '-c', command);
  outer('new-session', '-d', '-s', 'client', '-x', '80', '-y', '24', 'env', '-u', 'TMUX', 'tmux', '-L', 'inner', 'attach', '-t', '=one');
  const state = () => {
    const [mode, position] = inner('display-message', '-p', '-t', '=one:', '#{pane_in_mode}|#{scroll_position}').trim().split('|');
    return { copyMode: mode === '1', position: Number(position) || 0 };
  };
  const settle = async (check, what) => {
    for (const end = Date.now() + 8000; ; await sleep(30)) {
      const value = check();
      if (value) return value;
      if (Date.now() > end) throw new Error('never happened: ' + what);
    }
  };
  await settle(() => inner('list-clients').trim(), 'a client attaches');
  await sleep(300);
  return {
    tmp, backend, inner, state, settle, none,
    type: async (data) => { outer('send-keys', '-t', 'client', '-l', data); await sleep(250); },
    screen: () => inner('capture-pane', '-p', '-t', '=one:').split('\n'),
  };
}

test('one report of a finger drag scrolls exactly one line of the history', { skip: noTmux }, async (t) => {
  const s = await start(t);
  assert.strictEqual(s.none, false, 'no server: no bindings, and none is started to find out');
  assert.strictEqual(await s.backend.touchScroll(), true);
  const { LINE_UP, LINE_DOWN, TO_END } = await target();
  await s.type(report(LINE_UP));
  assert.deepStrictEqual(s.state(), { copyMode: true, position: 1 }, 'the first one opens copy mode and counts');
  for (const n of [1, 2, 7, 40]) {
    const before = s.state().position;
    await s.type(report(LINE_UP, n));
    assert.strictEqual(s.state().position - before, n);
  }
  await s.type(report(LINE_DOWN, 21));
  assert.strictEqual(s.state().position, 1 + 50 - 21);
  await s.type(report(LINE_DOWN, 30));
  assert.strictEqual(s.state().copyMode, false, 'the end of the history leaves copy mode');
  await s.type(report(LINE_DOWN, 3));
  assert.strictEqual(s.state().copyMode, false);

  await s.type(report(LINE_UP, 100));
  assert.strictEqual(s.state().position, 100);
  await s.type(report(TO_END));
  assert.deepStrictEqual(s.state(), { copyMode: false, position: 0 }, 'back to the latest output in one report');
  await s.type(report(TO_END));
  await s.type('typed\r');
  assert.ok(s.screen().includes('typed'), 'typing reaches the program again, and nothing else did');
  assert.ok(!s.screen().some((line) => /64;|65;|\^\[/.test(line)), 'no report leaked to it as text');

  // tmux's own step, for the wheel of a mouse, is as it was.
  await s.type(report(64, 2));
  assert.strictEqual(s.state().position, 5);
});

test('the lines the page is asked for are the lines tmux scrolls, and its button leaves copy mode', { skip: noTmux }, async (t) => {
  const s = await start(t);
  const { createWheel } = await target();
  let sent = '';
  const wheel = createWheel({ fine: () => true, report: (button, n) => { sent += report(button, n); } });
  let total = 0;
  for (const lines of [10, 3, 20, -5]) {
    for (let i = 0; i < Math.abs(lines); i++) wheel.scroll(Math.sign(lines));
    await s.type(sent);
    sent = '';
    total += lines;
    assert.strictEqual(s.state().position, total, `after ${lines} lines`);
  }
  wheel.toEnd();
  await s.type(sent);
  assert.strictEqual(s.state().copyMode, false);
});

test('a program with the mouse gets plain wheel reports, one per three lines; less gets arrows', { skip: noTmux }, async (t) => {
  const program = `process.stdin.setRawMode(true); process.stdout.write('\\x1b[?1000h\\x1b[?1006hready');
    process.stdin.on('data', (d) => require('fs').appendFileSync('got', String(d)));`;
  const s = await start(t);
  const { createWheel } = await target();
  let sent = '';
  const wheel = createWheel({ fine: () => true, report: (button, n) => { sent += report(button, n); } });
  fs.writeFileSync(P.join(s.tmp, 'mouse.js'), program);
  s.inner('respawn-pane', '-k', '-c', s.tmp, '-t', '=one:', process.execPath, 'mouse.js');
  await s.settle(() => s.screen().some((l) => l.includes('ready')), 'the program starts');
  wheel.scroll(6);
  await s.type(sent);
  sent = '';
  wheel.scroll(-3);
  await s.type(sent);
  const got = () => { try { return fs.readFileSync(P.join(s.tmp, 'got'), 'utf8'); } catch (e) { return ''; } };
  assert.strictEqual(got(), report(64, 2) + report(65, 1));
  assert.strictEqual(s.state().copyMode, false);

  if (!['/usr/bin/less', '/bin/less'].some((f) => fs.existsSync(f))) return;
  fs.writeFileSync(P.join(s.tmp, 'lines'), Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n'));
  s.inner('respawn-pane', '-k', '-c', s.tmp, '-t', '=one:', 'less', 'lines');
  await s.settle(() => s.screen()[0] === 'line 1', 'less shows the file');
  sent = '';
  wheel.scroll(-9);
  await s.type(sent);
  await s.settle(() => s.screen()[0] === 'line 10', 'nine lines down');
});

test('a tmux without the bindings, or a terminal that is not tmux, is reported as such', { skip: noTmux }, async (t) => {
  const s = await start(t, { conf: 'set -g mouse on\n' });
  assert.strictEqual(await s.backend.touchScroll(), false);
  s.inner('source-file', CONF);
  s.backend.touchScroll.invalidate();
  assert.strictEqual(await s.backend.touchScroll(), true, 'a reload is enough');
  s.inner('unbind-key', '-T', 'copy-mode-vi', 'M-S-WheelUpPane');
  s.backend.touchScroll.invalidate();
  assert.strictEqual(await s.backend.touchScroll(), false);
  for (const [shell, expected] of [['bash -l', false], ['/usr/bin/tmux new -A -s', true]]) {
    s.inner('source-file', CONF);
    const other = createTmux({ canLaunch: true, env: Object.assign({}, process.env, { TMUX_TMPDIR: s.tmp, HOME: s.tmp, GHOSTDEV_TMUX_SOCKET: 'inner', GHOSTDEV_SHELL: shell }) });
    assert.strictEqual(await other.touchScroll(), expected, shell);
  }
});
