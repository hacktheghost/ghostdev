'use strict';
/*
 * A locally installed Chromium, Chrome or Edge over the DevTools protocol, without
 * dependencies: finding it, starting it, talking to it through the pipe it is started with (no
 * port is opened, so no other program can reach it) and ending it. Used by the agent browser
 * (server/modules/browser) and by scripts/ui-shot.mjs.
 */
const fs = require('fs');
const P = require('path');
const { spawn, execFile } = require('child_process');

const MAX_MESSAGE = 128 * 1024 * 1024; // one protocol message; a full-page picture is far below

const MAX_STDERR = 16 * 1024; // the reason of a crash stands before a stack trace of some 2 KB

const NAMES = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable'];

// Where the installers put it, for systems whose browsers are not on PATH.
function installedAt(env, platform) {
  if (platform === 'darwin') {
    return ['Google Chrome', 'Chromium', 'Microsoft Edge'].flatMap((name) => ['/Applications', env.HOME && `${env.HOME}/Applications`]
      .filter(Boolean).map((dir) => `${dir}/${name}.app/Contents/MacOS/${name}`));
  }
  if (platform !== 'win32') return [];
  const get = (name) => env[name] || env[name.toUpperCase()] || env[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())];
  const roots = ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].map(get).filter(Boolean);
  return ['Google\\Chrome\\Application\\chrome.exe', 'Chromium\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe']
    .flatMap((file) => roots.map((root) => `${root.replace(/[\\/]+$/, '')}\\${file}`));
}

function runnable(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (e) { return false; }
}

/*
 * findBrowser({ given, path, env, platform, exists }) -> the browser's path, or null.
 * given: a path or a command name to use and nothing else. path: the PATH to look on.
 * platform and exists are for tests.
 */
function findBrowser({ given = '', env = process.env, path = env.PATH || env.Path || '', platform = process.platform, exists = (file) => runnable(file, platform) } = {}) {
  const p = platform === 'win32' ? P.win32 : P.posix;
  const onPath = (name) => {
    const file = platform === 'win32' && !/\.[a-z]+$/i.test(name) ? `${name}.exe` : name;
    return path.split(p.delimiter).filter((dir) => p.isAbsolute(dir)).map((dir) => p.join(dir, file)).find(exists) || null;
  };
  if (given) return /[\\/]/.test(given) ? (exists(given) ? given : null) : onPath(given);
  const names = platform === 'win32' ? ['chrome', 'chromium', 'msedge'] : NAMES;
  for (const name of names) { const found = onPath(name); if (found) return found; }
  return installedAt(env, platform).find(exists) || null;
}

/*
 * The protocol over the browser's pipe: JSON messages ended by a NUL byte.
 * -> { send(method, params, sessionId, { timeout }), on(listener), closed() }
 */
function connectPipe(toBrowser, fromBrowser) {
  const pending = new Map();
  const listeners = new Set();
  let nextId = 1, parts = [], size = 0, closed = null;
  const fail = (error) => {
    if (closed) return;
    closed = error;
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(closed); }
    pending.clear();
  };
  function receive(text) {
    let message;
    try { message = JSON.parse(text); } catch (e) { fail(new Error('the browser sent something that is not the DevTools protocol')); return; }
    if (!message.id) {
      for (const listener of [...listeners]) listener(message);
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(Object.assign(new Error(`${waiter.method}: ${message.error.message}`), { cdp: message.error }));
    else waiter.resolve(message.result);
  }
  fromBrowser.on('data', (chunk) => {
    let from = 0;
    for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, from)) {
      parts.push(chunk.subarray(from, end));
      const text = (parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString('utf8');
      parts = []; size = 0;
      from = end + 1;
      receive(text);
    }
    if (from < chunk.length) { parts.push(chunk.subarray(from)); size += chunk.length - from; }
    if (size > MAX_MESSAGE) { parts = []; size = 0; fail(new Error('the browser sent too much at once')); }
  });
  fromBrowser.on('close', () => fail(new Error('Chromium closed the connection')));
  fromBrowser.on('error', fail);
  toBrowser.on('error', fail);
  return {
    closed: () => closed,
    send(method, params = {}, sessionId = undefined, { timeout = 0 } = {}) {
      if (closed) return Promise.reject(closed);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, method, timer: null };
        if (timeout) {
          waiter.timer = setTimeout(() => {
            pending.delete(id);
            reject(Object.assign(new Error(`${method}: no answer after ${timeout} ms`), { timeout: true }));
          }, timeout);
        }
        pending.set(id, waiter);
        toBrowser.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      });
    },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); }
  };
}

const QUIET_FLAGS = ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
  '--hide-scrollbars', '--mute-audio', '--disable-extensions', '--disable-background-networking', '--disable-sync',
  '--disable-component-update', '--password-store=basic', '--force-color-profile=srgb'];
// Chrome and Edge on Windows may start themselves again (without the administrator's rights, or
// without a compatibility layer), and the second process does not have the pipe. Playwright passes
// the same two; a browser that does not know them ignores them.
const WINDOWS_FLAGS = ['--do-not-de-elevate', '--edge-skip-compat-layer-relaunch'];

const launchArgs = ({ profile, args = [], noSandbox = false, platform = process.platform }) => [...QUIET_FLAGS, ...(platform === 'win32' ? WINDOWS_FLAGS : []),
  `--user-data-dir=${profile}`, ...(noSandbox ? ['--no-sandbox'] : []), ...args, 'about:blank'];

/*
 * launchBrowser({ binary, profile, args, env, noSandbox }) ->
 *   { pid, cdp, exited: Promise, drained: Promise, stderr(), kill() }
 * drained: all it wrote to stderr has been read, which can be after it exited.
 * The browser runs in a process group of its own, so kill() takes its helpers with it. It also
 * ends by itself when the pipe closes, however this process ends.
 * The pipe is descriptors 3 and 4 on Windows too: Chromium takes them from the C runtime, to which
 * Node hands them (content/browser/devtools/devtools_pipe_handler.cc).
 */
function launchBrowser({ binary, profile, args = [], env = process.env, noSandbox = false, platform = process.platform }) {
  const child = spawn(binary, launchArgs({ profile, args, noSandbox, platform }),
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: platform !== 'win32', windowsHide: true, env });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-MAX_STDERR); });
  child.stderr.on('error', () => {});
  const drained = new Promise((resolve) => { child.stderr.on('close', resolve); });
  let failure = null;
  const exited = new Promise((resolve) => {
    child.on('error', (e) => { failure = e; resolve(); });
    child.on('exit', () => resolve());
  });
  return {
    pid: child.pid,
    cdp: connectPipe(child.stdio[3], child.stdio[4]),
    exited,
    drained,
    failure: () => failure,
    stderr: () => stderr.trim(),
    kill() {
      if (!child.pid) return;
      if (platform === 'win32') {
        if (child.exitCode === null) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
        return;
      }
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* already gone */ }
    }
  };
}

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], return: ['Enter', 'Enter', 13, '\r'], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27], tab: ['Tab', 'Tab', 9],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  up: ['ArrowUp', 'ArrowUp', 38], down: ['ArrowDown', 'ArrowDown', 40], left: ['ArrowLeft', 'ArrowLeft', 37], right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34]
};
const MODIFIERS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };

// "Alt+C", "Ctrl+Shift+P", "Escape", "F2" -> the parameters of Input.dispatchKeyEvent.
function keyEvent(combo) {
  const parts = String(combo).split('+').map((p) => p.trim()).filter(Boolean);
  if (combo.endsWith('+') && (combo.length === 1 || combo.endsWith('++'))) parts.push('+');
  const name = parts.pop();
  if (!name) throw new Error(`nothing to press in "${combo}"`);
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (!bit) throw new Error(`unknown modifier "${part}" in "${combo}"`);
    modifiers |= bit;
  }
  const named = Object.prototype.hasOwnProperty.call(KEYS, name.toLowerCase()) ? KEYS[name.toLowerCase()] : null;
  const fn = /^f([1-9]|1[0-2])$/i.exec(name);
  let key, code, vk, text;
  if (named) [key, code, vk, text] = named;
  else if (fn) { key = code = 'F' + fn[1]; vk = 111 + Number(fn[1]); }
  else if ([...name].length === 1) {
    key = modifiers & 8 ? name.toUpperCase() : name;
    vk = name.toUpperCase().charCodeAt(0);
    code = /[a-z]/i.test(name) ? 'Key' + name.toUpperCase() : /\d/.test(name) ? 'Digit' + name : '';
    // The key code of a sign is not its character code: "." would be Delete.
    if (!code) vk = 0;
    text = key;
  } else throw new Error(`unknown key "${name}"`);
  // With Ctrl, Alt or Meta held the key types nothing.
  if (modifiers & 7) text = undefined;
  return { modifiers, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text, unmodifiedText: text };
}

// Presses and releases it: send(method, params).
async function pressKey(send, combo) {
  const event = keyEvent(combo);
  await send('Input.dispatchKeyEvent', Object.assign({ type: event.text ? 'keyDown' : 'rawKeyDown' }, event));
  await send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, event, { text: undefined, unmodifiedText: undefined }));
}

module.exports = { findBrowser, connectPipe, launchArgs, launchBrowser, keyEvent, pressKey };
