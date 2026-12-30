#!/usr/bin/env node
// Several machines in a browser: two throwaway stacks play two computers. The first one adds
// the second, opens a terminal there and types into it; the second goes away and comes back.
//
//   scripts/ui-stack.sh --open --demo --ttyd --fake-agent --fake-clis -- node scripts/ui-machines-check.mjs [--out PREFIX]
//
// The second stack ("attic") is started here. Between the two there is a plug that can be
// pulled. At 1440 px and then at 390 px with touch. Screenshots:
//   PREFIX-code.png, -added.png, -new.png, -terminal.png, -changes.png, -inbox.png, -chat.png,
//   -down.png, -settings-down.png, -local.png, -back.png, -phone-*.png, -removed.png
// This is desktop Chromium on one computer: real networks, https and Safari are not covered.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { UI_STACK_ORIGIN: origin, UI_STACK_TTYD: ttyd } = process.env;
if (!origin || ttyd !== '1') { console.error('ui-machines-check: run it through scripts/ui-stack.sh --open --demo --ttyd --fake-agent --fake-clis -- ...'); process.exit(2); }
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : path.join(os.tmpdir(), 'ghostdev-machines');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const expect = (what, ok, detail = '') => { if (!ok) failures.push(what); console.log(`${ok ? 'ok' : 'FAILED'}: ${what}${ok || !detail ? '' : ` (${detail})`}`); };

function chromium() {
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  const cached = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-/.test(d)).flatMap((d) => ['chrome-linux64', 'chrome-linux'].map((s) => path.join(cache, d, s, 'chrome'))) : [];
  const onPath = (process.env.PATH || '').split(':').flatMap((d) => ['chromium', 'google-chrome'].map((n) => path.join(d, n)));
  const found = [process.env.CHROMIUM, ...onPath, ...cached].find((f) => f && fs.existsSync(f));
  if (!found) throw new Error('no Chromium: set CHROMIUM');
  return found;
}
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-machines-'));
const child = spawn(chromium(), ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
  '--disable-background-networking', '--password-store=basic', '--force-color-profile=srgb', ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'],
{ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true });
let attic = null;
process.on('exit', () => {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
  if (attic) attic.kill();
  for (let i = 0; i < 20; i++) { try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { execFileSync('sleep', ['0.1']); } }
});

// ---- the DevTools protocol, as much as this needs ----
const pending = new Map(), listeners = [];
let nextId = 1, buffer = Buffer.alloc(0);
child.stdio[4].on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (let end; (end = buffer.indexOf(0)) !== -1;) {
    const m = JSON.parse(buffer.subarray(0, end).toString());
    buffer = buffer.subarray(end + 1);
    if (m.id) { const w = pending.get(m.id); pending.delete(m.id); if (m.error) w.reject(new Error(`${w.method}: ${m.error.message}`)); else w.resolve(m.result); }
    else for (const fn of listeners) fn(m);
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject, method }); child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0'); });

async function page({ width, height, phone }) {
  const { browserContextId } = await cdp('Target.createBrowserContext');
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp(method, params, sessionId);
  const p = { errors: [], sockets: [], requests: [] };
  listeners.push((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') p.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') p.errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && m.params.entry.source !== 'network') p.errors.push(m.params.entry.text);
    else if (m.method === 'Network.webSocketCreated') p.sockets.push(m.params.url);
    else if (m.method === 'Network.requestWillBeSent') p.requests.push(m.params.request.url);
    else if (m.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true });
  });
  await Promise.all([send('Page.enable'), send('Runtime.enable'), send('Network.enable'), send('Log.enable')]);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: phone ? 2 : 1, mobile: !!phone });
  if (phone) await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  Object.assign(p, {
    send,
    goto: (url) => send('Page.navigate', { url }),
    async eval(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    },
    async until(what, expression, ms = 30000) {
      const end = Date.now() + ms;
      for (;;) {
        const value = await p.eval(expression).catch(() => null);
        if (value) return value;
        if (Date.now() > end) { await p.shot('failed').catch(() => {}); throw new Error(`timed out waiting for ${what}; on screen: ${await p.eval('document.body.innerText.slice(0, 400)').catch(() => '?')}; errors: ${p.errors.slice(0, 5).join(' | ')}`); }
        await sleep(100);
      }
    },
    seen: (selector) => `(() => { const el = document.querySelector(${JSON.stringify(selector)}); const r = el && el.getBoundingClientRect(); return !!r && r.width > 0 && r.height > 0; })()`,
    async click(selector) { await p.until(selector, p.seen(selector)); await p.eval(`document.querySelector(${JSON.stringify(selector)}).click()`); },
    // A real click where the control is, which fails to do anything if something else is there.
    async press(selector) {
      await p.until(selector, p.seen(selector));
      const { x, y } = await p.eval(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    },
    async shot(name) {
      await sleep(350);
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      const file = `${out}-${name}.png`;
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      console.log(`   ${path.resolve(file)}`);
    }
  });
  return p;
}

const READY = 'document.documentElement.dataset.ready === "true" && !!document.querySelector("#topbar")';
const OPEN = (add) => `import('/js/machines/dialog.js').then((m) => m.openMachines(${add ? '{ add: true }' : ''}))`;
// The terminal in view, by its own page: the last one is what is on screen.
const FRAME = "[...document.querySelectorAll('iframe.terminal')].filter((f) => f.contentWindow.term && f.getBoundingClientRect().width > 0 && getComputedStyle(f).visibility !== 'hidden').pop()";
const terminalText = `(() => { const f = ${FRAME}; if (!f) return ''; const b = f.contentWindow.term.buffer.active; let s = ''; for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + '\\n'; return s; })()`;
const type = (text) => `(() => { ${FRAME}.contentWindow.term.input(${JSON.stringify(text)}, true); return true; })()`;
// A drag over the terminal in view, or a drop on it: a file, or a path of this machine's explorer.
const drag = (kind, types) => `(() => { const f = ${FRAME}; const w = f.contentWindow; const d = new w.DataTransfer();
  ${kind === 'path' ? "d.setData('application/x-ghostdev-path', 'demo/greet.js')" : "d.items.add(new w.File(['from home'], 'dropped here.txt'))"};
  for (const type of ${JSON.stringify(types)}) w.document.body.dispatchEvent(new w.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: d }));
  return document.querySelector('.dr-sheet')?.innerText || ''; })()`;
const machineState = "document.querySelector('#machine-tree .is-machine')?.classList.contains('is-off') ? 'off' : document.querySelector('#machine-tree .is-machine') ? 'on' : ''";
// What a page of a phone must not have: something wider than the screen, controls too small.
const OVERFLOW = `(() => { const w = document.documentElement.clientWidth; const bad = [...document.querySelectorAll('#sidebar *, dialog[open], dialog[open] *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > w + 1 && !el.closest('.item-actions'); }); return document.documentElement.scrollWidth > w ? 'the page scrolls sideways' : bad.slice(0, 3).map((el) => el.className || el.tagName).join(', '); })()`;
const SMALL = (scope) => `[...document.querySelectorAll('${scope}')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.height < 43.5 || r.width < 43.5); }).map((el) => (el.id || el.className) + ' ' + Math.round(el.getBoundingClientRect().width) + 'x' + Math.round(el.getBoundingClientRect().height)).join(', ')`;

// The network between the two.
async function createPlug(port) {
  const sockets = new Set();
  let on = true;
  const server = net.createServer((a) => {
    if (!on) { a.destroy(); return; }
    const b = net.connect(port, '127.0.0.1');
    for (const [x, y] of [[a, b], [b, a]]) { sockets.add(x); x.on('error', () => y.destroy()).on('close', () => { sockets.delete(x); y.destroy(); }); }
    a.pipe(b).pipe(a);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, pull() { on = false; for (const s of [...sockets]) s.destroy(); }, back() { on = true; } };
}
const startAttic = () => new Promise((resolve, reject) => {
  attic = spawn(path.join(root, 'scripts', 'ui-stack.sh'), ['--open', '--demo', '--ttyd', '--fake-agent', '--fake-clis', '--label', 'attic'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  attic.stdout.on('data', (d) => { said += d; const m = /^ORIGIN: (\S+)$[^]*^WORK: (\S+)$/m.exec(said); if (m) resolve(m.slice(1)); });
  attic.on('exit', (code) => reject(new Error(`the second stack stopped (${code})`)));
});

async function main() {
  const [there, work] = await startAttic();
  // The stand-in for Claude Code there: hooks and a transcript, no model behind it.
  fs.writeFileSync(path.join(work, 'bin', 'claude'), `#!/bin/sh
case "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac
settings=""
while [ $# -gt 0 ]; do case "$1" in --settings) settings="$2"; shift;; esac; shift; done
export GHOSTDEV_FAKE_TRANSCRIPT=1 GHOSTDEV_FAKE_REPLY='The attic says hello.'
exec '${process.execPath}' '${path.join(root, 'server', 'test', 'fake-agent.js')}' --agent \${settings:+--settings "$settings"}
`, { mode: 0o755 });
  const plug = await createPlug(Number(new URL(there).port));
  const api = async (base, call, body) => { const r = await fetch(`${base}/api/${call}`, body ? { method: 'POST', headers: { 'X-Ghostdev': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); if (!r.ok) throw new Error(`${call}: ${await r.text()}`); return r.json(); };
  await api(there, 'projects/add', { path: 'demo' });
  await api(origin, 'projects/add', { path: 'demo' });
  await api(origin, 'workspaces/create', { kind: 'dir', path: '.', name: 'Local notes', agent: 'shell' });

  // ---- the other machine shows a line, this one takes it ----
  const other = await page({ width: 1280, height: 900 });
  await other.goto(there);
  await other.until('the app of the other machine', READY);
  await other.eval(OPEN());
  await other.click('#mc-allow');
  await other.until('the line', other.seen('#mc-line'));
  await other.shot('code');
  const line = await other.eval("document.querySelector('#mc-line').textContent");
  expect('the line is the address and a code', line.startsWith(`${there}/#gd-`), line);

  const home = await page({ width: 1440, height: 900 });
  await home.goto(origin);
  await home.until('the app', READY);
  expect('nothing about machines before there is one', await home.eval("document.querySelector('#side-machines').hidden"));
  await home.press('#settings-button');
  await home.press('#settings-tab-remote');
  await home.press('#set-machines');
  await home.click('#mc-add');
  await home.eval(`(() => { const el = document.querySelector('#mc-address'); el.value = ${JSON.stringify(line.replace(there, plug.url))}; el.dispatchEvent(new Event('input')); })()`);
  await home.click('#mc-submit');
  await home.until('the machine to be connected', "document.querySelector('#machines-dialog .mc-state')?.dataset.state === 'online'");
  await other.until('the other machine to say so', "document.querySelectorAll('#machines-dialog .mc-list li').length === 1");
  await home.shot('added');
  await home.eval("document.querySelector('#machines-dialog').close()");
  await home.until('its project in the sidebar', "[...document.querySelectorAll('#machine-tree .item-name')].map((e) => e.textContent).join().startsWith('attic,demo')");
  expect('the sidebar shows the machine with its project', true);

  // ---- a workspace there, made here ----
  const machine = (await api(origin, 'machines')).machines[0].id;
  await home.eval("import('/js/workspaces/new-dialog.js').then((m) => m.openNewWorkspace())");
  await home.until('the machines to choose from', "document.querySelectorAll('#nw-machine option').length === 2");
  await home.eval(`(() => { const s = document.querySelector('#nw-machine'); s.value = '${machine}'; s.dispatchEvent(new Event('change')); })()`);
  await home.until('its agents and projects', "document.querySelector('#nw-project').selectedOptions[0]?.textContent === 'demo' && document.querySelectorAll('#nw-agent option').length > 1");
  await home.eval("(() => { const a = document.querySelector('#nw-agent'); a.value = 'shell'; a.dispatchEvent(new Event('change')); const n = document.querySelector('#nw-name'); n.value = 'Fix the till'; n.dispatchEvent(new Event('input')); })()");
  await home.shot('new');
  await home.click('#nw-create');
  await home.until('a terminal of the other machine', `document.querySelector('iframe.terminal[src^="term/?machine="]') && ${terminalText}.trim().length > 0`, 60000);
  const [ws] = await api(there, 'workspaces');
  expect('the workspace is on the other machine and nowhere else', ws?.name === 'Fix the till' && (await api(origin, 'workspaces')).every((w) => w.name !== 'Fix the till'));
  // A short prompt: bash paints a prompt of several rows over the last output when the pane
  // grows, which it does here whenever the desktop takes the session back from the phone.
  await home.eval(type("PS1='$ '\r"));
  await home.eval(type('echo remote-$((40+2))\r'));
  await home.until('what was typed', `${terminalText}.includes('remote-42')`);
  expect('a terminal of the other machine answers what is typed here', true);
  await home.eval(type('clear; stty size; pwd\r'));
  await home.until('the size and the folder there', `/^\\d+ \\d+$/m.test(${terminalText}) && ${terminalText}.includes('fix-the-till')`);
  // Files: one dropped here arrives there; a path of this machine is refused, and says why.
  const refused = await home.eval(drag('path', ['dragenter', 'dragover']));
  expect('a path of this machine is not for a session of another one', /another machine/.test(refused), refused);
  await home.shot('drag-elsewhere');
  await home.eval(type('clear; cat '));
  const over = await home.eval(drag('file', ['dragenter', 'dragover', 'drop']));
  expect('a file is', /drop to give/i.test(over) || over === '', over);
  await home.until('the path in the terminal there', `/inbox\\/dropped here\\.txt/.test(${terminalText}.replace(/\\n/g, ''))`);
  await home.eval(type('\r'));
  await home.until('the file on the other machine', `${terminalText}.includes('from home')`);
  await home.shot('dropped-there');
  // Asked again while the page settles; the status line of tmux takes one row.
  let asked = '', size = [];
  for (let i = 0; i < 20; i++) {
    await home.eval(type('clear; stty size\r'));
    await sleep(500);
    size = await home.eval(`(() => { const t = ${FRAME}.contentWindow.term; return [t.rows - 1, t.cols]; })()`);
    asked = (/^\d+ \d+$/m.exec(await home.eval(terminalText)) || [''])[0];
    if (asked === size.join(' ')) break;
  }
  expect('it has the size of the pane here', asked === size.join(' '), `${asked} for ${size.join(' ')}`);
  await home.eval(type('echo changed >> README.md\r'));
  await home.shot('terminal');
  await home.eval("import('/js/panels/host.js').then((m) => m.open('changes'))");
  await home.until('the changes there', "document.querySelector('#right-body')?.innerText.includes('README.md')");
  await home.shot('changes');
  expect('its changes show up in the panel', true);
  expect('panels that would show this machine are not offered', !(await home.eval("!!document.querySelector('#panel-tab-files, #panel-tab-preview, #panel-tab-messages, #panel-tab-agent-browser')")));

  // ---- what needs the user there is heard here ----
  await api(there, 'workspaces/create', { projectId: ws.projectId, name: 'Broken run', agent: 'fake', prompt: 'exit:3' });
  await home.until('the news in the inbox', "(() => { document.querySelector('#inbox-pop').matches(':popover-open') || document.querySelector('#inbox-pop').showPopover(); return [...document.querySelectorAll('#inbox-list .notice.level-error')].some((el) => el.textContent.includes('Broken run') && el.textContent.includes('attic')); })()", 60000);
  await home.shot('inbox');
  expect('the inbox says what failed there, and where', true);
  await home.eval("document.querySelector('#inbox-pop').hidePopover()");

  // ---- the chat of an agent there ----
  await api(there, 'workspaces/create', { projectId: ws.projectId, name: 'Talk', agent: 'claude' });
  const talk = `[...document.querySelectorAll('#machine-tree .is-workspace')].find((el) => el.textContent.includes('Talk'))`;
  await home.until('its agent, ready', `(() => { const el = ${talk}; if (!el) return false; el.click(); return ${terminalText}.includes('fake>'); })()`, 45000);
  // Its record exists once it has answered something.
  await home.eval(type('say hello\r'));
  await home.until('its first answer', `${talk}.textContent.includes('Finished')`);
  await home.until('the chat', "(() => { const input = [...document.querySelectorAll('.cv-input')].find((el) => el.offsetParent); if (input) return true; [...document.querySelectorAll('.cv-switch')].find((b) => b.offsetParent)?.click(); return false; })()");
  await home.eval("(() => { const i = [...document.querySelectorAll('.cv-input')].find((el) => el.offsetParent); i.value = 'hello from here'; i.dispatchEvent(new Event('input', { bubbles: true })); [...document.querySelectorAll('.cv-send')].find((el) => el.offsetParent).click(); })()");
  await home.until('the answer in the chat', "(() => { const all = [...document.querySelectorAll('.cv-thread, .cv-list, .cv')].map((el) => el.textContent).join(' '); return all.includes('hello from here') && all.split('hello from here').pop().includes('The attic says hello.'); })()");
  await home.shot('chat');
  expect('the chat sends to an agent there and shows its answer', true);
  await home.eval("[...document.querySelectorAll('#machine-tree .is-workspace')].find((el) => el.textContent.includes('Fix the till')).click()");
  await home.until('the terminal again', `${terminalText}.includes('README.md')`);

  // ---- the phone, while everything is up ----
  const phone = await page({ width: 390, height: 844, phone: true });
  await phone.goto(origin);
  await phone.until('the app on the phone', READY);
  await phone.click('#nav-toggle');
  await phone.until('the machine in the drawer', phone.seen('#machine-tree .is-workspace'));
  await phone.shot('phone-sidebar');
  expect('phone: nothing wider than the screen in the sidebar', !(await phone.eval(OVERFLOW)), await phone.eval(OVERFLOW));
  expect('phone: rows a finger can reach', !(await phone.eval(SMALL('#machine-tree .item'))), await phone.eval(SMALL('#machine-tree .item')));
  await phone.eval("[...document.querySelectorAll('#machine-tree .is-workspace')].find((el) => el.textContent.includes('Fix the till')).click()");
  await phone.until('the terminal on the phone', `${terminalText}.trim().length > 0`, 45000);
  await phone.eval(type('echo phone-$((40+3))\r'));
  await phone.until('what the phone typed', `${terminalText}.includes('phone-43')`);
  expect('phone: the terminal of the other machine answers', true);
  await phone.shot('phone-terminal');
  await phone.eval(OPEN(true));
  await phone.until('the dialog on the phone', phone.seen('#mc-submit'));
  await phone.shot('phone-settings');
  expect('phone: nothing wider than the screen in the dialog', !(await phone.eval(OVERFLOW)), await phone.eval(OVERFLOW));
  expect('phone: buttons a finger can reach', !(await phone.eval(SMALL('#machines-dialog button, #machines-dialog input'))), await phone.eval(SMALL('#machines-dialog button, #machines-dialog input')));
  await phone.eval("document.querySelector('#machines-dialog').close()");
  await phone.eval("import('/js/workspaces/new-dialog.js').then((m) => m.openNewWorkspace())");
  await phone.until('the machine field', phone.seen('#nw-machine'));
  await phone.shot('phone-new');
  expect('phone: nothing wider than the screen in the new workspace', !(await phone.eval(OVERFLOW)), await phone.eval(OVERFLOW));
  await phone.eval("document.querySelector('#new-workspace').close()");

  // ---- it goes away and comes back ----
  plug.pull();
  await home.until('the sidebar to say it is gone', `(${machineState}) === 'off'`);
  await home.until('the terminal to say it', `/disconnected|not connected/.test(${terminalText})`);
  await home.shot('down');
  expect('its workspaces stay in the sidebar', await home.eval("[...document.querySelectorAll('#machine-tree .item-name')].some((el) => el.textContent === 'Fix the till')"));
  await home.eval(OPEN());
  await home.until('the reason', "document.querySelector('#machines-dialog .mc-state')?.dataset.state === 'offline'");
  await home.shot('settings-down');
  await home.eval("document.querySelector('#machines-dialog').close()");
  const t0 = Date.now();
  await home.eval("[...document.querySelectorAll('#ws-tree .is-workspace')].find((el) => el.textContent.includes('Local notes')).click()");
  await home.until('the local terminal', `document.querySelector('iframe.terminal[src^="tty/"]') && ${terminalText}.trim().length > 0`);
  const took = Date.now() - t0;
  await home.shot('local');
  expect('this machine works meanwhile', took < 8000, `${took} ms`);
  await phone.until('the phone to say it too', `/disconnected|not connected/.test(${terminalText})`);
  await phone.click('#nav-toggle');
  await phone.shot('phone-down');
  expect('phone: nothing wider than the screen with the reason', !(await phone.eval(OVERFLOW)), await phone.eval(OVERFLOW));
  plug.back();
  await home.until('the machine to be back', `(${machineState}) === 'on'`, 90000);
  await home.eval("[...document.querySelectorAll('#machine-tree .is-workspace')].find((el) => el.textContent.includes('Fix the till')).click()");
  await home.until('the same terminal', `${terminalText}.includes('README.md') && ${FRAME}.contentDocument.documentElement.dataset.state === 'attached'`, 45000);
  await home.eval(type('echo back-$((40+4))\r'));
  await home.until('an answer after the cut', `${terminalText}.includes('back-44')`, 45000);
  expect('after the cut the same terminal goes on by itself', true);
  await home.shot('back');
  // The connection of this page dies without a word: open, and carrying nothing.
  await fetch(new URL('/__proxy/stall', origin), { method: 'POST' });
  await home.eval(type('lost\r'));
  await sleep(12000);
  await home.eval(type('echo alive-$((50+5))\r'));
  await home.until('an answer after a silent end', `${terminalText}.includes('alive-55')`, 20000);
  expect('a connection that died without a word is noticed, and made again', true);
  await home.send('Page.reload');
  await sleep(500);
  await home.until('the app after a reload', READY);
  await home.until('the terminal after a reload', `${terminalText}.includes('back-44')`, 45000);
  expect('a reload opens the same workspace again', true);

  // ---- removed ----
  await home.eval(OPEN());
  await home.click('#machines-dialog .mc-buttons .danger');
  await home.until('the question', "document.querySelectorAll('dialog[open]').length === 2");
  await home.eval("[...document.querySelectorAll('dialog[open] .btn.danger')].pop().click()");
  await home.until('the sidebar without it', "document.querySelector('#side-machines').hidden");
  await home.until('its terminals closed', "!document.querySelector('iframe.terminal[src^=\"term/\"]')");
  await other.until('the other machine without a guest', "document.querySelectorAll('#machines-dialog .mc-list li').length === 0");
  await home.shot('removed');
  expect('removing it closes its terminals here and its access there', true);
  for (const [who, p] of [['this machine', home], ['the other machine', other], ['the phone', phone]]) expect(`no errors in the console of ${who}`, p.errors.length === 0, p.errors.slice(0, 5).join(' | '));
}

main().then(() => process.exit(failures.length ? 1 : 0), (e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
