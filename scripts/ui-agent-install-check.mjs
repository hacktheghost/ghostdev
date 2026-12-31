#!/usr/bin/env node
// Looks at running an agent's install command yourself ("Other ways" of the installation, which
// ui-software-check.mjs walks) on a machine where that plain command fails: Node 20.19.2,
// an npm folder that belongs to root, and a vendor whose server is not reached. Run it inside a
// throwaway stack with stand-ins for npm, node, the registry and nodejs.org (nothing real is
// installed or downloaded):
//
//   scripts/ui-stack.sh --fake-npm --open --demo -- node scripts/ui-agent-install-check.mjs [--out PREFIX] [--width 1440,390]
//
// Per width it walks: the agents list, the check before installing Qwen Code (what was found,
// the private Node), a failed `npm install -g` and its card, the way out from that card (the
// download, the command, success), Gemini CLI in a folder of its own, a CLI that is there and
// cannot start, and the removal of the private Node.
// Screenshots: PREFIX-<step>-W.png. Exit status 1 when a check or the browser complains.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work } = process.env;
if (!origin || !work) {
  console.error('ui-agent-install-check: run it through scripts/ui-stack.sh --fake-npm --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-agent-install');
const widths = option('--width', '1440,390').split(',');

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', connection: 'close' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const problems = [];
const check = (ok, what) => { if (!ok) problems.push(what); };
const text = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.innerText || '').replace(/\\s+/g, ' ').trim()`;
// Inside the screen, no sideways scrolling, and on a phone no button under 40 px (docs/mobile.md).
const fits = (sel) => `(() => { const root = document.querySelector(${JSON.stringify(sel)}); const box = root.getBoundingClientRect(); const all = [...root.querySelectorAll('*')].map((e) => [e, e.getBoundingClientRect()]).filter(([, b]) => b.width); const small = matchMedia('(pointer: coarse)').matches ? [...root.querySelectorAll('button, a.btn, summary')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.height < 40 || b.width < 40); }).map((e) => e.className || e.tagName) : []; const wide = all.filter(([e, b]) => b.right > innerWidth + 1).map(([e]) => e.className || e.tagName); return 'fits ' + JSON.stringify({ inside: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight + 1, page: document.documentElement.scrollWidth <= innerWidth, wide, small }); })()`;
// Enter in the terminal that is open: this stack has no ttyd. Only once the line is typed.
const enter = `(async () => { const { runs } = await (await fetch('/api/agents/setup-state')).json(); const s = runs.filter((r) => r.state === 'open').pop().session; for (let i = 0; i < 50; i++) { const p = await (await fetch('/api/sessions/peek?lines=60&s=' + s)).json(); if (p.text.includes('exit %s')) break; await new Promise((r) => setTimeout(r, 100)); } return 'enter ' + (await fetch('/api/sessions/send', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ s, keys: ['Enter'] }) })).status; })()`;
const openList = `import('/js/settings/agents.js').then((m) => { m.openAgents(); return 'list'; })`;
// The command the dialog no longer offers here, because it would fail: asked of the server.
const direct = (id, method) => `fetch('/api/agents/setup', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ id: '${id}', action: 'install', method: '${method}' }) }).then((r) => r.json()).then((j) => 'typed ' + j.command)`;
const button = (id) => `#agents-dialog .agent-setup-btn[data-agent="${id}"]`;
const cardX = '#agent-setup-card .acc-flow-head .iconbtn:last-child';

// No Enter is pressed anywhere before this: the npm and node of a setup terminal must be the
// stand-ins, or the check would really install. The typed line is wiped (Ctrl-U), never run.
async function onlyStandIns() {
  const { session } = await api('POST', '/agents/setup', { id: 'qwen', action: 'install', method: 'npm' });
  await api('POST', '/sessions/send', { s: session, keys: ['C-u'] });
  await api('POST', '/sessions/send', { s: session, text: 'command -v npm node', enter: true });
  let found = [];
  for (let i = 0; i < 50 && found.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 100));
    found = String((await api('GET', `/sessions/peek?s=${session}&lines=60`)).text).split('\n').map((l) => l.trim()).filter((l) => /^\/\S*\/(npm|node)$/.test(l));
  }
  await api('POST', '/sessions/kill', { s: session });
  await api('POST', '/agents/setup-dismiss', { session });
  return found.length === 2 && found.every((f) => f.startsWith(join(work, 'npm-bin') + '/'));
}
if (!await onlyStandIns()) {
  console.error('ui-agent-install-check: the terminals of this stack do not find the stand-in npm; nothing was run');
  process.exit(2);
}

for (const width of widths) {
  for (const s of await api('GET', '/sessions')) await api('POST', '/sessions/kill', { s: s.name });
  if ((await api('GET', '/agents/setup-state')).runtime.installed) await api('POST', '/agents/runtime', { action: 'remove' });
  for (const r of (await api('GET', '/agents/setup-state')).runs) await api('POST', '/agents/setup-dismiss', { session: r.session });
  rmSync(join(work, 'state', 'tools'), { recursive: true, force: true });
  await api('GET', '/agents/versions?refresh=1');

  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '120000', '--allow', 'tty/ticket 501', '--allow', 'chat/steps.* 404',
    '--wait', '#topbar', '--eval', openList, '--wait', button('qwen'), '--sleep', '300', '--eval', fits('#agents-dialog'), '--shot', `${out}-list`,
    // ---- before: what was found, and how it is avoided ----
    '--click', button('qwen'), '--wait', '#sw-go', '--eval', `(document.querySelector('#agent-setup-dialog .sw-others').open = true, 'opened')`, '--click', '#sw-terminal', '--wait', '#agent-setup-node', '--sleep', '200',
    '--eval', `'before ' + ${text('#agent-setup-dialog')}`, '--eval', fits('#agent-setup-dialog'), '--shot', `${out}-preflight`,
    '--click', '#agent-setup-dialog .ask-actions .btn', '--eval', `(document.querySelector('#agents-dialog')?.close(), 'closed')`,
    // ---- the command that fails, and its card ----
    '--eval', direct('qwen', 'npm'), '--eval', enter, '--wait', '#agent-setup-card.is-failed', '--sleep', '300',
    '--eval', `'failed ' + ${text('#agent-setup-card')}`, '--eval', fits('#agent-setup-card'), '--shot', `${out}-failed`,
    '--click', '#agent-setup-card .as-details summary', '--sleep', '200', '--eval', fits('#agent-setup-card'), '--shot', `${out}-details`,
    // ---- the way out: its own Node, then the command again ----
    '--click', '#agent-setup-card .as-remedies .btn.primary', '--wait', '#agent-setup-node', '--click', '#agent-setup-node',
    '--wait', '.as-progress', '--sleep', '400', '--eval', `'progress ' + ${text('#agent-setup-dialog')}`, '--shot', `${out}-download`,
    '--wait', '#agent-setup-ok', '--sleep', '200', '--eval', `'ready ' + ${text('#agent-setup-dialog')}`, '--shot', `${out}-ready`,
    '--click', '#agent-setup-ok', '--sleep', '500', '--eval', enter, '--wait', '#agent-setup-card.is-ok', '--sleep', '300',
    '--eval', `'ok ' + ${text('#agent-setup-card')}`, '--eval', fits('#agent-setup-card'), '--shot', `${out}-ok`,
    '--click', '#as-close-terminal', '--sleep', '500', '--eval', `'gone ' + !document.querySelector('#agent-setup-card')`,
    // ---- only the folder in the way; and a copy that cannot start ----
    '--eval', `import('/js/settings/agent-setup.js').then((m) => { m.startSetup({ id: 'gemini', name: 'Gemini CLI' }, 'install'); return 'dialog'; })`, '--wait', '#agent-setup-ok', '--sleep', '200',
    '--eval', `'folder ' + ${text('#agent-setup-dialog')}`, '--shot', `${out}-folder`, '--click', '#agent-setup-dialog .ask-actions .btn',
    '--eval', direct('pi', 'npm-user'), '--eval', enter,
    '--wait', '#agent-setup-card.is-failed', '--sleep', '300', '--eval', `'broken ' + ${text('#agent-setup-card')}`, '--shot', `${out}-broken`,
    '--click', cardX, '--sleep', '300',
    '--eval', openList, '--wait', `${button('pi')}[data-action="repair"]`, '--wait', '#as-node-row', '--sleep', '300',
    '--eval', `'list ' + ${text('#agents-dialog')}`, '--eval', fits('#agents-dialog'), '--shot', `${out}-list-after`,
    '--eval', `(document.querySelector('#as-node-row').scrollIntoView({ block: 'center' }), 'scrolled')`, '--sleep', '200', '--shot', `${out}-node`,
    '--click', '#as-node-remove', '--wait', 'dialog[open] .btn.danger[type=submit]', '--sleep', '200', '--eval', `'remove ' + ([...document.querySelectorAll('dialog[open]')].pop().innerText).replace(/\\s+/g, ' ')`, '--shot', `${out}-remove`,
    '--click', 'dialog[open] .btn.danger[type=submit]', '--sleep', '1200', '--eval', `'removed ' + !document.querySelector('#as-node-row')`,
  ], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });

  let report;
  try { report = JSON.parse(run.stdout); } catch (e) { problems.push(`${width}: ui-shot printed no report`); process.stdout.write(run.stdout || ''); continue; }
  console.log(JSON.stringify({ width, ...report, evals: (report.evals || []).map((e) => e.value) }, null, 2));
  if (run.status) problems.push(`${width}: ui-shot exit status ${run.status}`);
  const said = (prefix) => (report.evals || []).map((e) => String(e.value)).filter((v) => v.startsWith(prefix + ' ')).map((v) => v.slice(prefix.length + 1));
  const has = (prefix, re) => check(said(prefix).length && said(prefix).every((v) => re.test(v)), `${width}: ${prefix}: ${said(prefix).join(' | ') || 'nothing'} is not ${re}`);
  has('fits', /^\{"inside":true,"page":true,"wide":\[\],"small":\[\]\}$/);
  has('before', /cannot be reached.*needs Node 22\+ and this machine has 20\.19\.2.*npm installs into \/usr\/local.*its own Node 24.*tools\/node-cli @qwen-code\/qwen-code@latest.*Download Node and continue/);
  has('typed', /^npm install -g (@qwen-code\/qwen-code@latest$|--prefix .*pi-coding-agent@latest$)/);
  has('failed', /Qwen Code was not installed.*\/usr\/local\/lib\/node_modules\/@qwen-code, where you have no permission.*needs Node 22\+, and it was run with 20\.19\.2.*Use ghostdev’s own Node/);
  has('progress', /Asking nodejs|Downloading Node: [\d.]+ of 0\.\d MB|Checking the download|Unpacking/);
  has('ready', /Open terminal/);
  has('ok', /Qwen Code 0\.34\.0 is installed and starts/);
  has('gone', /^true$/);
  has('folder', /npm installs into \/usr\/local.*tools\/npm @google\/gemini-cli@latest.*Open terminal/);
  has('broken', /Pi is installed but does not start.*needs Node 22\+, and it was run with 20\.19\.2/);
  has('list', /Pi.*Installed, cannot run.*Used by: Qwen Code/);
  has('remove', /Qwen Code/);
  has('removed', /^true$/);
}
console.log(JSON.stringify({ checks: problems.length ? problems : 'all passed' }, null, 2));
process.exit(problems.length ? 1 : 0);
