'use strict';
// What windows-update.js does in the window of ghostdev, through the debugging port of the
// browser that shows it. Apart from it so that it can be tried anywhere: on Windows that browser
// is WebView2, elsewhere a Chromium with the interface open does.
const ws = require('../../../server/modules/relay/ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (what, ms, promise) => {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${what}: no answer in ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(timer));
};

// The page of the interface: run(expression) -> its value, ask(method, path, body) -> what the
// server answers it, with the window's own cookie.
async function openPage(debugPort, ms = 90000) {
  let target = null, last = 'nothing was asked yet';
  for (const end = Date.now() + ms; !target && Date.now() < end; await sleep(250)) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json`, { signal: AbortSignal.timeout(5000) })).json();
      target = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
      last = `the browser has only ${JSON.stringify(list.map((t) => `${t.type} ${t.url.split('?')[0]}`))}`;
    } catch (e) { last = `port ${debugPort}: ${(e.cause && e.cause.code) || e.message}`; }
  }
  if (!target) throw new Error(`timed out waiting for the interface in the window; ${last}`);
  const conn = await ws.connect(target.webSocketDebuggerUrl, { maxMessage: 16 << 20 });
  const waiting = new Map();
  let id = 0;
  conn.on('message', (data) => { const m = JSON.parse(data.toString()); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } });
  async function run(expression) {
    const answer = await within('the window', 90000, new Promise((r) => { waiting.set(++id, r); conn.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); }));
    if (answer.error || answer.result.exceptionDetails) throw new Error(JSON.stringify(answer.error || answer.result.exceptionDetails));
    return answer.result.result.value;
  }
  return {
    run,
    ask: (method, path, body) => run(`fetch('/api${path}', { method: '${method}', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }).then((r) => r.json())`),
    close: () => conn.close()
  };
}

// The page knows of a session: without one it does not ask before it updates.
async function knowsSession(page, name, ms = 60000) {
  let names = [];
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    names = await page.run("import('/js/core/store.js').then((m) => m.allSessions().map((s) => s.name))");
    if (names.includes(name)) return;
  }
  throw new Error(`the window does not list the session ${name}, only ${JSON.stringify(names)}`);
}

// "Update and restart" in the notice, then the same button of the question, which comes because a
// session runs. It answers at once after the second: the window leaves the page then.
const pressUpdate = (page) => page.run(`new Promise((done, no) => {
  const end = Date.now() + 60000;
  (function press() {
    const ask = document.querySelector('dialog.small[open] .btn.primary'), act = document.querySelector('#update-act');
    if (ask) { ask.click(); done(true); return; }
    if (act?.disabled) { no(new Error('it updates without having asked, though a session runs')); return; }
    if (Date.now() > end) { no(new Error('the question did not come; the page shows: ' + document.body.innerText.slice(0, 1500))); return; }
    if (act?.checkVisibility()) act.click(); else document.querySelector('#update-chip')?.click();
    setTimeout(press, 500);
  })();
})`);

module.exports = { openPage, knowsSession, pressUpdate };
