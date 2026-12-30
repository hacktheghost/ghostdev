#!/usr/bin/env node
// A machine added by its SSH address, in a browser: the checks one by one, the key that has to be
// accepted, a terminal there, the tunnel killed and back, a refused sign-in, removal.
//
//   scripts/ui-stack.sh --open --demo --ttyd --fake-clis --fake-ssh -- node scripts/ui-ssh-machines-check.mjs [--out PREFIX]
//
// ssh is a stand-in (server/test/helpers/fake-ssh.js) and the other machine a folder; the server
// started there, the copy that is sent, tmux and the terminal are real. At 1440 px and 390 px.
// Screenshots: PREFIX-refused.png, -key.png, -added.png, -terminal.png, -down.png, -attention.png,
//   -back.png, -phone-key.png, -phone-terminal.png
// Real SSH, real networks and Safari are not covered.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { UI_STACK_ORIGIN: origin, UI_STACK_TTYD: ttyd, UI_STACK_SSH_DIR: closet } = process.env;
if (!origin || ttyd !== '1' || !closet) { console.error('ui-ssh-machines-check: run it through scripts/ui-stack.sh --open --demo --ttyd --fake-clis --fake-ssh -- ...'); process.exit(2); }
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : path.join(os.tmpdir(), 'ghostdev-ssh-machines');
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
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-ssh-machines-'));
const child = spawn(chromium(), ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
  '--disable-background-networking', '--password-store=basic', '--force-color-profile=srgb', ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'],
{ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true });
process.on('exit', () => {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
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
// What a page of a phone must not have: something wider than the screen, controls too small.
const OVERFLOW = `(() => { const w = document.documentElement.clientWidth; const bad = [...document.querySelectorAll('#sidebar *, dialog[open], dialog[open] *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > w + 1 && !el.closest('.item-actions'); }); return document.documentElement.scrollWidth > w ? 'the page scrolls sideways' : bad.slice(0, 3).map((el) => el.className || el.tagName).join(', '); })()`;
const SMALL = (scope) => `[...document.querySelectorAll('${scope}')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.height < 43.5 || r.width < 43.5); }).map((el) => (el.id || el.className) + ' ' + Math.round(el.getBoundingClientRect().width) + 'x' + Math.round(el.getBoundingClientRect().height)).join(', ')`;


const DIALOG = '#machines-dialog';
const step = (name) => `document.querySelector('.mc-step[data-step="${name}"]')?.dataset.state`;
const mode = (next) => fs.writeFileSync(path.join(closet, 'mode.json'), JSON.stringify(next));
const calls = () => fs.readFileSync(path.join(closet, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const tunnel = () => calls().filter((c) => c.args.includes('-L') && alive(c.pid)).pop();
const known = () => { try { return fs.readFileSync(path.join(closet, 'known_hosts'), 'utf8'); } catch { return ''; } };
const fill = (address) => `(() => { document.querySelector('#mc-ssh-address').value = ${JSON.stringify(address)}; })()`;
const machineState = "document.querySelector('#machines-dialog .mc-state')?.dataset.state";
const api = async (call, body) => { const r = await fetch(`${origin}/api/${call}`, body ? { method: 'POST', headers: { 'X-Ghostdev': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); if (!r.ok) throw new Error(`${call}: ${await r.text()}`); return r.json(); };

async function main() {
  const home = await page({ width: 1440, height: 900 });
  await home.goto(origin);
  await home.until('the app', READY);
  await home.eval(OPEN(true));
  await home.press('#mc-way-ssh');
  await home.until('the address field', home.seen('#mc-ssh-address'));

  // ---- what goes wrong is said at its step ----
  await home.eval(fill('-oProxyCommand=id'));
  await home.press('#mc-ssh-submit');
  await home.until('the refusal of an option', "document.querySelector('#mc-ssh-error').innerText.includes('not an SSH address')");
  expect('an address that is an option is refused, and ssh is not run', !fs.existsSync(path.join(closet, 'log')));
  mode({ down: true });
  await home.eval(fill('ada@closet'));
  await home.press('#mc-ssh-submit');
  await home.until('the machine that is off', `${step('reach')} === 'failed' && document.querySelector('#mc-ssh-error').innerText.includes('Connection refused')`);
  mode({});

  // ---- the key ----
  await home.press('#mc-ssh-submit');
  await home.until('the key of the machine', home.seen('#mc-fingerprint'));
  expect('the fingerprint is shown and nothing is trusted yet', /SHA256:\S{43}/.test(await home.eval("document.querySelector('#mc-fingerprint').textContent")) && known() === '');
  await home.eval("document.querySelector('#mc-key-accept').scrollIntoView({ block: 'center' })");
  await home.shot('key');
  const phone = await page({ width: 390, height: 844, phone: true });
  await phone.goto(origin);
  await phone.until('the app on the phone', READY);
  await phone.eval(OPEN(true));
  await phone.click('#mc-way-ssh');
  await phone.eval(fill('ada@closet'));
  await phone.click('#mc-ssh-submit');
  await phone.until('the key on the phone', phone.seen('#mc-fingerprint'));
  await phone.shot('phone-key');
  expect('phone: nothing wider than the screen', !(await phone.eval(OVERFLOW)), await phone.eval(OVERFLOW));
  expect('phone: buttons a finger can reach', !(await phone.eval(SMALL('#machines-dialog button, #machines-dialog input'))), await phone.eval(SMALL('#machines-dialog button, #machines-dialog input')));
  await phone.eval(`document.querySelector('${DIALOG}').close()`);

  // A sign-in that would need a password: said, not asked.
  mode({ noAuth: true });
  await home.press('#mc-key-accept');
  await home.until('the refused sign-in', `${step('hostkey')} === 'done' && ${step('signin')} === 'failed'`);
  await home.eval("document.querySelector('#mc-ssh-error').scrollIntoView({ block: 'center' })");
  await home.shot('refused');
  expect('a password is never asked for', !(await home.eval(`!!document.querySelector('${DIALOG} input[type=password]')`)) && (await home.eval("document.querySelector('#mc-ssh-error').innerText")).includes('ssh-copy-id'));
  expect('one key was written, the accepted one', known().trim().split('\n').length === 1);
  mode({});
  await home.press('#mc-ssh-submit');
  await home.until('the machine to be connected', `(${machineState}) === 'online'`, 60000);
  await home.shot('added');
  expect('the machine is in the list by its address', (await home.eval(`document.querySelector('${DIALOG} .mc-list').innerText`)).includes('ssh://ada@closet'));
  await home.eval(`document.querySelector('${DIALOG}').close()`);

  // ---- a terminal there ----
  const id = (await api('machines')).machines[0].id;
  await api(`machines/call?machine=${id}&call=/projects/add`, { path: 'demo' });
  const project = (await api(`machines/call?machine=${id}&call=/projects`))[0];
  await api(`machines/call?machine=${id}&call=/workspaces/create`, { projectId: project.id, name: 'Fix the till', agent: 'shell' });
  const row = "[...document.querySelectorAll('#machine-tree .is-workspace')].find((el) => el.textContent.includes('Fix the till'))";
  await home.until('the workspace in the sidebar', `!!(${row})`);
  await home.eval(`${row}.click()`);
  await home.until('its terminal', `document.querySelector('iframe.terminal[src^="term/?machine="]') && ${terminalText}.trim().length > 0`, 60000);
  await home.eval(type('echo remote-$((40+2)); echo $HOME\r'));
  await home.until('what was typed', `${terminalText}.includes('remote-42') && ${terminalText}.replace(/\\n/g, '').includes(${JSON.stringify(path.join(closet, 'home'))})`);
  let asked = '', size = [];
  for (let i = 0; i < 20 && (!asked || asked !== size.join(' ')); i++) {
    await home.eval(type('clear; stty size\r'));
    await sleep(500);
    size = await home.eval(`(() => { const t = ${FRAME}.contentWindow.term; return [t.rows - 1, t.cols]; })()`);
    asked = (/^\d+ \d+$/m.exec(await home.eval(terminalText)) || [''])[0];
  }
  expect('a terminal of the machine answers, with the size of the pane here', asked === size.join(' '), `${asked} for ${size.join(' ')}`);
  await home.eval(type('KEPT=yes-still; clear; echo ready\r'));
  await home.shot('terminal');

  // ---- the tunnel is killed ----
  const server = JSON.parse(fs.readFileSync(path.join(closet, 'home', '.ghostdev', 'remote', 'server.json'), 'utf8'));
  mode({ noAuth: true });
  const old = tunnel().pid;
  process.kill(old, 'SIGKILL');
  await home.until('the sidebar to say it', "document.querySelector('#machine-tree .is-machine')?.classList.contains('is-off')");
  await home.shot('down');
  await home.eval(OPEN());
  await home.until('what the user has to do', `(${machineState}) === 'attention' && document.querySelector('${DIALOG} .mc-row').innerText.includes('ssh-add')`);
  await home.shot('attention');
  expect('its server and its sessions stay meanwhile', alive(server.pid));
  mode({});
  await home.press(`${DIALOG} .mc-buttons .iconbtn`);
  await home.until('the machine to be back', `(${machineState}) === 'online'`, 60000);
  await home.eval(`document.querySelector('${DIALOG}').close()`);
  // And once more without anybody doing anything.
  process.kill(tunnel().pid, 'SIGKILL');
  await sleep(300);
  await home.until('it to come back by itself', "document.querySelector('#machine-tree .is-machine') && !document.querySelector('#machine-tree .is-machine').classList.contains('is-off')", 60000);
  await home.until('the terminal to attach again', `${FRAME}?.contentDocument.documentElement.dataset.state === 'attached'`, 60000);
  await home.eval(type('echo $KEPT\r'));
  await home.until('the same shell', `${terminalText}.includes('yes-still')`, 45000);
  expect('after the cut the same shell goes on, over another tunnel', tunnel().pid !== old);
  await home.shot('back');

  // Open already on a phone that had nothing to show before.
  if (await phone.eval("document.querySelector('#nav-toggle').getAttribute('aria-expanded')") !== 'true') await phone.click('#nav-toggle');
  await phone.until('the machine in the drawer', phone.seen('#machine-tree .is-workspace'));
  await phone.eval(`${row}.click()`);
  await phone.until('the terminal on the phone', `${terminalText}.trim().length > 0`, 45000);
  await phone.eval(type('echo phone-$((40+3))\r'));
  await phone.until('what the phone typed', `${terminalText}.includes('phone-43')`);
  await phone.shot('phone-terminal');
  expect('phone: the terminal of the machine answers', true);

  // ---- in the other languages, and removed ----
  for (const [lang, word] of [['es', 'Por SSH'], ['pt', 'Por SSH'], ['fr', 'Par SSH']]) {
    await home.eval(`import('/js/i18n/index.js').then((m) => m.setLang('${lang}'))`);
    await home.eval(OPEN(true));
    await home.until(`the form in ${lang}`, home.seen('#mc-way-ssh'));
    expect(`the form speaks ${lang}`, (await home.eval("document.querySelector('#mc-way-ssh').textContent")) === word);
    await home.eval(`document.querySelector('${DIALOG}').close()`);
    await sleep(200);
  }
  await home.eval("import('/js/i18n/index.js').then((m) => m.setLang('en'))");
  const last = tunnel().pid;
  await home.eval(OPEN());
  await home.click(`${DIALOG} .mc-buttons .danger`);
  await home.until('the question', "document.querySelectorAll('dialog[open]').length === 2");
  await home.eval("[...document.querySelectorAll('dialog[open] .btn.danger')].pop().click()");
  await home.until('the sidebar without it', "document.querySelector('#side-machines').hidden");
  for (let i = 0; i < 100 && (alive(last) || alive(server.pid)); i++) await sleep(100);
  expect('removing it ends the tunnel and the server there', !alive(last) && !alive(server.pid));
  for (const [who, p] of [['this machine', home], ['the phone', phone]]) expect(`no errors in the console of ${who}`, p.errors.length === 0, p.errors.slice(0, 5).join(' | '));
}

main().then(() => process.exit(failures.length ? 1 : 0), (e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
