'use strict';
// The terminal contract against tmux, each case on a tmux server of its own.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { execFileSync } = require('child_process');
const { createTmux } = require('../lib/tmux');
const { runContract } = require('./terminal-contract');
const { noTmux } = require('./helpers/platform');

function make() {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdtmux-')));
  // Its own HOME keeps the user's tmux.conf out; no history file, which bash would write there
  // while the directory is being removed.
  const env = Object.assign({}, process.env, { TMUX_TMPDIR: tmp, HOME: tmp, PS1: '$ ', HISTFILE: '/dev/null' });
  for (const name of ['TMUX', 'TMUX_PANE', 'GHOSTDEV_TMUX_SOCKET', 'ENV', 'BASH_ENV', 'PROMPT_COMMAND']) delete env[name];
  const backend = createTmux({ canLaunch: true, env });
  const tmux = (...args) => execFileSync('tmux', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return {
    backend,
    tmux,
    cleanup() {
      try { tmux('kill-server'); } catch (e) { /* none */ }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}

const SHELL = ['bash', '--norc', '-i'];
const bash = {
  argv: SHELL,
  arith: (a, b) => `$((${a}+${b}))`,
  echo: (text) => `echo ${text}`,
  sleep: (n) => `sleep ${n}`,
  setVar: (name, value) => `export ${name}=${value}`,
  printVar: (name) => `echo "${name}=$${name}."`
};

runContract('tmux', { make, shell: bash, supports: { copyMode: true, launch: false, firstEnv: false }, skip: noTmux });

// What tmux does where it differs from the contract's wording.

test('tmux: env is set on the session, for the windows opened later', { skip: noTmux }, async (t) => {
  const { backend, tmux, cleanup } = make();
  t.after(cleanup);
  await backend.newSession('one', SHELL, { cwd: os.tmpdir(), env: { GD_T: 'x', GD_END: 'semi;' } });
  assert.strictEqual(tmux('show-environment', '-t', '=one:', 'GD_T').trim(), 'GD_T=x');
  assert.strictEqual(tmux('show-environment', '-t', '=one:', 'GD_END').trim(), 'GD_END=semi;');
});

test('tmux: nothing is sent to a pane the user is scrolling, and send leaves copy mode', { skip: noTmux }, async (t) => {
  const { backend, tmux, cleanup } = make();
  t.after(cleanup);
  const pane = await backend.newSession('one', SHELL, { cwd: os.tmpdir() });
  tmux('copy-mode', '-t', pane);
  assert.strictEqual(await backend.typeInto(pane, 'echo no'), false);
  await backend.send({ s: 'one', text: 'echo yes' });
  assert.strictEqual(tmux('display-message', '-p', '-t', pane, '#{pane_in_mode}').trim(), '0');
});

test('tmux: redraw answers the attached clients and leaves the size alone', { skip: noTmux }, async (t) => {
  const { backend, tmux, cleanup } = make();
  t.after(cleanup);
  await backend.newSession('one', SHELL, { cwd: os.tmpdir() });
  const size = () => tmux('display-message', '-p', '-t', '=one:', '#{window_width}x#{window_height}').trim();
  const before = size();
  assert.deepStrictEqual(await backend.redraw('one'), { ok: true, clients: [] });
  assert.strictEqual(size(), before);
  assert.deepStrictEqual(await backend.redraw('nothing'), { ok: true, clients: [] });
  await assert.rejects(backend.redraw('-x'), (e) => e.status === 400);
});
