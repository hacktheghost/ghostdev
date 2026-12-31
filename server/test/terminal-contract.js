'use strict';
// The TerminalBackend contract (lib/terminal.js) as tests, for any backend (no tests here):
//   runContract(label, { make, shell, supports, skip })
// make()      -> { backend, cleanup } on an isolated instance; called once per test
// shell       how to say things in the shell the sessions run, so that the same cases run
//             under bash, PowerShell and cmd. Each function returns a command line:
//               argv           two or more elements that give an interactive prompt
//               arith(a, b)    an expression that expands to a + b inside echo's text
//               echo(text)     prints `text`
//               sleep(n)       waits n seconds
//               setVar(k, v)   sets an environment variable
//               printVar(k)    prints "<k>=<value>."
// supports    { copyMode, launch }: for cases a backend may lack (none here uses them yet;
//             case 16, launch, is not written). { firstEnv: false }: `env` does not reach
//             the first process of a session, only what is started in it later (tmux).
// skip        a reason to skip every case (the backend does not exist on this system), or false
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { WIN, rmTree } = require('./helpers/platform');
const { solidText } = require('../lib/typing-guard');

const PROBE = P.join(__dirname, 'paste-probe.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const strip = (text) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

// A PowerShell on a busy Windows runner takes seconds to say anything.
async function waitFor(check, what, timeout = WIN ? 15000 : 3000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

const alive = (pid) => {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

function runContract(label, { make, shell: sh, supports = {}, skip: skipAll = false }) {
  const shellArgv = sh.argv;
  // Each case gets its own backend, a directory, and helpers bound to them.
  const contract = (name, fn, { skip = false, todo = false } = {}) => test(`${label}: ${name}`, { skip: skipAll || skip, todo }, async (t) => {
    const { backend, cleanup } = await make();
    const dir = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdterm-')));
    t.after(async () => {
      try { await cleanup(); } finally { await rmTree(dir); }
    });
    const find = async (name) => {
      backend.list.invalidate();
      return (await backend.list()).find((s) => s.name === name);
    };
    const shell = async (name, opts = {}) => {
      const pane = await backend.newSession(name, shellArgv, Object.assign({ cwd: dir }, opts));
      await waitFor(async () => (await backend.capture(pane)).trim(), 'a prompt');
      return pane;
    };
    const shows = async (pane, text, what = text, timeout = undefined) => {
      try { await waitFor(async () => (await backend.capture(pane)).includes(text), `"${what}" on screen`, timeout); }
      catch (e) { // what was there instead says more than that it was not there
        const screen = await backend.capture(pane).catch(() => '(no screen)');
        throw new Error(`${e.message}; the screen: ${JSON.stringify(screen.trimEnd().slice(-1500))}`);
      }
    };
    // The command that printed the line `text` is over: the prompt is back below it, and nothing
    // has changed for a while. Some shells (PowerShell) draw their prompt well after the output.
    const settled = async (pane, text) => {
      let last = null, since = 0;
      await waitFor(async () => {
        const screen = await backend.capture(pane);
        if (screen !== last) { last = screen; since = Date.now(); }
        const lines = screen.trimEnd().split('\n').map((l) => l.trimEnd());
        return lines.includes(text) && lines[lines.length - 1] !== text && Date.now() - since >= 400;
      }, `the prompt after "${text}"`);
    };
    await fn({ backend, dir, find, shell, shows, settled });
  });

  // Rejects with an HttpError of that status and code.
  const fails = (promise, status, code) => assert.rejects(promise, (e) => {
    assert.deepStrictEqual([e.status, e.extra && e.extra.code], [status, code], String(e.stack || e));
    return true;
  });
  const notFound = (promise) => fails(promise, 404, 'session.notFound');

  contract('1 nothing there', async ({ backend }) => {
    assert.ok(['tmux', 'pty'].includes(backend.kind));
    assert.deepStrictEqual(await backend.list(), []);
    assert.strictEqual(await backend.has('x'), false);
    await notFound(backend.peek('x', 5));
    await notFound(backend.kill('x'));
    await notFound(backend.send({ s: 'x', text: 'hello' }));
  });

  contract('2 a new session is listed', async ({ backend, shell, find }) => {
    const pane = await shell('one');
    assert.ok(typeof pane === 'string' && pane);
    assert.strictEqual(await backend.has('one'), true);
    const session = await find('one');
    assert.strictEqual(session.panes.length, 1);
    assert.strictEqual(session.panes[0].id, pane);
    assert.match(session.panes[0].pid, /^[0-9]+$/);
    assert.strictEqual(session.panes[0].size, '200x50');
    assert.ok(Math.abs(session.created - Date.now() / 1000) <= 5, `created ${session.created}`);
    assert.strictEqual(session.windows, 1);
    assert.strictEqual(session.attached, false);
  });

  contract('3 a name is taken once', async ({ backend, shell, find }) => {
    const pane = await shell('one');
    await assert.rejects(backend.newSession('one', shellArgv, { cwd: os.tmpdir() }),
      (e) => e.status === 409 || /duplicate session/i.test(e.stderr || ''));
    assert.strictEqual((await find('one')).panes[0].id, pane);
    await fails(backend.newSession('bad name', shellArgv, { cwd: os.tmpdir() }), 400, 'session.badName');
  });

  contract('4 text is typed and run', async ({ backend, shell, find, shows }) => {
    const pane = await shell('one');
    const before = await find('one');
    await sleep(1100); // times are in whole seconds
    assert.deepStrictEqual(await backend.send({ s: 'one', text: sh.echo(`gd-${sh.arith(40, 2)}`), enter: true }), { ok: true });
    await shows(pane, 'gd-42');
    const after = await find('one');
    assert.ok(after.panes[0].outputAt > before.panes[0].outputAt, 'outputAt advanced');
    // `activity` is about the user: output alone need not move it.
    assert.ok(after.activity >= before.activity, 'activity did not go back');
  });

  contract('5 several screens at once', async ({ backend, shell, settled }) => {
    const pane = await shell('one');
    await backend.send({ s: 'one', text: sh.echo(`many-${sh.arith(1, 1)}`), enter: true });
    await settled(pane, 'many-2'); // the captures below are taken at different moments
    const screens = await backend.captureMany([pane, '%missing']);
    // What changes on a screen is activity: its text must not depend on what is captured with it.
    const other = await shell('two');
    const alone = (await backend.captureMany([pane])).get(pane);
    assert.strictEqual(alone, screens.get(pane));
    for (const ids of [[pane, other], [other, pane]]) assert.strictEqual((await backend.captureMany(ids)).get(pane), alone, ids.indexOf(pane) ? 'last' : 'first');
    assert.deepStrictEqual([...screens.keys()], [pane]);
    assert.match(screens.get(pane), /many-2/);
    assert.strictEqual((await backend.captureMany([])).size, 0);
  });

  contract('6 a styled capture keeps dim and inverse', async ({ backend, dir, shows }) => {
    const pane = await backend.newSession('styled', [process.execPath, PROBE, '--styled'], { cwd: dir });
    await shows(pane, 'dim inv plain');
    const line = (await backend.captureStyled(pane)).split('\n').find((l) => strip(l).trimEnd() === 'dim inv plain');
    assert.ok(line, 'the printed line');
    assert.match(line, /\x1b\[(?:[0-9;]*;)?2m(?:\x1b\[[0-9;]*m)*dim/);
    assert.match(line, /\x1b\[(?:[0-9;]*;)?7m(?:\x1b\[[0-9;]*m)*inv/);
    assert.strictEqual(solidText(line).trim(), 'plain'); // only the spaces and the plain word are solid
    assert.ok(!(await backend.capture(pane)).includes('\x1b'), 'the plain capture has no sequences');
  });

  contract('7 several lines arrive as one paste', async ({ backend, dir, shows }) => {
    const pane = await backend.newSession('probe', [process.execPath, PROBE, '--probe'], { cwd: dir });
    await shows(pane, 'probe ready');
    await backend.send({ s: 'probe', text: 'one\r\ntwo\x1b[201~three\x07\nfour' });
    await shows(pane, `paste ${JSON.stringify('one\ntwo[201~three\nfour')}`, 'the paste');
    // One line is typed, unless it is sent as a paste.
    await backend.send({ s: 'probe', text: 'solo' });
    await shows(pane, 'typed "solo"');
    await backend.send({ s: 'probe', text: 'alone', paste: true });
    await shows(pane, 'paste "alone"');
    assert.ok(!(await backend.capture(pane)).includes('typed "one'), 'no line of the paste was typed');
  });

  contract('8 keys, and what send refuses', async ({ backend, shell, shows }) => {
    const pane = await shell('one');
    await backend.send({ s: 'one', text: sh.sleep(30), enter: true });
    await sleep(300);
    await backend.send({ s: 'one', keys: ['C-c'] });
    const after = () => backend.send({ s: 'one', text: sh.echo(`after-${sh.arith(1, 1)}`), enter: true });
    await after();
    // PowerShell may throw away what was typed while it was stopping the command, so there the
    // line is typed again. In time: well before the sleep would have ended by itself.
    for (let again = 0; WIN && again < 4 && !(await backend.capture(pane)).includes('after-2'); again++) {
      await sleep(2000);
      // The interrupt itself may have come before the command had started: it is sent again.
      if (!(await backend.capture(pane)).includes('after-2')) { await backend.send({ s: 'one', keys: ['C-c'] }); await sleep(300); await after(); }
    }
    await shows(pane, 'after-2', undefined, WIN ? 5000 : undefined);
    await fails(backend.send({ s: 'one', keys: ['F13'] }), 400, 'session.badKey');
    await fails(backend.send({ s: 'one', keys: 'C-c' }), 400, 'session.badKey');
    await fails(backend.send({ s: 'one', text: 'x'.repeat(4097) }), 400, 'session.badText');
    await fails(backend.send({ s: 'one', text: 'a\0b' }), 400, 'session.badText');
    await fails(backend.send({ s: '../one', text: 'x' }), 400, 'session.badName');
    await backend.send({ s: 'one', text: 'x'.repeat(4096) });
  });

  contract('9 a line is typed into a pane', async ({ backend, shell, shows }) => {
    const pane = await shell('one');
    assert.strictEqual(await backend.typeInto(pane, sh.echo(`typed-${sh.arith(1, 1)}`)), true);
    await shows(pane, 'typed-2');
  });

  contract('10 the last lines of a session', async ({ backend, shell, shows }) => {
    const pane = await shell('one');
    for (let i = 1; i <= 8; i++) await backend.send({ s: 'one', text: sh.echo(`row-${i}`), enter: true });
    await backend.send({ s: 'one', text: sh.echo(`end-${sh.arith(1, 1)}`), enter: true });
    await shows(pane, 'end-2');
    const { name, text } = await backend.peek('one', 5);
    assert.strictEqual(name, 'one');
    const lines = text.split('\n');
    assert.ok(lines.length <= 5 && lines.length > 1, `${lines.length} lines`);
    assert.ok(lines[lines.length - 1].trim(), 'the last line is not empty');
    assert.ok(lines.includes('end-2'));
    assert.ok(!text.includes('row-1') && !text.includes('row-2'));
    assert.ok(!text.includes('\x1b'));
  });

  contract('11 rename', async ({ backend, shell, find }) => {
    const pane = await shell('one');
    await shell('two');
    assert.deepStrictEqual(await backend.rename('one', 'three'), { ok: true, name: 'three' });
    assert.strictEqual(await find('one'), undefined);
    assert.strictEqual((await find('three')).panes[0].id, pane);
    await fails(backend.rename('three', 'two'), 409, 'session.exists');
    assert.deepStrictEqual(await backend.rename('three', 'three'), { ok: true, name: 'three' });
    await notFound(backend.rename('one', 'four'));
    assert.deepStrictEqual(await backend.rename('three', 'a.b'), { ok: true, name: 'a_b' });
    assert.strictEqual(await backend.has('a_b'), true);
  });

  contract('12 kill', async ({ backend, dir, shell, find, shows }) => {
    const pane = await backend.newSession('one', [process.execPath, PROBE, '--child'], { cwd: dir });
    await shell('two');
    await shows(pane, 'child ');
    const child = /child ([0-9]+)/.exec(await backend.capture(pane))[1];
    const { pid } = (await find('one')).panes[0];
    assert.ok(alive(pid) && alive(child));
    assert.deepStrictEqual(await backend.kill('one'), { ok: true });
    assert.strictEqual(await find('one'), undefined);
    assert.strictEqual(await backend.has('one'), false);
    assert.ok(await find('two'), 'the other session stays');
    await waitFor(() => !alive(pid) && !alive(child), 'the process and its child to end');
    await notFound(backend.kill('one'));
  });

  contract('13 pane pids', async ({ backend, shell, find }) => {
    assert.strictEqual((await backend.panePids()).size, 0);
    await shell('one');
    await shell('two');
    const pids = await backend.panePids();
    assert.deepStrictEqual([...pids.keys()].sort(), ['one', 'two']);
    for (const name of ['one', 'two']) assert.deepStrictEqual(pids.get(name), [Number((await find(name)).panes[0].pid)]);
  });

  contract('14 directory and environment', async ({ backend, dir, shell, find, shows }) => {
    const pane = await shell('one', { env: { GD_T: 'x' } });
    await waitFor(async () => (await find('one')).cwd === dir, 'the session to be in its directory');
    await backend.send({ s: 'one', text: sh.setVar('GD_V', 'y'), enter: true });
    await backend.send({ s: 'one', text: sh.printVar('GD_V'), enter: true });
    await shows(pane, 'GD_V=y.');
    if (supports.firstEnv !== false) {
      await backend.send({ s: 'one', text: sh.printVar('GD_T'), enter: true });
      await shows(pane, 'GD_T=x.');
    }
  });

  contract('14b the default shell, in a folder', async ({ backend, dir, find }) => {
    await backend.newShell('one', { cwd: dir });
    await waitFor(async () => ((await find('one')) || {}).cwd === dir, 'the shell to be in its directory');
    await assert.rejects(backend.newShell('one', { cwd: dir }), (e) => e.status === 409 && e.extra.code === 'session.exists');
    // When the program that holds the sessions started: not after its first session.
    const started = await backend.serverStarted();
    assert.ok(started > 0 && Math.floor(started) <= (await find('one')).created);
  });

  contract('15 a session ends with its process', async ({ backend, shell, find }) => {
    await shell('one');
    await backend.send({ s: 'one', text: 'exit', enter: true });
    await waitFor(async () => !(await find('one')), 'the session to leave the list');
    assert.strictEqual(await backend.has('one'), false);
  });
}

module.exports = { runContract };
