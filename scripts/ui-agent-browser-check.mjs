#!/usr/bin/env node
// Looks at the agent browser: a page an agent opened, live in the workspace's Browser panel,
// who is driving, and the user taking over. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --fake-agent --demo --open -- node scripts/ui-agent-browser-check.mjs [--out PREFIX] [--width 1440,390]
//
// The "agent" is the workspace's own terminal: the page asks ghostdev to type `ghostdev browser
// ...` commands into it, so they run with that terminal's token, as an agent's would. The page
// they open is a small site served from another terminal of the same workspace. What the user
// does in the panel must arrive there: the site puts it in its title, which the panel shows on
// the page's tab. Chromium runs twice: ui-shot's, and the one the server starts.
//
// Screenshots per width: PREFIX-empty, -agent, -idle, -you, -typed, -dialog, -blocked, -large
// (wide only), -settings; with ui-stack.sh --preview also -pick (the element picker on that page). Every expectation that fails stops the run (exit 2).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_PREVIEW_ORIGIN: previewOrigin } = process.env;
if (!origin || !files) {
  console.error('ui-agent-browser-check: run it through scripts/ui-stack.sh --fake-agent --demo --open -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-agent-browser');
const widths = option('--width', '1440,390').split(',');

// The name field is in the middle of the page whatever its size: that is where the check taps.
const SITE = `
const page = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orders</title>' +
  '<style>body{font:16px system-ui;margin:0;background:#f4f1ea;color:#1d1b12}header{background:#23415f;color:#fff;padding:16px 24px;font-weight:600}nav a{margin-left:16px;color:#cfe2f5;font-weight:400}' +
  'main{padding:24px}table{border-collapse:collapse;width:100%;background:#fff}td,th{text-align:left;padding:10px 12px;border-bottom:1px solid #e4dfd2}' +
  'form{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:280px;background:#fff;border-radius:10px;padding:0 20px;height:170px;box-shadow:0 8px 30px #0003;display:grid;align-content:center;gap:10px}' +
  'input,button{font:inherit;padding:10px;border-radius:6px;border:1px solid #a99}button{background:#23415f;color:#fff}</style>' +
  '<header>Orders <nav style="display:inline"><a href="/">Open</a><a href="/done">Done</a></nav></header><main><h1>Open orders</h1><table><tr><th>Order</th><th>Customer</th><th>Total</th></tr>' +
  Array.from({length: 40}, (_, i) => '<tr><td>#' + (1040 + i) + '</td><td>' + ['Ana','Ben','Chloe','Dario'][i % 4] + '</td><td>' + (12.5 + i * 3).toFixed(2) + '</td></tr>').join('') + '</table></main>' +
  '<form><label for="n">Customer</label><input id="n" name="n" placeholder="Name"><button>Add order</button></form>' +
  '<script>n.oninput=()=>document.title="typed "+n.value;onscroll=()=>{document.title="scrolled "+(scrollY>40?"down":"up")};' +
  'document.forms[0].onsubmit=(e)=>{e.preventDefault();document.title=confirm("Add an order for "+n.value+"?")?"added "+n.value:"not added"}</script>';
require('http').createServer((q, r) => { r.setHeader('Content-Type', 'text/html; charset=utf-8'); r.end(page); }).listen(Number(process.argv[2]), '127.0.0.1');
`;

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, {
    method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', Connection: 'close' }, body: body ? JSON.stringify(body) : undefined,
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

const port = 19500 + Math.floor(Math.random() * 90);
const url = `http://localhost:${port}/`;
writeFileSync(join(files, 'site.cjs'), SITE);
const created = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'shell' });
const ws = await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === created.id && w.status === 'ready'));
const agent = ws.sessions[0];
const { session: server } = await api('POST', '/workspaces/terminal', { id: ws.id, agent: 'shell' });
await api('POST', '/sessions/send', { s: server, text: `'${process.execPath}' '${join(files, 'site.cjs')}' ${port}`, enter: true });
await until('the site', () => fetch(url).then((r) => r.ok, () => false));

const cli = `'${process.execPath}' '${join(here, '..', 'bin', 'ghostdev')}' browser`;
const file = (name) => join(files, name);
const q = JSON.stringify;
// In ghostdev's page: type a command into the agent's terminal.
const does = (command, to = 'last.txt') => `fetch('/api/sessions/send', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: ${q(JSON.stringify({ s: agent, text: `${cli} ${command} > '${file(to)}' 2>&1`, enter: true }))} }).then((r) => r.status)`;
const holds = (what, js) => `(async () => { for (const end = Date.now() + 15000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (${js}) return ${q(what)}; throw new Error(${q('not so: ' + what)} + ' | ' + document.querySelector('.ab-view')?.innerText.slice(0, 300)); })()`;
const tab = (text) => holds(`the page's title is ${text}`, `[...document.querySelectorAll('.ab-tab')].some((n) => n.innerText.trim() === ${q(text)})`);
// Panels come with their modules, one by one: on a busy machine the menu of all panels can be opened
// before this one is in it. Its tab is in the page from then on, shown or not.
const registered = (id) => `new Promise((done, fail) => { const end = Date.now() + 30000; (function look() {
  if (document.getElementById('panel-tab-${id}')) done(true); else if (Date.now() > end) fail(new Error('the panel ${id} never came')); else setTimeout(look, 100); })(); })`;
const mode = (name) => holds(`mode ${name}`, `document.querySelector('.ab-view:not([hidden])')?.dataset.mode === ${q(name)}`);
const picture = `.ab-stage:not(.is-empty) .ab-canvas`;

let status = 0;
for (const width of widths) {
  const phone = Number(width.split('x')[0]) <= 480;
  await api('POST', '/browser/stop', { ws: ws.id, forget: true });
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '120000', '--allow', 'tty/ticket 501', '--allow', 'browser/do 409',
    '--eval', `import('/js/workbench/index.js').then((m) => { m.select(${q(ws.id)}); return m.currentWorkspace()?.name; })`,
    '--eval', `document.querySelector('#right')?.offsetParent ? 'panel open' : (document.querySelector('#right-toggle').click(), 'opened panel')`,
    '--eval', registered('agent-browser'), '--click', '#panel-tab-agent-browser || #right-more', '--click-if', '#panel-menu-agent-browser', '--wait', '.ab-fill .or-state', '--eval', mode('closed'), '--shot', `${out}-empty`,

    // The agent opens a page and works on it.
    '--eval', does(`open ${url}${phone ? ' --size phone' : ''}`), '--wait', picture, '--eval', tab('Orders'),
    '--eval', does('wait text never-there --timeout 3'), '--eval', mode('agent'), '--shot', `${out}-agent`,
    '--eval', mode('idle'), '--eval', does('scroll down'), '--eval', tab('scrolled down'), '--eval', does('scroll top'), '--eval', tab('scrolled up'),
    '--sleep', '400', '--shot', `${out}-idle`,

    // Watching does not touch the page; taking over does.
    '--click', '.ab-canvas', '--sleep', '300', '--eval', mode('idle'),
    '--click', '.ab-take', '--eval', mode('you'), '--shot', `${out}-you`,
    ...(phone ? ['--swipe', '195,508,195,508,30', '--sleep', '200', '--click', '.ab-keys .btn'] : ['--click', '.ab-canvas']),
    '--sleep', '300', '--type', 'Eva', '--eval', tab('typed Eva'), '--key', 'x', '--eval', tab('typed Evax'), '--key', 'Backspace', '--eval', tab('typed Eva'),
    '--sleep', '500', '--shot', `${out}-typed`,
    '--eval', does('snapshot', `refused-${width}.txt`),
    ...(phone ? ['--swipe', '195,560,195,330,200'] : ['--eval', `(() => { const c = document.querySelector('.ab-canvas'), b = c.getBoundingClientRect(); c.dispatchEvent(new WheelEvent('wheel', { deltaY: 300, bubbles: true, cancelable: true, clientX: b.left + 30, clientY: b.bottom - 30 })); return 'wheel'; })()`]),
    '--eval', tab('scrolled down'), '--sleep', phone ? '1500' : '300', // the glide after a flick
    '--key', 'Enter', '--wait', '.ab-dialog', '--shot', `${out}-dialog`, '--click', '.ab-dialog [type="submit"]', '--eval', tab('added Eva'),

    // The bar is held to the same rules as the agent.
    '--click', '.ab-address', '--type', '192.168.77.7', '--key', 'Enter', '--wait', '.ab-problem', '--shot', `${out}-blocked`,
    '--click', '.ab-hand-back', '--eval', mode('idle'), '--eval', does('snapshot', `after-${width}.txt`), '--sleep', '1200',
    ...(phone ? [] : ['--click', '.ab-bar > .iconbtn', '--wait', '.menu', '--shot', `${out}-menu`, '--click', '.menu button', '--wait', '.ab-view.is-large ' + picture, '--sleep', '700', '--shot', `${out}-large`]),
    ...(!phone && previewOrigin ? ['--click', '.ab-view.is-large .ab-bar > .iconbtn', '--wait', '.menu', '--click', '.menu button', '--wait', '.or-browser-frame', '--sleep', '1500',
      '--eval', `document.querySelector('.or-browser-port').value + ' ' + document.querySelector('.or-browser-pick').disabled`, '--shot', `${out}-pick`] : []),
    ...(phone ? ['--click', '#right-close'] : []),
    '--click', '#settings-button || #more-button', '--click-if', '#more-settings', '--click', '#settings-tab-browser', '--wait', '#ab-settings', '--sleep', '300', '--shot', `${out}-settings`,
  ], { stdio: 'inherit' });
  status = Math.max(status, run.status ?? 2);
  const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '');
  const expect = (what, ok, text) => { console.log(`${ok ? 'ok' : 'NOT OK'} ${width}: ${what}`); if (!ok) { console.log(text); status = 2; } };
  if (run.status < 2) {
    expect('the agent is refused while the user drives', /the user is using the browser/.test(read(`refused-${width}.txt`)), read(`refused-${width}.txt`));
    expect('the agent reads the page again after', /textbox "Customer"/.test(read(`after-${width}.txt`)), read(`after-${width}.txt`));
    expect('but not what the user typed', /value=\(hidden\)/.test(read(`after-${width}.txt`)) && !/value="Eva"/.test(read(`after-${width}.txt`)), read(`after-${width}.txt`));
  }
}
process.exit(status);
