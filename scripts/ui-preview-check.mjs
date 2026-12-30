#!/usr/bin/env node
// Looks at the preview browser against a real dev server. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --preview --open --demo -- node scripts/ui-preview-check.mjs [--out PREFIX] [--width 1440,390]
//
// It creates a workspace on demo/, types a small web server (HTTP and one WebSocket) into its
// terminal, waits until ghostdev lists the port, then drives scripts/ui-shot.mjs: the ports
// panel, the browser next to the terminal, a second address, back, and the phone width.
// Screenshots: PREFIX-ports-W.png, PREFIX-W.png, PREFIX-phone-W.png. Exit status as ui-shot's.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_PREVIEW_ORIGIN: previewOrigin } = process.env;
if (!origin || !files || !previewOrigin) {
  console.error('ui-preview-check: run it through scripts/ui-stack.sh --preview --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-preview');
const widths = option('--width', '1440,390');

// The previewed program: two pages that say where they are and how wide, and a WebSocket that
// answers once, as a hot-reload channel would. Relative addresses, so it works below a prefix.
const DEV_SERVER = `
const http = require('http');
const crypto = require('crypto');
const page = (req) => '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Demo dev server</title><style>body{font:16px system-ui;margin:0;padding:24px;background:#f4f1ea;color:#1d1b12}' +
  'h1{margin:0 0 8px}code{background:#e4dfd2;padding:2px 6px;border-radius:4px}nav a{margin-right:12px}' +
  '.card{background:#fff;border-radius:8px;padding:16px;margin-top:16px;box-shadow:0 1px 3px #0002}</style>' +
  '<h1>Demo dev server</h1><nav><a href="./">Home</a><a href="about?from=nav">About</a></nav>' +
  '<div class="card"><p>Path seen by the server: <code id="path"></code></p><p>Host header: <code id="host"></code></p>' +
  '<p>Viewport: <code id="width">?</code></p><p>WebSocket: <code id="ws">connecting</code></p></div>' +
  '<script>document.getElementById("path").textContent=' + JSON.stringify(req.url) + ';' +
  'document.getElementById("host").textContent=' + JSON.stringify(req.headers.host || '') + ';' +
  'const w=()=>document.getElementById("width").textContent=innerWidth+" px";w();addEventListener("resize",w);' +
  'const s=new WebSocket(new URL("hmr",location.href.replace(/^http/,"ws")));' +
  's.onmessage=(e)=>document.getElementById("ws").textContent=e.data;s.onerror=()=>document.getElementById("ws").textContent="failed";</script>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' }); res.end(page(req)); });
server.on('upgrade', (req, socket) => {
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.on('error', () => {});
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  const text = Buffer.from('connected through the proxy');
  socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
});
server.listen(Number(process.argv[2]), '127.0.0.1');
`;

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, {
    method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const until = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const port = 19400 + Math.floor(Math.random() * 90);
writeFileSync(join(files, 'dev-server.cjs'), DEV_SERVER);
const created = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo' });
const ws = await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === created.id && w.status === 'ready'));
await api('POST', '/sessions/send', { s: ws.sessions[0], text: `'${process.execPath}' '${join(files, 'dev-server.cjs')}' ${port}`, enter: true });
await until('the port in the list', async () => (await api('GET', `/preview/ports?ws=${ws.id}`)).ports.some((p) => p.port === port));

// Panels come with their modules, one by one: on a busy machine the menu of all panels can be opened
// before this one is in it. Its tab is in the page from then on, shown or not.
const registered = (id) => `new Promise((done, fail) => { const end = Date.now() + 30000; (function look() {
  if (document.getElementById('panel-tab-${id}')) done(true); else if (Date.now() > end) fail(new Error('the panel ${id} never came')); else setTimeout(look, 100); })(); })`;
const select = `import('/js/workbench/index.js').then((m) => { m.select(${JSON.stringify(ws.id)}); return m.currentWorkspace()?.name; })`;
const shown = (sel) => `!!document.querySelector(${JSON.stringify(sel)})`;
const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', widths, '--timeout', '90000', '--allow', 'tty/ticket 501',
  '--eval', select,
  '--eval', `document.querySelector('#right')?.offsetParent ? 'panel open' : (document.querySelector('#right-toggle').click(), 'opened panel')`,
  '--eval', registered('preview'), '--click', '#panel-tab-preview || #right-more', '--click-if', '#panel-menu-preview', '--wait', '.or-port', '--shot', `${out}-ports`,
  '--click', '.or-port .btn.primary', '--wait', '.or-browser-frame', '--sleep', '1500',
  '--eval', `document.querySelector('.or-browser-frame').src.replace(/gdp_ticket=.*/, 'gdp_ticket=…')`,
  '--eval', `[document.querySelector('.or-browser-port').value, document.querySelector('.or-browser-path').value].join(' ')`,
  // A second address from the bar, then back.
  '--click', '.or-browser-path', '--type', `localhost:${port}/docs/guide?tab=2`, '--key', 'Enter', '--sleep', '1500',
  '--eval', `document.querySelector('.or-browser-path').value + ' back:' + !document.querySelector('.or-browser-nav button').disabled`,
  '--shot', out,
  '--click', '.or-browser-nav button', '--sleep', '1200',
  '--eval', `document.querySelector('.or-browser-path').value + ' forward:' + !document.querySelectorAll('.or-browser-nav button')[1].disabled`,
  '--click', '.or-browser-widths [data-width="phone"]', '--sleep', '800',
  '--eval', `document.querySelector('.or-browser-device').getBoundingClientRect().width + ' ' + ${shown('.or-browser-widths [data-width="phone"][aria-pressed="true"]')}`,
  '--out', `${out}-phone`,
], { stdio: 'inherit' });
process.exit(run.status ?? 2);
