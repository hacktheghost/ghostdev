#!/usr/bin/env node
// Puts real terminals (ttyd, tmux, xterm.js) through what a day of use does to their size and
// fails when the screen in the browser is not the screen tmux has. Run it inside a stack:
//
//   scripts/ui-stack.sh --ttyd --open -- node scripts/ui-terminal-resize-check.mjs [--out PREFIX] [--only NAME,...]
//
// The sessions run a small full-screen program that behaves like an agent: a transcript that
// scrolls, and a footer with a status line that is rewritten. After each scenario, for every
// terminal, it compares the text of each row in xterm's buffer with `tmux capture-pane`, and
// xterm's size with tmux's client and pane. It fails on a row that differs, on a size that
// differs, on a status line that is there more than once, on history in the alternate screen,
// and on an uncaught exception in the page. Terminals out of sight are shown before they are
// compared: they catch up when they are shown.
//
// --out PREFIX: a screenshot after each scenario, PREFIX-NAME.png.
// Exit status: 0 clean, 1 findings, 2 the run itself failed.
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { UI_STACK_URL: url, UI_STACK_WORK: work } = process.env;
if (!url || !work || !fs.existsSync(path.join(work, 'ttyd.log'))) {
  console.error('ui-terminal-resize-check: run it through scripts/ui-stack.sh --ttyd --open -- ...');
  process.exit(2);
}
const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : '');
const out = option('--out'), only = option('--only').split(',').filter(Boolean);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the stack's own tmux, never another one ----
const socket = require('../server/lib/config.js').loadConfig({ HOME: path.join(work, 'home'), GHOSTDEV_STATE_DIR: path.join(work, 'state') }).tmuxSocket;
if (!socket || socket === 'default') { console.error('ui-terminal-resize-check: this stack has no tmux socket of its own'); process.exit(2); }
const env = { ...process.env, HOME: path.join(work, 'home'), TMUX_TMPDIR: path.join(work, 'tmux'), TERM: 'xterm-256color', LANG: 'C.UTF-8' };
delete env.TMUX;
const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { env, encoding: 'utf8' });

// ---- the program in the sessions ----
// Keys: s = one more line of transcript, c = clear and draw everything, as agents do now and then.
const STATUS = '[status-line]';
const program = path.join(work, 'agent-like.mjs');
fs.writeFileSync(program, `
const name = process.argv[2];
let rows = process.stdout.rows, cols = process.stdout.columns, n = 0;
const at = (y, text) => '\\x1b[' + y + ';1H' + text.slice(0, cols - 1) + '\\x1b[K';
const status = () => at(rows - 3, '  ${STATUS} ' + name + ' | 9h 14m');
const footer = () => at(rows - 4, '-'.repeat(cols)) + status() + at(rows - 2, '  context 78%') + at(rows - 1, '  2 files') + at(rows, '  auto mode on');
const bottom = () => rows - 5;
function all() {
  let s = '\\x1b[r\\x1b[2J';
  for (let y = 1; y <= bottom(); y++) s += at(y, '  ' + name + ' line ' + (n + y));
  process.stdout.write(s + footer());
}
function more() {
  n++;
  process.stdout.write('\\x1b[1;' + bottom() + 'r\\x1b[' + bottom() + ';1H\\n\\x1b[r' + at(bottom(), '  ' + name + ' line ' + (n + bottom())) + status());
}
process.stdout.write('\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h');
all();
process.stdout.on('resize', () => { rows = process.stdout.rows; cols = process.stdout.columns; all(); });
process.stdin.setRawMode(true);
process.stdin.on('data', (d) => { for (const key of String(d)) if (key === 's') more(); else if (key === 'c') all(); });
`);
const NAMES = ['one', 'two', 'three'];
const keys = (name, text) => tmux('send-keys', '-t', `=${name}:`, '-l', text);

// ---- the browser ----
const binary = process.env.CHROMIUM || 'chromium';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-resize-'));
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
      await until(`${frame(name)}?.contentWindow.term?.buffer.active.type === 'alternate'`);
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

// ---- the comparison ----
async function problems(page, name) {
  const x = await page.screen(name);
  const pane = tmux('capture-pane', '-p', '-t', `=${name}:`).replace(/\n$/, '').split('\n').map((l) => l.trimEnd());
  const size = tmux('display-message', '-p', '-t', `=${name}:`, '#{pane_width}x#{pane_height}').trim();
  const clients = tmux('list-clients', '-t', '=' + name, '-F', '#{client_width}x#{client_height}').trim().split('\n');
  const found = [];
  const differ = pane.filter((line, y) => line !== x.lines[y]).length;
  const copies = x.lines.filter((l) => l.includes(STATUS)).length;
  if (differ) found.push(`${differ} of ${pane.length} rows differ from tmux`);
  if (copies !== 1) found.push(`the status line is there ${copies} times`);
  if (x.history) found.push(`${x.history} rows of history in the alternate screen`);
  if (!clients.includes(`${x.cols}x${x.rows}`)) found.push(`xterm is ${x.cols}x${x.rows}, tmux has ${clients.join(' ')}`);
  if (size !== `${x.cols}x${x.rows - 1}`) found.push(`xterm is ${x.cols}x${x.rows}, the pane is ${size}`); // tmux's status row
  return found;
}
// Redraws travel through tmux and back: a state counts once it stays.
async function settled(page, name) {
  let found;
  for (let i = 0; i < 12; i++) {
    await sleep(150);
    found = await problems(page, name);
    if (!found.length) return found;
  }
  return found;
}

const SMALL = [1390, 731], TALL = [1390, 1600];
let failures = 0;
try {
  for (const name of NAMES) tmux('new-session', '-d', '-s', name, '-x', '200', '-y', '50', process.execPath, program, name);
  const page = await openPage(...SMALL);
  const talk = (name, n) => keys(name, 's'.repeat(n));
  const scenarios = {
    // The report: opened in a small window, some output, a taller window, the agent clears.
    async grow() { await page.open('one'); await talk('one', 10); await sleep(400); await page.size(...TALL); await sleep(500); keys('one', 'c'); await talk('one', 3); },
    async tabs() {
      for (const name of NAMES) await page.open(name);
      for (let i = 0; i < 30; i++) { await page.show(NAMES[i % 3]); if (i % 4 === 0) talk(NAMES[(i + 1) % 3], 3); await sleep(20); }
    },
    async 'resize-storm'() { for (let i = 0; i < 80; i++) { await page.size(900 + (i * 37) % 600, 700 + (i * 53) % 900); if (i % 8 === 0) talk(NAMES[i % 3], 4); await sleep(12); } await page.size(...TALL); },
    async hidden() {
      await page.show('two'); await sleep(300); await page.size(...SMALL); talk('one', 20); await sleep(400);
      await page.show('three'); await page.size(...TALL); talk('one', 20); keys('one', 'c'); await sleep(400);
    },
    async 'odd-frames'() {
      await page.show('one');
      for (const css of ['height:0', 'width:0', 'height:20px', 'display:none']) {
        await page.evaluate(`(() => { const f = ${page.frame('one')}; f.dataset.was = f.style.cssText; f.style.cssText += ';${css}'; })()`);
        await sleep(150); talk('one', 5); await sleep(150);
        await page.evaluate(`(() => { const f = ${page.frame('one')}; f.style.cssText = f.dataset.was; })()`);
        await sleep(200); keys('one', 'c'); talk('one', 2);
      }
    },
    async split() {
      for (let i = 0; i < 4; i++) { await page.show(NAMES[i % 3]); await page.wb(`wb.split('${i % 2 ? 'bottom' : 'right'}')`); await sleep(150); talk('one', 3); }
      await page.wb('wb.setMode("windows")'); await sleep(300); await page.wb('wb.setMode("tiles")'); await sleep(300);
      // Back to one pane: closed tabs are opened again in the pane that is left.
      await page.wb(`for (const tab of wb.terminalTabs()) wb.closeTab(tab.id, { force: true });`); await sleep(300);
      for (const name of NAMES) await page.open(name);
    },
    async font() { await page.show('one'); for (const px of [10, 20, 12, 17, 14]) { await page.font(px); talk('one', 2); await sleep(60); } keys('one', 'c'); talk('one', 3); },
    async 'lost-size'() { // tmux never hears of a size; the page has to notice when it is shown again
      await page.show('one'); await sleep(400);
      const tty = tmux('list-clients', '-t', '=one', '-F', '#{client_tty}').trim();
      execFileSync('stty', ['-F', tty, 'rows', '30', 'cols', '90']);
      await sleep(300); await page.show('two'); await sleep(300); await page.show('one'); await sleep(600);
    },
    async reconnect() {
      await page.show('one');
      await page.evaluate(`${page.frame('one')}.contentWindow.term && (() => { const w = ${page.frame('one')}.contentWindow; w.gdOld = w.term; })()`);
      const pid = tmux('list-clients', '-t', '=one', '-F', '#{client_pid}').trim();
      process.kill(Number(pid), 'SIGKILL'); // ttyd closes the socket; the page connects again
      await sleep(1500);
      if (!tmux('list-clients', '-t', '=one').trim()) await page.evaluate(`${page.frame('one')}.contentDocument.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }))`);
      await sleep(1500); await page.size(...SMALL); await sleep(300); await page.size(...TALL); await sleep(300); keys('one', 'c'); talk('one', 3);
    },
    async 'two-screens'() {
      const phone = await openPage(390, 844, true);
      await phone.open('one'); talk('one', 5);
      const there = await settled(phone, 'one');
      if (there.length) throw new Error('on the phone: ' + there.join('; '));
      await phone.close(); await sleep(300);
    },
  };
  for (const [name, run] of Object.entries(scenarios)) {
    if (only.length && !only.includes(name) && name !== 'grow') continue;
    const report = [];
    try {
      await run();
      for (const session of name === 'grow' ? ['one'] : NAMES) {
        const there = await page.evaluate(`!!${page.frame(session)}`);
        if (!there) await page.open(session);
        await page.show(session);
        for (const text of await settled(page, session)) report.push(`${session}: ${text}`);
      }
    } catch (e) { report.push(e.message); }
    if (out) { await page.show('one'); await sleep(200); await page.shot(`${out}-${name}.png`); }
    failures += report.length;
    console.log(`${report.length ? 'FAIL' : 'ok  '} ${name}${report.map((r) => '\n       ' + r).join('')}`);
  }
  for (const text of exceptions) { failures++; console.log('FAIL exception: ' + text); }
  console.log(failures ? `${failures} findings` : 'clean');
  process.exitCode = failures ? 1 : 0;
} catch (e) {
  console.error('ui-terminal-resize-check: ' + e.stack);
  process.exitCode = 2;
}
process.exit();
