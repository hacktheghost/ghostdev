#!/usr/bin/env node
// Takes the connection away from real terminals (ttyd, tmux, xterm.js) the ways a phone and a
// network do, and fails when one does not come back by itself. Run it inside a stack:
//
//   scripts/ui-stack.sh --ttyd --open -- node scripts/ui-reconnect-check.mjs
//
// It fails when a terminal that comes back takes the keyboard from a menu or a field, when a terminal asks for the Enter key ("Press ⏎ to Reconnect"), when what is typed
// after a loss does not reach tmux, when a connection that died without a word is not noticed, when something is tried while the page is hidden, when a
// server that is away is not said to be, when a session that ended is started again without
// being asked, and on an uncaught exception in the page.
// Exit status: 0 clean, 1 findings, 2 the run itself failed.
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { UI_STACK_URL: url, UI_STACK_WORK: work } = process.env;
if (!url || !work || !fs.existsSync(path.join(work, 'ttyd.log'))) {
  console.error('ui-reconnect-check: run it through scripts/ui-stack.sh --ttyd --open -- ...');
  process.exit(2);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the stack's own tmux, never another one ----
const socket = require('../server/lib/config.js').loadConfig({ HOME: path.join(work, 'home'), GHOSTDEV_STATE_DIR: path.join(work, 'state') }).tmuxSocket;
if (!socket || socket === 'default') { console.error('ui-reconnect-check: this stack has no tmux socket of its own'); process.exit(2); }
const env = { ...process.env, HOME: path.join(work, 'home'), TMUX_TMPDIR: path.join(work, 'tmux'), TERM: 'xterm-256color', LANG: 'C.UTF-8' };
delete env.TMUX;
const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const has = (name) => { try { tmux('has-session', '-t', '=' + name); return true; } catch { return false; } };
// What the proxy in front of the stack does to connections (scripts/ui-tty-proxy.mjs).
const proxy = (what) => fetch(new URL('/__proxy/' + what, url), { method: 'POST' });

// ---- the browser ----
const binary = process.env.CHROMIUM || 'chromium';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-reconnect-'));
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
    if (m.method === 'Runtime.consoleAPICalled' && process.env.DEBUG_LINK) console.log(Date.now() % 100000, 'console', m.params.args.map((x) => x.value).join(' '));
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
    size, evaluate, wb, frame,
    async open(name) {
      await wb(`wb.openSession(${JSON.stringify(name)})`);
      await until(`!!${frame(name)}?.contentWindow.term`);
    },
    show: (name) => wb(`wb.openSession(${JSON.stringify(name)})`),
    screen: (name) => evaluate(`(() => {
      const t = ${frame(name)}.contentWindow.term, b = t.buffer.active;
      return { cols: t.cols, rows: t.rows, history: b.baseY, lines: Array.from({ length: t.rows }, (_, y) => (b.getLine(b.viewportY + y)?.translateToString(true) || '').trimEnd()) };
    })()`),
    font: (px) => evaluate(`Promise.all([import('/js/core/settings.js'), import('/js/workbench/index.js')]).then(([s, wb]) => { s.settings.fontSize = ${px}; wb.applyFontSize(); })`),
    async shot(file) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    },
    close: () => cdp('Target.closeTarget', { targetId }),
  };
}

// ---- what is asked of a terminal ----
let failures = 0, mark = 0;
const fail = (text) => { failures++; console.log('FAIL  ' + text); };
const pass = (text) => console.log('ok    ' + text);
const NAMES = ['one', 'two'];
try {
  for (const name of NAMES) tmux('new-session', '-d', '-s', name, '-x', '120', '-y', '40', 'cat');
  const page = await openPage(1280, 800);
  for (const name of NAMES) await page.open(name);
  const state = (name) => page.evaluate(`(() => { const f = ${page.frame(name)}; if (!f) return { gone: true };
    const d = f.contentDocument; return { link: f.dataset.link || 'ok', asks: /⏎/.test(d?.body?.innerText || ''), button: !!d?.querySelector('#gd-link button'), text: d?.querySelector('#gd-link')?.innerText || '' }; })()`);
  // Typed in the browser, read in tmux: only a live connection carries it.
  const type = (name, text) => page.evaluate(`${page.frame(name)}.contentWindow.term.input(${JSON.stringify(text + '\r')})`).catch(() => {});
  const reaches = async (name, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
      const word = 'mark' + (++mark);
      await type(name, word);
      await sleep(150);
      if (has(name) && tmux('capture-pane', '-p', '-t', `=${name}:`).includes(word)) return true;
    }
    return false;
  };
  const asked = async (name) => (await state(name)).asks;
  const hide = (on) => page.evaluate(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${on} }); document.dispatchEvent(new Event('visibilitychange'))`);

  for (const name of NAMES) if (!await reaches(name, 5000)) throw new Error('terminal ' + name + ' never worked');

  // 1. The connection is cut, as when a phone suspends the page.
  await proxy('drop');
  for (const name of NAMES) {
    const back = await reaches(name, 8000);
    if (!back || await asked(name)) fail(`cut: ${name} ${back ? 'asks for Enter' : 'did not come back'}`);
    else pass(`cut: ${name} came back by itself`);
  }

  // Coming back, a terminal does not take the keyboard: an open menu stays, and so does a field.
  await page.show('one');
  const keyboard = () => page.evaluate(`(() => { const f = ${page.frame('one')}; return document.activeElement === f && f.contentDocument.activeElement?.className.includes('xterm-helper-textarea'); })()`);
  if (await keyboard()) pass('shown: the terminal has the keyboard'); else fail('shown: the terminal does not have the keyboard');
  await page.evaluate("import('/js/ui/menu.js').then((m) => m.openMenu([{ id: 'check-item', label: 'x', action() {} }], 200, 200))");
  await proxy('drop');
  if (!await reaches('one', 8000)) fail('menu: one did not come back');
  await sleep(500);
  if (await page.evaluate("document.activeElement?.id === 'check-item'")) pass('menu: open and in use while a terminal came back'); else fail('menu: a terminal that came back closed it');
  await page.evaluate("import('/js/ui/menu.js').then((m) => m.closeMenu(true))");
  await page.evaluate("(() => { const i = document.createElement('input'); i.id = 'check-field'; document.body.append(i); i.focus(); i.lost = 0; i.addEventListener('blur', () => { i.lost++; }); })()");
  await proxy('drop');
  if (!await reaches('one', 8000)) fail('field: one did not come back');
  await sleep(500);
  if (await page.evaluate("(() => { const i = document.getElementById('check-field'); return document.activeElement === i && !i.lost; })()")) pass('field: kept the keyboard while a terminal came back'); else fail('field: a terminal that came back took the keyboard');
  await page.evaluate("document.getElementById('check-field').remove()");

  // 2. Cut while the page is hidden: nothing until it is in view again.
  await page.show('one');
  await hide(true);
  await proxy('drop');
  await sleep(3000);
  const clients = tmux('list-clients', '-t', '=one', '-F', 'x').trim();
  if (clients) fail('hidden: a terminal reconnected while the page was hidden'); else pass('hidden: nothing was tried');
  await hide(false);
  for (const name of NAMES) {
    const back = await reaches(name, 8000);
    if (!back || await asked(name)) fail(`shown again: ${name} ${back ? 'asks for Enter' : 'did not come back'}`);
    else pass(`shown again: ${name} came back by itself`);
  }

  // 3. The connection dies without a word: it stays open and carries nothing, either way.
  const settled = async (name) => { for (const end = Date.now() + 20000; Date.now() < end; await sleep(100)) if (await page.evaluate(`${page.frame(name)}?.contentWindow.term?.buffer.active.length > 0`).catch(() => false)) return; };
  const sockets = (name) => page.evaluate(`${page.frame(name)}.contentWindow.gdSockets || 0`);
  const count = (name) => page.evaluate(`(() => { const w = ${page.frame(name)}.contentWindow; if (w.gdSockets !== undefined) { w.gdSockets = 0; return; } w.gdSockets = 0; const N = w.WebSocket; w.WebSocket = class extends N { constructor(...a) { super(...a); w.gdSockets++; } }; })()`);
  await page.show('one');
  await settled('one');
  await count('one');
  await proxy('stall');
  await type('one', 'into the void');
  await sleep(2000);
  if (await sockets('one')) fail('stalled: the connection was not cut off at all, this checks nothing');
  if (!await reaches('one', 15000) || await asked('one')) fail('stalled, typing: one did not come back'); else pass('stalled, typing: one came back by itself');
  // The other one was not in view, and nobody typed there: found out when it is shown.
  await page.show('two');
  if (!await reaches('two', 15000) || await asked('two')) fail('stalled, typing in the other: two did not come back'); else pass('stalled, out of view: two came back by itself');
  // Away for longer than AWAY (web/js/terminal/pulse.js), then back; nothing is typed.
  const comes = async (what, name) => {
    await count(name);
    await proxy('stall');
    await what();
    let back = false;
    for (const end = Date.now() + 12000; !back && Date.now() < end; await sleep(200)) back = await sockets(name) > 0;
    return back && await reaches(name, 5000) && !await asked(name);
  };
  if (await comes(async () => { await hide(true); await sleep(10500); await hide(false); }, 'two')) pass('stalled, back after a while: noticed without typing'); else fail('stalled, back after a while: not noticed');
  if (await comes(() => page.evaluate("window.dispatchEvent(new Event('online'))"), 'two')) pass('stalled, another network: noticed without typing'); else fail('stalled, another network: not noticed');
  // A live one is left alone, whatever gives rise to doubt.
  await count('two');
  await page.evaluate("window.dispatchEvent(new Event('online'))");
  await hide(true); await sleep(10500); await hide(false);
  await sleep(9000);
  if (await sockets('two') || !await reaches('two', 2000)) fail('alive: a working connection was given up'); else pass('alive: a working connection is left alone');

  // 4. The server is away for a while.
  await proxy('down');
  let said = null;
  for (const end = Date.now() + 15000; Date.now() < end; await sleep(200)) { said = await state('one'); if (said.link === 'offline') break; }
  if (said.link !== 'offline' || !said.button || said.asks) fail('away: ' + JSON.stringify(said)); else pass('away: said so, with a button: ' + said.text.replace(/\s+/g, ' '));
  await proxy('up');
  for (const name of NAMES) {
    const back = await reaches(name, 25000);
    const now = await state(name);
    if (!back || now.asks || now.link !== 'ok') fail(`back: ${name} ${JSON.stringify(now)}`); else pass(`back: ${name} came back by itself`);
  }

  // 5. A session that ended is not started again by reconnecting.
  tmux('kill-session', '-t', '=two');
  let ended;
  for (const end = Date.now() + 15000; Date.now() < end; await sleep(200)) { ended = await state('two'); if (process.env.DEBUG_LINK) console.log(Date.now() % 100000, JSON.stringify(ended), has('two')); if (ended.gone || ended.link === 'ended') break; }
  await sleep(1500); // long enough for a reconnect to have started it
  if (has('two')) fail('ended: the session was started again without being asked');
  else if (ended.gone) pass('ended: its tab closed, and nothing was started');
  else if (ended.link !== 'ended' || !ended.button || ended.asks) fail('ended: ' + JSON.stringify(ended));
  else {
    pass('ended: said so, with a button: ' + ended.text.replace(/\s+/g, ' '));
    await page.evaluate(`${page.frame('two')}.contentDocument.querySelector('#gd-link button').click()`);
    if (await reaches('two', 8000) && has('two')) pass('ended: the button starts it again'); else fail('ended: the button did not start it again');
  }
  if (!await reaches('one', 3000)) fail('ended: the other terminal stopped working');

  for (const text of exceptions) fail('uncaught in the page: ' + text);
  console.log(failures ? `${failures} findings` : 'clean');
  process.exitCode = failures ? 1 : 0;
} catch (e) {
  console.error(e);
  process.exitCode = 2;
}
process.exit();
