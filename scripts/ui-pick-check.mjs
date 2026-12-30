#!/usr/bin/env node
// Looks at "Pick element" of the preview browser against a real page. Run it inside a
// throwaway stack:
//
//   scripts/ui-stack.sh --preview --fake-clis --open --demo -- node scripts/ui-pick-check.mjs [--out PREFIX] [--width 1440,390]
//
// It swaps the stack's stand-in `claude` for one that starts a small web server and then stays,
// echoing what is typed into it: the workspace then has a port to preview and an agent to send
// to. The page is hostile on purpose: it sends its own strict script policy, and from the
// first moment it posts forged "picked" messages to whatever frames it. The run checks that
// those are ignored, that hovering highlights, that a click picks (and does not follow the
// link under it), that the review shows what was picked, and that the message reaches the
// agent's terminal only after "Send to agent".
// Screenshots: PREFIX-ready-W.png, PREFIX-review-W.png, PREFIX-sent-W.png. Exit status as
// ui-shot's, or 1 when one of its own checks fails.
import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_WORK: work, UI_STACK_PREVIEW_ORIGIN: previewOrigin } = process.env;
if (!origin || !files || !work || !previewOrigin) {
  console.error('ui-pick-check: run it through scripts/ui-stack.sh --preview --fake-clis --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-pick');
const widths = option('--width', '1440,390');

// One page: a large tile that is a link, in the middle of the viewport. /hits tells how often
// the link's target was asked for.
const DEV_SERVER = `
const http = require('http');
let pricing = 0;
const PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Demo shop</title><style nonce="abc">html,body{height:100%}body{font:16px system-ui;margin:0;display:grid;place-items:center;background:#f4f1ea;color:#1d1b12}' +
  'a.tile{display:grid;place-items:center;width:70vw;height:60vh;border-radius:16px;background:#fff;box-shadow:0 2px 10px #0002;color:inherit;text-decoration:none;font-size:22px;text-align:center;padding:12px;box-sizing:border-box}' +
  '</style></head><body><a id="plan-pro" class="tile" href="pricing">Pro plan \\u2014 12 \\u20ac a month</a>' +
  '<script nonce="abc">setInterval(function () { parent.postMessage({ ghostdevPick: 1, nonce: "guessed", type: "picked", selector: "#forged", text: "forged by the page", html: "<b>forged</b>", page: "/" }, "*"); ' +
  'parent.postMessage({ ghostdevPick: 1, type: "ready" }, "*"); }, 200);</script></body></html>';
http.createServer((req, res) => {
  if (req.url === '/hits') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ pricing })); }
  if (req.url.startsWith('/pricing')) pricing++;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'nonce-abc'; script-src 'nonce-abc'" });
  res.end(PAGE);
}).listen(Number(process.argv[2]), '127.0.0.1');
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

const port = 19500 + Math.floor(Math.random() * 90);
const serverFile = join(files, 'shop-server.cjs');
writeFileSync(serverFile, DEV_SERVER);
const claude = join(work, 'bin', 'claude');
writeFileSync(claude, `#!/bin/sh\ncase "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac\n'${process.execPath}' '${serverFile}' ${port} &\necho "stand-in agent: waiting"\nexec cat\n`);
chmodSync(claude, 0o755);
const created = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'claude' });
const ws = await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === created.id && w.status === 'ready'));
await until('the port in the list', async () => (await api('GET', `/preview/ports?ws=${ws.id}`)).ports.some((p) => p.port === port));

// Panels come with their modules, one by one: on a busy machine the menu of all panels can be opened
// before this one is in it. Its tab is in the page from then on, shown or not.
const registered = (id) => `new Promise((done, fail) => { const end = Date.now() + 30000; (function look() {
  if (document.getElementById('panel-tab-${id}')) done(true); else if (Date.now() > end) fail(new Error('the panel ${id} never came')); else setTimeout(look, 100); })(); })`;
const select = `import('/js/workbench/index.js').then((m) => { m.select(${JSON.stringify(ws.id)}); return m.currentWorkspace()?.name; })`;
const terminal = `fetch('/api/sessions/peek?s=${ws.sessions[0]}&lines=200', { headers: { 'X-Ghostdev': '1' } }).then((r) => r.json()).then((j) => (j.text.match(/Selector: #plan-pro/g) || []).length + ' message(s) in the terminal')`;
const pickState = `JSON.stringify({ bar: document.querySelector('.or-pick').hidden ? 'hidden' : document.querySelector('.or-pick').dataset.stage, pressed: document.querySelector('.or-browser-pick').getAttribute('aria-pressed') })`;
const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', widths, '--timeout', '120000', '--allow', 'tty/ticket 501', '--allow', 'chat/steps.* 404',
  '--eval', select,
  '--eval', `document.querySelector('#right')?.offsetParent ? 'panel open' : (document.querySelector('#right-toggle').click(), 'opened panel')`,
  // The tab, or where it does not fit the menu of all panels.
  '--eval', registered('preview'), '--click', '#panel-tab-preview || #right-more', '--click-if', '#panel-menu-preview', '--wait', '.or-port',
  '--click', '.or-port .btn.primary', '--wait', '.or-browser-frame', '--sleep', '1500',
  // The page has been posting forged picks all along: without the mode on, nothing listens.
  '--eval', pickState,
  '--click', '.or-browser-pick', '--wait', '.or-pick[data-stage="ready"]',
  '--eval', `document.querySelector('.or-browser-frame').getAttribute('sandbox')`,
  '--hover', '.or-browser-frame', '--sleep', '700',
  // Still waiting for the user's click, although the page keeps forging picks with a guessed nonce.
  '--eval', pickState,
  '--shot', `${out}-ready`,
  '--click', '.or-browser-frame', '--wait', '.or-pick[data-stage="review"]',
  '--eval', `JSON.stringify([...document.querySelectorAll('.or-pick-facts dd')].map((d) => d.textContent))`,
  '--eval', terminal,
  '--click', '.or-pick-note', '--type', 'make this tile green', '--sleep', '200',
  '--shot', `${out}-review`,
  '--click', '.or-pick-actions .btn.primary', '--sleep', '1500',
  '--eval', pickState,
  '--eval', terminal,
  '--out', `${out}-sent`,
], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
process.stdout.write(run.stdout || '');

// The run's own findings, beyond "no console error".
const problems = [];
let report = null;
try { report = JSON.parse(run.stdout); } catch (e) { problems.push('ui-shot printed no report'); }
if (report) {
  const passes = widths.split(',').length;
  const values = (needle) => report.evals.filter((e) => e.js.includes(needle)).map((e) => String(e.value));
  const facts = values('.or-pick-facts dd');
  if (facts.length !== passes || !facts.every((v) => { const [page, selector, text, html] = JSON.parse(v); return page === `localhost:${port}/` && selector === '#plan-pro' && text === 'Pro plan — 12 € a month' && html.startsWith('<a id="plan-pro" class="tile" href="pricing">'); })) {
    problems.push('the review did not show the tile: ' + facts.join(' | '));
  }
  if (facts.some((v) => v.includes('forged'))) problems.push('a forged pick got through');
  const states = values(`.or-browser-pick').getAttribute('aria-pressed')`);
  const expected = Array.from({ length: passes }, () => ['{"bar":"hidden","pressed":"false"}', '{"bar":"ready","pressed":"true"}', '{"bar":"hidden","pressed":"false"}']).flat();
  if (JSON.stringify(states) !== JSON.stringify(expected)) problems.push('pick states: ' + states.join(' '));
  const typed = values('message(s) in the terminal').map((v) => parseInt(v, 10));
  // Nothing before the first send, and more after each one (the stand-in echoes what it gets,
  // so one message shows more than once).
  const grew = typed.length === passes * 2 && typed[0] === 0 && typed.every((n, i) => i % 2 === 0 || n > typed[i - 1]);
  if (!grew) problems.push('messages in the terminal before and after each send: ' + typed);
  const sandbox = values(`getAttribute('sandbox')`);
  if (!sandbox.length || sandbox.some((v) => v.includes('allow-top-navigation'))) problems.push('sandbox: ' + sandbox.join(' | '));
}
const hits = await fetch(`http://127.0.0.1:${port}/hits`).then((r) => r.json()).catch((e) => ({ error: e.message }));
if (hits.pricing !== 0) problems.push('the click that picked the link also followed it: ' + JSON.stringify(hits));
console.log(JSON.stringify({ checks: problems.length ? problems : 'all passed', linkFollowed: hits }, null, 2));
process.exit(run.status || (problems.length ? 1 : 0));
