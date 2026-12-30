#!/usr/bin/env node
// Look at a page in headless Chromium: open it, wait for a selector, run steps, take
// screenshots at the given widths and report what the browser complained about.
// No dependencies: it speaks the DevTools protocol over --remote-debugging-pipe.
//
//   node scripts/ui-shot.mjs [URL] [options] [steps]
//
// URL defaults to $UI_STACK_URL (set by scripts/ui-stack.sh -- CMD).
//
// Options:
//   --width 1440,390   viewport widths, one pass each (default 1440). Up to 480 px the pass
//                      is a phone: touch, mobile viewport, 844 px high. 390x844 gives one
//                      pass its own height; screenshots are then named PREFIX-390x844.png
//   --touch            every pass is a touch screen with a mobile viewport, whatever its width
//                      (a phone held sideways: --width 844 --height 390 --touch)
//   --height N         viewport height (default 900, phones 844)
//   --out PREFIX       screenshot at the end of each pass: PREFIX-WIDTH.png
//   --full             screenshots of the whole document, not only the viewport
//   --timeout MS       for the whole run (default 60000)
//   --allow REGEX      a failed request or console error that is expected here: leave out
//                      those whose text matches (may be repeated)
//   --chromium PATH    the browser (default $CHROMIUM, then chromium on PATH)
//   --no-sandbox       pass --no-sandbox to Chromium (containers without user namespaces)
//   --reduced-motion   the page is told the user prefers reduced motion
//
// Steps, run in the order given, on every pass:
//   --wait SEL         until SEL is in the page and visible. The first --wait before any
//                      other step replaces the wait after loading (default: the top bar
//                      once the app has wired itself, html[data-ready="true"] #topbar)
//   --click SEL        wait for SEL, then click its centre
//   --hover SEL        wait for SEL, then move the pointer to its centre
//   --swipe X1,Y1,X2,Y2[,MS[,HOLD[,REST]]]
//                      a finger put down at X1,Y1, dragged to X2,Y2 over MS ms (default 300)
//                      in steps of a frame, held still for HOLD ms (default 0: a flick), lifted.
//                      REST ms at the start before it moves (default 0): a long press
//   --compose TEXT[|TEXT...]
//                      a phone keyboard composing in the focused field: each TEXT replaces the
//                      composition so far, the last one is committed
//   --key Alt+C        press a key, with Ctrl, Alt, Shift or Meta
//   --type TEXT        insert TEXT into the focused element
//   --eval JS          evaluate JS in the page (promises are awaited); the value is reported
//   --sleep MS         wait
//   --shot PREFIX      screenshot now: PREFIX-WIDTH.png
//
// It never waits for the load event or for the network to go quiet: the app keeps an event
// stream open. Every pass starts on a fresh page; the passes after the first open the
// address the first one landed on, so that a one-time entry address is only used once.
//
// Prints one JSON object: screenshots, console errors, failed requests (network errors and
// HTTP 400 and above), uncaught exceptions, values of --eval. Exit status: 0 clean, 1 when
// the browser reported any of those, 2 when the run itself failed (bad arguments, a
// selector that never appeared, timeout). Chromium and its profile are removed in every case.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The top bar is in the static HTML: wait until main.js has attached its handlers too.
const READY = 'html[data-ready="true"] #topbar';
const STEP_FLAGS = new Set(['wait', 'click', 'hover', 'swipe', 'compose', 'key', 'type', 'eval', 'sleep', 'shot']);
const VALUE_FLAGS = new Set(['width', 'height', 'out', 'timeout', 'chromium', 'allow']);
const BOOL_FLAGS = new Set(['full', 'no-sandbox', 'reduced-motion', 'help', 'touch']);

function parseArgs(argv) {
  const opts = { url: process.env.UI_STACK_URL || '', widths: [1440], height: 0, out: '', full: false, touch: false, timeout: 60000, chromium: process.env.CHROMIUM || '', noSandbox: false, allow: [], steps: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { opts.url = arg; continue; }
    const name = arg.slice(2);
    if (BOOL_FLAGS.has(name)) { opts[name === 'no-sandbox' ? 'noSandbox' : name === 'reduced-motion' ? 'reducedMotion' : name] = true; continue; }
    if (!STEP_FLAGS.has(name) && !VALUE_FLAGS.has(name)) throw new Error(`unknown option ${arg}`);
    if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
    const value = argv[++i];
    if (STEP_FLAGS.has(name)) opts.steps.push({ do: name, value });
    else if (name === 'width') {
      opts.sizes = value.split(',').map((w) => /^\s*(\d+)(?:x(\d+))?\s*$/.exec(w) || []).map(([text, w, h]) => ({ width: Number(w), height: Number(h) || 0, label: (text || '').trim() }));
      opts.widths = opts.sizes.map((size) => size.width);
    }
    else if (name === 'height' || name === 'timeout') opts[name] = Number(value);
    else if (name === 'allow') opts.allow.push(new RegExp(value));
    else opts[name] = value;
  }
  if (opts.help) return opts;
  if (!opts.url) throw new Error('no URL given and UI_STACK_URL is not set');
  if (!opts.widths.length || opts.widths.some((w) => !Number.isInteger(w) || w < 200 || w > 8000)) throw new Error('--width takes whole numbers between 200 and 8000, comma-separated');
  if (!(opts.timeout > 0)) throw new Error('--timeout takes milliseconds');
  for (const s of opts.steps) if (s.do === 'sleep' && !(Number(s.value) >= 0)) throw new Error('--sleep takes milliseconds');
  for (const s of opts.steps) if (s.do === 'swipe' && !/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3,6}$/.test(s.value)) throw new Error('--swipe takes X1,Y1,X2,Y2[,MS[,HOLD[,REST]]]');
  return opts;
}

function findChromium(given) {
  const names = given ? [given] : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'];
  for (const name of names) {
    if (name.includes('/')) { if (fs.existsSync(name)) return name; continue; }
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      const file = path.join(dir, name);
      try { fs.accessSync(file, fs.constants.X_OK); return file; } catch { /* next */ }
    }
  }
  throw new Error(given ? `no browser at ${given}` : 'chromium not found on PATH (set CHROMIUM or pass --chromium)');
}

// The DevTools protocol over the browser's pipe: JSON messages ended by a NUL byte.
function connect(child) {
  const [, , , toBrowser, fromBrowser] = child.stdio;
  const pending = new Map();
  const listeners = new Set();
  let nextId = 1, buffer = Buffer.alloc(0), closed = null;
  const fail = (error) => {
    closed = closed || error;
    for (const { reject } of pending.values()) reject(closed);
    pending.clear();
  };
  fromBrowser.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0)) {
      const message = JSON.parse(buffer.subarray(0, end).toString('utf8'));
      buffer = buffer.subarray(end + 1);
      if (message.id) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (!waiter) continue;
        if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
        else waiter.resolve(message.result);
      } else for (const listener of listeners) listener(message);
    }
  });
  fromBrowser.on('close', () => fail(new Error('Chromium closed the connection')));
  fromBrowser.on('error', fail);
  toBrowser.on('error', fail);
  return {
    send(method, params = {}, sessionId) {
      if (closed) return Promise.reject(closed);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        toBrowser.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      });
    },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27], tab: ['Tab', 'Tab', 9],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
};
const MODIFIERS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };

// "Alt+C", "Ctrl+Shift+P", "Escape", "F2" -> the parameters of Input.dispatchKeyEvent.
function keyEvent(combo) {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean);
  if (combo.endsWith('+') && combo.length > 1) parts.push('+');
  const name = parts.pop();
  if (!name) throw new Error(`--key: nothing to press in "${combo}"`);
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (!bit) throw new Error(`--key: unknown modifier "${part}" in "${combo}"`);
    modifiers |= bit;
  }
  const named = KEYS[name.toLowerCase()];
  const fn = /^f([1-9]|1[0-2])$/i.exec(name);
  let key, code, vk, text;
  if (named) [key, code, vk, text] = named;
  else if (fn) { key = code = 'F' + fn[1]; vk = 111 + Number(fn[1]); }
  else if ([...name].length === 1) {
    key = modifiers & 8 ? name.toUpperCase() : name;
    vk = name.toUpperCase().charCodeAt(0);
    code = /[a-z]/i.test(name) ? 'Key' + name.toUpperCase() : /\d/.test(name) ? 'Digit' + name : '';
    text = key;
  } else throw new Error(`--key: unknown key "${name}"`);
  // With Ctrl, Alt or Meta held the key types nothing.
  if (modifiers & 7) text = undefined;
  return { modifiers, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text, unmodifiedText: text };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    const source = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n');
    console.log(source.slice(1, source.findIndex((line) => line.startsWith('import '))).map((line) => line.replace(/^\/\/ ?/, '')).join('\n'));
    return 0;
  }
  // Fail on a bad key before starting a browser.
  for (const step of opts.steps) if (step.do === 'key') keyEvent(step.value);
  const binary = findChromium(opts.chromium);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-shot-'));
  const report = { url: opts.url, screenshots: [], consoleErrors: [], failedRequests: [], exceptions: [], evals: [] };

  const child = spawn(binary, [
    '--headless=new', '--remote-debugging-pipe', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--disable-component-update', '--password-store=basic', '--force-color-profile=srgb',
    ...(opts.noSandbox ? ['--no-sandbox'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: true });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  const exited = new Promise((resolve) => child.on('exit', resolve));

  let cleaned = false;
  // Chromium runs in its own process group: one signal takes the helpers with it.
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    // The helpers may still be writing into the profile for a moment.
    for (let i = 0; i < 20; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { execFileSync('sleep', ['0.1']); }
    }
  };
  process.on('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { cleanup(); process.exit(130); });

  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${opts.timeout} ms`)), opts.timeout);
  });
  const spawnFailed = new Promise((_, reject) => {
    child.on('error', (e) => reject(new Error(`cannot start ${binary}: ${e.message}`)));
    exited.then(() => reject(new Error('Chromium exited' + (stderr.trim() ? ': ' + stderr.trim().split('\n').slice(-3).join(' | ') : ''))));
  });
  spawnFailed.catch(() => {});

  let current = 'starting Chromium', stopped = false;
  try {
    await Promise.race([run(), deadline, spawnFailed]);
  } catch (e) {
    report.failure = `${e.message} (while ${current})`;
  } finally {
    stopped = true;
    clearTimeout(timer);
    cleanup();
  }
  const expected = (entry) => opts.allow.some((re) => re.test([entry.request, entry.status, entry.error, entry.text].filter(Boolean).join(' ')));
  report.consoleErrors = report.consoleErrors.filter((e) => !expected(e));
  report.failedRequests = report.failedRequests.filter((e) => !expected(e));
  console.log(JSON.stringify(report, null, 2));
  if (report.failure) return 2;
  return report.consoleErrors.length || report.failedRequests.length || report.exceptions.length ? 1 : 0;

  async function run() {
    const cdp = connect(child);
    let landed = opts.url;
    for (const [index, width] of opts.widths.entries()) {
      current = `opening the page at ${width} px`;
      const phone = opts.touch || width <= 480;
      const size = opts.sizes ? opts.sizes[index] : { height: 0, label: String(width) };
      const height = size.height || opts.height || (phone ? 844 : 900);
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      const send = (method, params) => cdp.send(method, params, sessionId);
      const requests = new Map();
      const off = cdp.on((message) => {
        if (message.sessionId !== sessionId) return;
        const p = message.params;
        if (message.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
          report.consoleErrors.push({ width, text: p.args.map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type)).join(' ') });
        } else if (message.method === 'Log.entryAdded' && p.entry.level === 'error' && p.entry.source !== 'network') {
          // Network errors are reported once, below, with their status.
          report.consoleErrors.push({ width, text: p.entry.text, url: p.entry.url });
        } else if (message.method === 'Runtime.exceptionThrown') {
          const d = p.exceptionDetails;
          report.exceptions.push({ width, text: (d.exception && d.exception.description) || d.text, url: d.url, line: d.lineNumber });
        } else if (message.method === 'Network.requestWillBeSent') {
          requests.set(p.requestId, p.request.method + ' ' + p.request.url);
        } else if (message.method === 'Network.responseReceived' && p.response.status >= 400) {
          report.failedRequests.push({ width, request: requests.get(p.requestId) || p.response.url, status: p.response.status });
        } else if (message.method === 'Network.loadingFailed' && !p.canceled && p.errorText !== 'net::ERR_ABORTED') {
          report.failedRequests.push({ width, request: requests.get(p.requestId) || '', error: p.errorText });
        }
      });
      await Promise.all([send('Page.enable'), send('Runtime.enable'), send('Network.enable'), send('Log.enable')]);
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone });
      if (phone) await send('Emulation.setTouchEmulationEnabled', { enabled: true });
      if (opts.reducedMotion) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });

      const evaluate = async (expression) => {
        const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
        if (exceptionDetails) throw new Error((exceptionDetails.exception && exceptionDetails.exception.description) || exceptionDetails.text);
        return result.value;
      };
      // Poll: the app never goes "idle", and a selector can be there before any event says so.
      // Rejects through the run's own timeout.
      const visible = async (selector) => {
        const probe = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null;
          const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`;
        for (;;) {
          // The document may be replaced under us while a navigation is going on.
          const at = await evaluate(probe).catch((e) => { if (/SyntaxError|not a valid selector/.test(e.message)) throw e; return null; });
          if (at) return at;
          if (stopped) throw new Error('stopped');
          await sleep(100);
        }
      };
      const shot = async (prefix) => {
        // Let transitions and a pending frame settle.
        await sleep(250);
        const file = path.resolve(`${prefix}-${size.label}.png`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: opts.full });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        report.screenshots.push(file);
      };

      await send('Page.navigate', { url: index ? landed : opts.url });
      const steps = opts.steps.slice();
      const first = steps.length && steps[0].do === 'wait' ? steps.shift().value : READY;
      current = `waiting for ${first} at ${width} px`;
      await visible(first);
      if (!index) landed = await evaluate('location.href');

      for (const step of steps) {
        current = `--${step.do} ${step.value} at ${width} px`;
        if (step.do === 'wait') await visible(step.value);
        else if (step.do === 'sleep') await sleep(Number(step.value));
        else if (step.do === 'shot') await shot(step.value);
        else if (step.do === 'type') await send('Input.insertText', { text: step.value });
        else if (step.do === 'compose') {
          const texts = step.value.split('|');
          for (const text of texts) { await send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }); await sleep(30); }
          await send('Input.insertText', { text: texts[texts.length - 1] });
        } else if (step.do === 'eval') report.evals.push({ width, js: step.value, value: await evaluate(step.value) });
        else if (step.do === 'key') {
          const event = keyEvent(step.value);
          await send('Input.dispatchKeyEvent', { type: event.text ? 'keyDown' : 'rawKeyDown', ...event });
          await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event, text: undefined, unmodifiedText: undefined });
        } else if (step.do === 'hover') {
          const { x, y } = await visible(step.value);
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        } else if (step.do === 'swipe') {
          const [x1, y1, x2, y2, ms = 300, hold = 0, rest = 0] = step.value.split(',').map(Number);
          const point = (x, y) => [{ x: Math.round(x), y: Math.round(y), id: 1, radiusX: 8, radiusY: 8, force: 1 }];
          await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(x1, y1) });
          if (rest > 0) await sleep(rest);
          const began = Date.now();
          for (;;) {
            const k = Math.min(1, (Date.now() - began) / Math.max(1, ms));
            await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(x1 + (x2 - x1) * k, y1 + (y2 - y1) * k) });
            if (k >= 1) break;
            await sleep(16);
          }
          if (hold > 0) {
            // A finger at rest still reports now and then.
            await sleep(hold);
            await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(x2, y2) });
          }
          await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else if (step.do === 'click') {
          await visible(step.value);
          await evaluate(`document.querySelector(${JSON.stringify(step.value)}).scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
          const { x, y } = await visible(step.value);
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        }
      }
      if (opts.out) {
        current = `taking the screenshot at ${width} px`;
        await shot(opts.out);
      }
      // A moment for errors of the last step to arrive.
      await sleep(150);
      off();
      await cdp.send('Target.closeTarget', { targetId });
    }
  }
}

main().then((code) => { process.exitCode = code; }, (e) => {
  console.error('ui-shot: ' + e.message);
  process.exitCode = 2;
});
