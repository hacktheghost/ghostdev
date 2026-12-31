#!/usr/bin/env node
// Remote access in a browser: pairs a "phone" (390 px, touch, a browser context of its own)
// with a computer through a local relay and uses the app there. Run it inside a throwaway stack:
//
//   GHOSTDEV_HOST_BIN=... scripts/ui-stack.sh --relay --open --host-terminal -- node scripts/ui-relay-check.mjs [--out PREFIX]
//
// The computer opens Settings, Remote access and shows the code; the phone opens its link,
// pairs, and gets the app through the relay, with live events and a terminal it types into. The
// relay is taken down and comes back; the phone reloads; the computer unpairs it. Screenshots:
//   PREFIX-code.png, -offer.png, -app.png, -terminal.png, -cut.png, -settings.png,
//   -phones.png, -unpaired.png
// This is desktop Chromium pretending to be a phone: Safari and real networks are not covered.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { UI_STACK_ORIGIN: origin, UI_STACK_RELAY: relay, UI_STACK_RELAY_PID: relayPid, UI_STACK_RELAY_TOKEN: token } = process.env;
if (!origin || !relay) { console.error('ui-relay-check: run it through scripts/ui-stack.sh --relay --open -- ...'); process.exit(2); }
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : path.join(os.tmpdir(), 'ghostdev-relay');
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
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-relay-'));
const child = spawn(chromium(), ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
  '--disable-background-networking', '--password-store=basic', '--force-color-profile=srgb', ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'],
{ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true });
let secondRelay = null;
process.on('exit', () => {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
  if (secondRelay) secondRelay.kill();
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
const OPEN_RELAY = "import('/js/settings/relay.js').then((m) => m.openRelay())";
const terminalText = "(() => { for (const f of document.querySelectorAll('iframe.terminal')) { const term = f.contentWindow.term; if (!term) continue; const b = term.buffer.active; let s = ''; for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + '\\n'; return s; } return ''; })()";
const type = (text) => `(() => { const term = document.querySelector('iframe.terminal').contentWindow.term; term.input(${JSON.stringify(text)}, true); return true; })()`;

async function main() {
  // ---- the computer shows the code ----
  const computer = await page({ width: 1280, height: 900 });
  await computer.goto(origin);
  await computer.until('the app', READY);
  await computer.press('#settings-button');
  await computer.press('#settings-tab-remote');
  await computer.press('#set-relay');
  await computer.until('the relay to be connected', "document.querySelector('.relay-state')?.dataset.state === 'online'");
  await computer.click('#relay-pair');
  await computer.until('the code', computer.seen('.relay-qr'));
  await computer.shot('code');
  // What the picture says, from its own path, is the link of the button next to it.
  const link = await computer.eval(`(async () => {
    let copied = ''; navigator.clipboard.writeText = async (text) => { copied = text; };
    document.querySelector('#relay-copy').click();
    const { qrPath } = await import('/js/core/qr.js');
    return qrPath(copied).path === document.querySelector('.relay-qr path').getAttribute('d') ? copied : 'the picture is another link';
  })()`);
  expect('the code on screen is the link, on the relay, with the secret after the #', link.startsWith(`${relay}/#pair=`), link);

  // ---- the phone scans it ----
  const phone = await page({ width: 390, height: 844, phone: true });
  await phone.goto(link);
  await phone.until('the question', phone.seen('#pair'));
  expect('the secret leaves the address bar at once', await phone.eval('location.href') === `${relay}/`);
  await phone.shot('offer');
  await phone.eval("document.querySelector('#name').value = 'My phone'");
  await phone.click('#pair');
  await phone.until('the app on the phone', READY, 60000);
  await computer.until('the computer to say so', "[...document.querySelectorAll('.relay-phone strong')].some((el) => el.textContent === 'My phone')");
  expect('the phone runs the app through the relay', await phone.eval("fetch('api/healthz').then((r) => r.json()).then((j) => j.ok)"));
  await phone.until('live events', "document.documentElement.dataset.live === 'events'");
  expect('live events arrive', true);
  await phone.shot('app');
  expect('the key of the phone cannot be read by scripts', await phone.eval(`new Promise((resolve) => { const o = indexedDB.open('ghostdev-relay', 1); o.onsuccess = () => { const g = o.result.transaction('kv').objectStore('kv').get('computer'); g.onsuccess = () => {
    crypto.subtle.exportKey('pkcs8', g.result.keys.privateKey).then(() => resolve(false), () => resolve(g.result.keys.privateKey.extractable === false && !('secret' in g.result))); }; }; })`));

  // ---- a terminal ----
  const terminals = await fetch(`${origin}/api/tty/ticket`, { method: 'POST', headers: { 'X-Ghostdev': '1' } }).then((r) => r.ok);
  if (terminals) {
    await phone.until('a terminal', `${terminalText}.trim().length > 0`, 45000);
    await phone.eval(type('echo phone-$((40+2))\r'));
    await phone.until('what was typed on the phone', `${terminalText}.includes('phone-42')`);
    expect('a terminal answers what the phone types', true);
    await phone.shot('terminal');
  } else console.log('skipped: terminals (run the stack with --host-terminal and GHOSTDEV_HOST_BIN)');

  // ---- the relay goes away and comes back ----
  process.kill(Number(relayPid));
  await phone.until('the notice of the cut', phone.seen('#relay-state'));
  await phone.shot('cut');
  if (terminals) await phone.eval(type('echo later-$((40+3))\r'));
  secondRelay = spawn(process.execPath, [path.join(root, 'relay', 'server.js')], { env: { ...process.env, RELAY_PORT: new URL(relay).port, RELAY_TOKENS: token }, stdio: 'ignore' });
  await phone.until('the connection to come back', "!document.querySelector('#relay-state')", 60000);
  if (terminals) {
    await phone.until('what was typed during the cut', `${terminalText}.includes('later-43')`);
    expect('what was typed while the relay was down arrives when it is back', true);
    expect('in the same terminal, which did not reconnect', !(await phone.eval(terminalText)).includes('disconnected'));
  }
  expect('requests work again', await phone.eval("fetch('api/sessions').then((r) => r.ok)"));

  // ---- the phone's own settings, a reload, and unpairing ----
  await phone.eval(OPEN_RELAY);
  await phone.until('the list on the phone', phone.seen('.relay-phone'));
  expect('the phone cannot pair or unpair', !(await phone.eval("!!document.querySelector('#relay-pair, #relay-rotate, .relay-phone button')")));
  await phone.shot('settings');
  await phone.send('Page.reload');
  await sleep(500);
  await phone.until('the app after a reload', READY, 60000);
  expect('a reload connects again without a code', true);
  await computer.shot('phones');
  expect('nothing of the app was asked of the relay in the clear', phone.requests.length > 100 &&
    phone.sockets.length > 0 && phone.sockets.every((url) => url === `${relay.replace('http', 'ws')}/v1/phone`), [...new Set(phone.sockets)].join(' '));
  await computer.click('.relay-phone button');
  await computer.until('the question', computer.seen('dialog[open] .btn.danger'));
  await computer.eval("[...document.querySelectorAll('dialog[open] .btn.danger')].pop().click()");
  await phone.until('the phone to be told', "document.documentElement.dataset.relay === 'start' && !!document.querySelector('.problem')");
  expect('an unpaired phone is out at once and keeps no key', await phone.eval(`new Promise((resolve) => { const o = indexedDB.open('ghostdev-relay', 1); o.onsuccess = () => { const g = o.result.transaction('kv').objectStore('kv').get('computer'); g.onsuccess = () => resolve(g.result === undefined); }; })`));
  await phone.shot('unpaired');
  expect('no errors in the console of the phone', phone.errors.length === 0, phone.errors.slice(0, 5).join(' | '));
  expect('no errors in the console of the computer', computer.errors.length === 0, computer.errors.slice(0, 5).join(' | '));
}

main().then(() => process.exit(failures.length ? 1 : 0), (e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
