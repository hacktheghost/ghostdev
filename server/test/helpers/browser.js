'use strict';
// Test support (no tests here): a headless Chromium driven over its debugging pipe, which
// needs no websocket client. Enough to load a page, wait for something to be true in it and
// read what it logged.
const fs = require('fs');
const os = require('os');
const P = require('path');
const { spawn } = require('child_process');

const CHROMIUM = [process.env.GHOSTDEV_TEST_CHROMIUM, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']
  .find((path) => path && fs.existsSync(path)) || '';

async function openBrowser() {
  const profile = fs.mkdtempSync(P.join(os.tmpdir(), 'gdchrome-'));
  const child = spawn(CHROMIUM, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--disable-extensions',
    `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--window-size=1200,800', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const listeners = new Set();
  let next = 1, buffer = '';
  child.stdio[4].on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
      } else for (const listener of listeners) listener(message);
    }
  });
  child.stdio[3].on('error', () => {});
  child.on('exit', () => { for (const { reject } of pending.values()) reject(new Error('the browser exited')); });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });

  // A tab on `url`. console: what the page logged as errors or warnings, exceptions it did
  // not catch, and what the browser refused (content security policy, failed requests).
  async function page(url) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const logged = [];
    listeners.add((message) => {
      if (message.sessionId !== sessionId) return;
      const p = message.params;
      if (message.method === 'Runtime.exceptionThrown') logged.push(`exception: ${p.exceptionDetails.exception?.description || p.exceptionDetails.text}`);
      else if (message.method === 'Log.entryAdded' && (p.entry.level === 'error' || p.entry.level === 'warning')) logged.push(`${p.entry.level}: ${p.entry.text} ${p.entry.url || ''}`);
      else if (message.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'warning' || p.type === 'assert')) {
        logged.push(`console.${p.type}: ${p.args.map((arg) => arg.value ?? arg.description ?? '').join(' ')}`);
      }
    });
    for (const domain of ['Runtime', 'Log', 'Page']) await send(`${domain}.enable`, {}, sessionId);
    await send('Page.navigate', { url }, sessionId);
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
    // Resolves with the first truthy value of `expression`; rejects after `ms`.
    const waitFor = async (expression, ms = 15000) => {
      const until = Date.now() + ms;
      for (;;) {
        let value;
        try { value = await evaluate(expression); } catch (e) { value = undefined; }
        if (value) return value;
        if (Date.now() > until) throw new Error(`never true in the page: ${expression}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    return { evaluate, waitFor, console: logged, close: () => send('Target.closeTarget', { targetId }).catch(() => {}) };
  }

  return {
    page,
    async close() {
      const gone = new Promise((resolve) => child.on('exit', resolve));
      // Asked to leave, so that its other processes are gone before the profile is removed.
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      send('Browser.close').catch(() => {});
      await gone;
      clearTimeout(timer);
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { /* left to the system */ }
    }
  };
}

module.exports = { CHROMIUM, openBrowser };
