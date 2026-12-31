#!/usr/bin/env node
// What a reboot does to every session, done to the tmux server of a throwaway stack, with the
// page open: the sessions stay in the workbench as stopped, and Resume brings them back in
// their panes, each agent with its own conversation. Run it inside a stack:
//
//   scripts/ui-stack.sh --ttyd --fake-clis --fake-agent --demo --open -- node scripts/ui-resume-check.mjs [folder for pictures]
//
// It fails when a session disappears from the page, when one is started without being asked
// (looking at a tab attaches to it, and attaching makes a session), when a tab changes place,
// when an agent is started again with another command line than its CLI's own resume, when a
// session that simply ended is offered, and on an uncaught exception in the page.
// The agents are stand-ins (server/test/helpers/fake-clis.js): no real CLI is started.
// Exit status: 0 clean, 1 findings, 2 the run itself failed.
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { UI_STACK_URL: url, UI_STACK_WORK: work } = process.env;
if (!url || !work || !fs.existsSync(path.join(work, 'ttyd.log'))) {
  console.error('ui-resume-check: run it through scripts/ui-stack.sh --ttyd --fake-clis --fake-agent --demo --open -- ...');
  process.exit(2);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the stack's own tmux, never another one ----
const socket = require('../server/lib/config.js').loadConfig({ HOME: path.join(work, 'home'), GHOSTDEV_STATE_DIR: path.join(work, 'state') }).tmuxSocket;
if (!socket || socket === 'default') { console.error('ui-resume-check: this stack has no tmux socket of its own'); process.exit(2); }
const env = { ...process.env, HOME: path.join(work, 'home'), TMUX_TMPDIR: path.join(work, 'tmux'), TERM: 'xterm-256color', LANG: 'C.UTF-8' };
delete env.TMUX;
const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const has = (name) => { try { tmux('has-session', '-t', '=' + name); return true; } catch { return false; } };

// ---- the browser ----
const binary = process.env.CHROMIUM || 'chromium';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-resume-'));
const child = spawn(binary, ['--headless=new', '--remote-debugging-pipe', '--user-data-dir=' + profile, '--no-first-run', '--disable-gpu',
  '--hide-scrollbars', '--disable-extensions', '--disable-background-networking', '--password-store=basic', 'about:blank'],
{ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true });
process.on('exit', () => {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
  for (let i = 0; i < 20; i++) try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { execFileSync('sleep', ['0.1']); }
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));
const pending = new Map(), exceptions = [];
let nextId = 1, buffer = Buffer.alloc(0);
child.on('error', (e) => { console.error(`cannot start ${binary}: ${e.message}`); process.exit(2); });
child.stdio[4].on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (let end; (end = buffer.indexOf(0)) !== -1;) {
    const m = JSON.parse(buffer.subarray(0, end));
    buffer = buffer.subarray(end + 1);
    if (m.method === 'Runtime.consoleAPICalled' && process.env.DEBUG_RESUME) console.log(Date.now() % 100000, 'console', m.params.args.map((x) => x.value).join(' '));
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    const waiter = pending.get(m.id);
    pending.delete(m.id);
    if (waiter) { if (m.error) waiter.reject(new Error(m.error.message)); else waiter.resolve(m.result); }
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
});

async function openPage(width, height, mobile = false) {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  const size = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const until = async (expression) => {
    for (const end = Date.now() + 20000; ;) {
      if (await evaluate(expression).catch(() => false)) return;
      if (Date.now() > end) throw new Error('never came true: ' + expression);
      await sleep(50);
    }
  };
  await size(width, height);
  await send('Page.navigate', { url });
  await until('document.documentElement.dataset.ready === "true"');
  const frame = (name) => `[...document.querySelectorAll('iframe.terminal')].find((f) => new URL(f.src).searchParams.get('arg') === ${JSON.stringify(name)})`;
  const wb = (code) => evaluate(`import('/js/workbench/index.js').then((wb) => { ${code} })`);
  return {
    size, evaluate, until, wb, frame, reload: async () => { await send('Page.reload'); await sleep(300); await until('document.documentElement.dataset.ready === "true"'); },
    async open(name) {
      await wb(`wb.openSession(${JSON.stringify(name)})`);
      await until(`!!${frame(name)}?.contentWindow.term`);
    },
    show: (name) => wb(`wb.openSession(${JSON.stringify(name)})`),
    screen: (name) => evaluate(`(() => {
      const t = ${frame(name)}.contentWindow.term, b = t.buffer.active;
      return { cols: t.cols, rows: t.rows, history: b.baseY, lines: Array.from({ length: t.rows }, (_, y) => (b.getLine(b.viewportY + y)?.translateToString(true) || '').trimEnd()) };
    })()`),
    async shot(file) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    },
    close: () => cdp('Target.closeTarget', { targetId }),
  };
}

const { writeFakeClis } = require('../server/test/helpers/fake-clis.js');
const shots = process.argv[2];
const log = path.join(work, 'argv');
fs.mkdirSync(log, { recursive: true });
writeFakeClis(path.join(work, 'bin'), { conversations: true, logDir: log });

let failures = 0;
const check = (ok, text, more = '') => { if (!ok) failures++; console.log(`${ok ? 'ok   ' : 'FAIL '} ${text}${ok || !more ? '' : ': ' + more}`); };
const api = async (method, route, body) => {
  const r = await fetch(new URL('/api' + route, url), { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await r.json();
  if (!r.ok) throw new Error(`${route}: ${r.status} ${JSON.stringify(json)}`);
  return json;
};
const wait = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
  throw new Error('never came true: ' + what);
};
const sessions = () => { try { return tmux('list-sessions', '-F', '#{session_name}').trim().split('\n').filter(Boolean).sort(); } catch { return []; } };
const argv = (name) => wait('the command line of ' + name, () => { try { return JSON.parse(fs.readFileSync(path.join(log, name + '.argv'), 'utf8')); } catch { return null; } });
const plain = (args) => args.filter((a, i) => !['--settings', '--plugin-dir'].includes(a) && !['--settings', '--plugin-dir'].includes(args[i - 1]));

try {
  const [project] = await wait('the demo project', async () => { const l = await api('GET', '/projects'); return l.length ? l : [await api('POST', '/projects/add', { path: 'demo' })]; });
  const made = await api('POST', '/workspaces/create', { projectId: project.id, name: 'Reboot', agent: 'claude', permission: 'auto', prompt: 'the first talk' });
  const ws = await wait('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === made.id && w.status === 'ready' && w.sessions.length));
  const [one] = ws.sessions;
  const two = (await api('POST', '/workspaces/terminal', { id: ws.id, agent: 'claude', prompt: 'the second talk' })).session;
  const shell = (await api('POST', '/workspaces/terminal', { id: ws.id, agent: 'shell' })).session;
  const loose = 'g-dev-1';
  for (const s of [one, two]) await wait(s + ' to answer', async () => (await api('GET', '/sessions')).find((x) => x.name === s && x.detail && x.state === 'input'));

  const page = await openPage(1400, 850);
  // The panes: which tab is where. The first agent and the shell on the left, the second right.
  const places = () => page.evaluate(`Promise.all([import('/js/workbench/persist.js'), import('/js/layout/tree.js')]).then(([p, T]) => {
    const l = p.loadLayout(${JSON.stringify(ws.id)}); return T.groups(l.root).map((g) => g.tabs.map((id) => [id, l.tabs.get(id).session])); })`);
  const texts = () => page.evaluate(`[...document.querySelectorAll('.content.on .stopped-view')].map((e) => e.innerText.replace(/\\s+/g, ' '))`);
  const press = (selector, text) => page.evaluate(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.innerText.trim() === ${JSON.stringify(text)}); if (!b) return false; b.click(); return true; })()`);
  await page.wb('wb.newLooseSession()'); // opening a name that does not exist makes nothing
  await wait('the loose shell', () => sessions().includes(loose));
  await page.open(one);
  await page.wb(`wb.openSession(${JSON.stringify(two)}); wb.split('right')`);
  await page.show(one);
  await page.until(`document.querySelectorAll('iframe.terminal.on').length === 2`);
  const folder = path.join(work, 'files', 'demo');
  tmux('send-keys', '-t', `=${loose}:`, `cd '${folder}'`, 'Enter');
  await wait('the loose shell to be in its folder', async () => (await api('GET', '/sessions')).find((s) => s.name === loose)?.cwd === folder);
  await sleep(1500);
  const before = await places();
  check(before.length === 2 && before.flat().length === 3, 'three sessions in two panes', JSON.stringify(before));

  // 1. The reboot.
  tmux('kill-server');
  await page.until(`document.querySelectorAll('.content.on .stopped-view').length === 2`);
  const said = await texts();
  check(said.every((s) => /^Stopped by a restart/.test(s) && /will continue this conversation/.test(s)), 'both panes say what happened and what Resume does', JSON.stringify(said));
  await sleep(2500);
  check(!sessions().length, 'nothing was started by looking at it', sessions().join());
  check(JSON.stringify(await places()) === JSON.stringify(before), 'every tab is where it was', JSON.stringify(await places()));
  check(await page.evaluate(`!!document.querySelector('.item.is-workspace.st-stopped .dot.st-stopped') && /Stopped by a restart/.test(document.querySelector('.item.is-workspace.st-stopped').innerText)`), 'the sidebar says it of the workspace');
  check(await page.evaluate(`document.getElementById('restore-notice').matches(':popover-open')`), 'the notice offers to resume all');
  if (shots) await page.shot(path.join(shots, 'stopped.png'));

  // 2. A page loaded after it shows the same, the loose session too.
  await page.reload();
  await page.until(`document.querySelectorAll('.content.on .stopped-view').length === 2`);
  await page.wb(`wb.openSession('${loose}')`);
  await page.until(`document.querySelectorAll('.content.on .stopped-view').length === 1`);
  check((await texts())[0].includes(folder), 'the loose shell says where it will open', JSON.stringify(await texts()));
  await sleep(1500);
  check(!sessions().length, 'still nothing was started', sessions().join());

  // 3. One of them.
  await page.show(two);
  await page.until(`document.querySelectorAll('.content.on .stopped-view').length === 2`);
  await press('#restore-notice button', 'Later');
  await page.evaluate(`(() => { const all = [...document.querySelectorAll('.content.on')].sort((a, b) => a.offsetLeft - b.offsetLeft); all.pop().querySelector('[data-act="resume"]').click(); })()`);
  await page.until(`document.querySelectorAll('iframe.terminal.on').length === 1 && document.querySelectorAll('.content.on .stopped-view').length === 1`);
  const now = await places();
  const tabOf = (list, session) => list.findIndex((g) => g.some(([, s]) => s === session)) + ':' + (list.flat().find(([, s]) => s === session) || [])[0];
  const second = now[1][0][1];
  check(second !== two && tabOf(now, second) === tabOf(before, two), 'the resumed session is in the same tab of the same pane', JSON.stringify(now));
  check(sessions().join() === second, 'and it alone was started', sessions().join());
  const secondArgv = plain(await argv(second));
  check(secondArgv[0] === '--resume' && /^[0-9a-f-]{36}$/.test(secondArgv[1]) && !secondArgv.includes('the second talk'), 'Claude Code: ' + secondArgv.join(' '));
  if (shots) await page.shot(path.join(shots, 'one-resumed.png'));

  // 4. All the others.
  check(await press('.content.on .stopped-view button', 'Resume all'), 'the pane offers the others too');
  await page.until(`document.querySelectorAll('iframe.terminal.on').length === 2`);
  await wait('all four sessions, and none that nobody asked for', () => sessions().length === 4);
  await sleep(1500);
  const after = await places();
  const first = after[0][0][1];
  check(JSON.stringify(after.map((g) => g.map(([id]) => id))) === JSON.stringify(before.map((g) => g.map(([id]) => id))), 'every tab is where it was, with its new session', JSON.stringify(after));
  const firstArgv = plain(await argv(first));
  check(firstArgv[0] === '--resume' && firstArgv[1] !== secondArgv[1] && firstArgv.includes('auto'), 'the other Claude Code, with its own conversation and mode: ' + firstArgv.join(' '));
  check(sessions().includes(loose) && (await api('GET', '/sessions')).find((s) => s.name === loose).cwd === folder, 'the loose shell is back under its name, in its folder');
  check(!(await api('GET', '/sessions/restore')).pending.length && !await page.evaluate(`document.getElementById('restore-notice').matches(':popover-open') || !!document.querySelector('.content.on .stopped-view')`), 'nothing is left to offer');
  // Real terminals: what is typed arrives.
  const newShell = after.flat().map(([, s]) => s).find((s) => s !== first && s !== second);
  await page.open(newShell);
  await wait('the shell to take what is typed', async () => {
    await page.evaluate(`${page.frame(newShell)}.contentWindow.term.input('echo back-$((40+2))\\r')`).catch(() => {});
    await sleep(300);
    return tmux('capture-pane', '-p', '-t', `=${newShell}:`).includes('back-42');
  });
  check(true, 'the shell works in the browser');

  // 5. A session that ended by itself was not lost.
  tmux('send-keys', '-t', `=${newShell}:`, 'exit', 'Enter');
  await wait('the shell to end', () => !sessions().includes(newShell));
  await page.until(`!${page.frame(newShell)}`);
  check(!(await api('GET', '/sessions/restore')).pending.length, 'a shell that was left is not offered');

  // 6. Again, on a phone, and forgotten there.
  tmux('kill-server');
  await page.until(`document.querySelectorAll('.content.on .stopped-view').length > 0`);
  await page.size(390, 844);
  await sleep(600);
  const fits = await page.evaluate(`(() => { const v = document.querySelector('.content.on .stopped-view'); return [...v.querySelectorAll('button')].every((b) => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.height > 0; }) && !document.getElementById('keybar').offsetHeight; })()`);
  check(fits, 'on a phone the buttons are on the screen, and no keys for a terminal that is not there');
  if (shots) await page.shot(path.join(shots, 'phone.png'));
  await press('#restore-notice button', 'Forget');
  await page.until(`!document.querySelector('.stopped-view')`);
  await sleep(2500);
  check(!(await api('GET', '/sessions/restore')).pending.length && !(await places()).flat().length, 'forgotten: their tabs are gone', JSON.stringify(await places()));

  // 7. The two settings, off until somebody turns them on.
  await page.size(1280, 800);
  await page.evaluate(`import('/js/settings/surface.js').then((s) => s.openSettings('agents'))`);
  await page.until(`!document.getElementById('set-resume-auto').disabled && document.getElementById('set-sleep').options.length > 1`);
  check(await page.evaluate(`!document.getElementById('set-resume-auto').checked && document.getElementById('set-sleep').value === '0'`), 'settings: both are off');
  if (shots) await page.shot(path.join(shots, 'settings.png'));
  await page.evaluate(`(() => { document.getElementById('set-resume-auto').click(); const s = document.getElementById('set-sleep'); s.value = '60'; s.dispatchEvent(new Event('change')); })()`);
  await wait('the settings to be saved', async () => { const s = await api('GET', '/sessions/restore/settings'); return s.auto && s.sleepMinutes === 60; });
  check(true, 'settings: both are saved');

  for (const text of exceptions) check(false, 'uncaught in the page', text);
  console.log(failures ? `${failures} findings` : 'clean');
  process.exitCode = failures ? 1 : 0;
} catch (e) {
  console.error(e);
  process.exitCode = 2;
}
process.exit();
