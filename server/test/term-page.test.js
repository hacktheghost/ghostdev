'use strict';
// The terminal page (web/term/) and the interface in a real browser, served by the gateway.
// The terminal host's websocket is a stand-in (helpers/ws-fake.js). Skipped where there is
// no Chromium.
const test = require('node:test');
const assert = require('node:assert');
const P = require('path');
const http = require('http');
const { createGateway } = require('../lib/gateway');
const { createFakeHost } = require('./helpers/ws-fake');
const { CHROMIUM, openBrowser } = require('./helpers/browser');
const { createHarness } = require('./helpers/server-harness');

const skip = CHROMIUM ? false : 'no Chromium on this machine';
const web = P.join(__dirname, '../../web');
const closers = [];
let browser;
test.before(async () => { if (CHROMIUM) browser = await openBrowser(); });
test.after(async () => {
  for (const close of closers) close();
  if (browser) await browser.close();
});

// The gateway over the real web/ with the given terminal backend.
async function serve(terminal) {
  let gateway;
  const server = http.createServer((req, res) => gateway.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => { server.close(); server.closeAllConnections(); });
  const port = server.address().port;
  const dispatch = async (req, res) => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}'); };
  gateway = createGateway({ cfg: {}, dispatch, terminal, webRoot: web, port: () => port });
  return `http://127.0.0.1:${port}`;
}

const message = (type, text) => Buffer.concat([Buffer.from(type), Buffer.from(text)]);
const STATE = 'document.documentElement.dataset.state';
// The text on the screen of the page's xterm.
const SCREEN = `(() => { const b = term.buffer.active, out = [];
  for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true)); return out.join('\\n').trim(); })()`;
const wait = (check, ms = 10000) => new Promise((resolve, reject) => {
  const until = Date.now() + ms;
  const again = () => (check() ? resolve() : Date.now() > until ? reject(new Error(`never happened: ${check}`)) : setTimeout(again, 25));
  again();
});

test('attaches with a ticket; output, title, preferences, size, input, resize and renames', { skip }, async () => {
  const host = await createFakeHost((client) => {
    client.onMessage = () => {
      if (client.messages.length !== 1) return;
      client.send(message('2', JSON.stringify({ fontSize: 9, cursorBlink: false, scrollback: 1234, notAnOption: 1 })));
      client.send(message('1', 'ana@box: ~/demo'));
      client.send(message('0', 'hello from the host\r\nsecond line ñ€\r\n'));
    };
  });
  closers.push(host.close);
  const asked = [];
  const origin = await serve({ wsPort: host.port, ticket: async (from) => { asked.push(from); return { url: `ws://127.0.0.1:${host.port}/attach`, ticket: 'tick et' }; } });
  const page = await browser.page(`${origin}/tty/?arg=g-main&fontSize=17&disableResizeOverlay=true`);
  try {
    await page.waitFor(`${STATE} === 'attached' && ${SCREEN}.includes('second line')`);
    assert.deepStrictEqual(asked, [origin]);
    const [client] = host.clients;
    assert.strictEqual(client.url, '/attach?arg=g-main&t=tick%20et');
    assert.strictEqual(client.origin, origin);
    const size = JSON.parse(client.messages[0].text);
    assert.ok(size.columns > 20 && size.rows > 5, JSON.stringify(size));
    assert.strictEqual(await page.evaluate(SCREEN), 'hello from the host\nsecond line ñ€');
    assert.strictEqual(await page.evaluate('document.title'), 'ana@box: ~/demo');
    // Preferences are applied, except the font size the URL gave.
    assert.deepStrictEqual(await page.evaluate('[term.options.fontSize, term.options.cursorBlink, term.options.scrollback]'), [17, false, 1234]);
    // What the interface uses of the instance (web/js/terminal).
    assert.deepStrictEqual(await page.evaluate(`['fit', 'input', 'paste', 'attachCustomKeyEventHandler', 'scrollLines'].map((k) => typeof term[k])
      .concat(['options', 'parser', 'modes', 'element'].map((k) => typeof term[k]))`),
    ['function', 'function', 'function', 'function', 'function', 'object', 'object', 'object', 'object']);

    const typed = (type) => client.messages.slice(1).filter((m) => m.bytes && m.bytes[0] === type).map((m) => m.bytes.subarray(1).toString());
    await page.evaluate("term.input('ls -la\\r'); term.paste('añ'); true");
    await wait(() => typed(0x30).join('').includes('añ'));
    assert.strictEqual(typed(0x30).join(''), 'ls -la\rañ');
    const before = await page.evaluate('term.cols');
    await page.evaluate("document.getElementById('terminal').style.right = '50%'; true");
    await wait(() => typed(0x31).length);
    const resized = JSON.parse(typed(0x31).pop());
    assert.ok(resized.columns < before && resized.rows > 5, JSON.stringify([before, resized]));

    // The connection drops: the page comes back by itself, through the constructor the
    // interface may have replaced meanwhile (frames.js does, to follow a renamed session).
    await page.evaluate(`{ const Native = window.WebSocket; window.prefsSeen = 0; window.WebSocket = class extends Native {
      constructor(url, protocols) { const next = new URL(url); next.searchParams.set('arg', 'g-renamed'); super(next.href, protocols);
        this.addEventListener('message', (e) => { if (typeof e.data !== 'string' && new Uint8Array(e.data, 0, 1)[0] === 0x32) window.prefsSeen++; }); } }; true; }`);
    client.close(1011);
    await wait(() => host.clients.length === 2 && host.clients[1].messages.length);
    assert.match(host.clients[1].url, /^\/attach\?arg=g-renamed&t=/);
    await page.waitFor(`window.prefsSeen === 1 && ${STATE} === 'attached' && ${SCREEN}.includes('second line')`);
    assert.strictEqual(await page.evaluate(SCREEN), 'hello from the host\nsecond line ñ€', 'the screen was reset, not written twice');
    assert.deepStrictEqual(page.console, [], 'nothing on the console, nothing refused by the CSP');
  } finally { await page.close(); }
});

test('a session that ended or is not running says so; so does a server without a host', { skip }, async () => {
  const closing = async (code, session) => {
    const host = await createFakeHost((client) => { client.onMessage = () => { client.send(message('0', 'bye\r\n')); client.close(code); }; });
    closers.push(host.close);
    const origin = await serve({ ticket: async () => ({ url: `ws://127.0.0.1:${host.port}/attach`, ticket: 't' }) });
    const page = await browser.page(`${origin}/tty/?arg=${session}`);
    return { page, host };
  };
  const stopped = await closing(4004, 'gw-abc-1');
  await stopped.page.waitFor(`${STATE} === 'not-running' && ${SCREEN}.includes('[workspace session is not running]')`);
  const ended = await closing(4000, 'gw-abc-1');
  await ended.page.waitFor(`${STATE} === 'ended' && ${SCREEN}.includes('[session ended]')`);
  const plain = await closing(4000, 'g-main');
  await plain.page.waitFor(`${STATE} === 'ended'`);
  // A plain session is created again by attaching, a little later; the others are left alone.
  await wait(() => plain.host.clients.length === 2, 9000);
  assert.deepStrictEqual([stopped.host.clients.length, ended.host.clients.length], [1, 1]);
  assert.deepStrictEqual([stopped.page.console, ended.page.console, plain.page.console], [[], [], []]);

  const none = await browser.page(`${await serve({})}/tty/?arg=g-main`);
  await none.waitFor(`${STATE} === 'no-host' && ${SCREEN}.includes('[this server has no terminal host]')`);
  const nameless = await browser.page(`${await serve({})}/tty/`);
  await nameless.waitFor(`${STATE} === 'no-session'`);
  for (const page of [stopped.page, ended.page, plain.page, none, nameless]) await page.close();
});

test('the interface loads from the server port, without nginx and without console errors', { skip }, async () => {
  const box = createHarness('gdgwb-');
  try {
    const app = await box.boot({ GHOSTDEV_WEB_ROOT: web, GHOSTDEV_ENTER_KEY: 'key-1' });
    const origin = `http://127.0.0.1:${app.port}`;
    // The way the desktop window enters: the key buys the cookie and lands on the interface.
    const page = await browser.page(`${origin}/api/local/enter?k=key-1`);
    await page.waitFor("location.pathname === '/' && document.readyState === 'complete' && document.title.startsWith('GHOST.dev')");
    assert.strictEqual(await page.evaluate("fetch('api/stats').then((r) => r.status)"), 200, '/api with the cookie');
    await new Promise((resolve) => setTimeout(resolve, 2000)); // let it make its first requests
    // The one thing missing here is the terminal host: tmux has no websocket of its own, so the
    // terminal page of the first tab is told so (501), which the browser logs.
    assert.deepStrictEqual(page.console.filter((line) => !/ 501 \(Not Implemented\) \S+\/api\/tty\/ticket$/.test(line)), []);
    assert.ok(await page.evaluate('document.body.children.length > 0 && document.styleSheets.length > 5'));
    await page.close();
    // The key is spent: a second try gets nothing.
    const again = await browser.page(`${origin}/api/local/enter?k=key-1`);
    assert.strictEqual(JSON.parse(await again.waitFor("document.readyState === 'complete' && document.body.innerText")).code, 'gateway.key');
    await again.close();
  } finally { await box.cleanup(); }
});
