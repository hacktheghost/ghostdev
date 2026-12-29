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

function make() {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdtmux-')));
  // Its own HOME keeps the user's tmux.conf out; no history file, which bash would write there
  // while the directory is being removed.
  const env = Object.assign({}, process.env, { TMUX_TMPDIR: tmp, HOME: tmp, PS1: '$ ', HISTFILE: '/dev/null' });
  for (const name of ['TMUX', 'TMUX_PANE', 'ENV', 'BASH_ENV', 'PROMPT_COMMAND']) delete env[name];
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

runContract('tmux', { make, shellArgv: SHELL, supports: { firstEnv: false } });

// What tmux does where it differs from the contract's wording.

test('tmux: env is set on the session, for the windows opened later', async (t) => {
  const { backend, tmux, cleanup } = make();
  t.after(cleanup);
  await backend.newSession('one', SHELL, { cwd: os.tmpdir(), env: { GD_T: 'x', GD_END: 'semi;' } });
  assert.strictEqual(tmux('show-environment', '-t', '=one:', 'GD_T').trim(), 'GD_T=x');
  assert.strictEqual(tmux('show-environment', '-t', '=one:', 'GD_END').trim(), 'GD_END=semi;');
});

test('tmux: a dot in a new name becomes an underscore', async (t) => {
  const { backend, cleanup } = make();
  t.after(cleanup);
  await backend.newSession('one', SHELL, { cwd: os.tmpdir() });
  assert.deepStrictEqual(await backend.rename('one', 'a.b'), { ok: true, name: 'a_b' });
  assert.strictEqual(await backend.has('a_b'), true);
});

test('tmux: nothing is sent to a pane the user is scrolling, and send leaves copy mode', async (t) => {
  const { backend, tmux, cleanup } = make();
  t.after(cleanup);
  const pane = await backend.newSession('one', SHELL, { cwd: os.tmpdir() });
  tmux('copy-mode', '-t', pane);
  assert.strictEqual(await backend.typeInto(pane, 'echo no'), false);
  await backend.send({ s: 'one', text: 'echo yes' });
  assert.strictEqual(tmux('display-message', '-p', '-t', pane, '#{pane_in_mode}').trim(), '0');
});
