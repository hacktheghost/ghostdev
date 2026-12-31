#!/usr/bin/env node
// Looks at the setup page of the desktop application, from nothing to a first session. Run it
// inside a throwaway stack, whose stand-in CLIs play the sign-in (no real account is touched):
//
//   scripts/ui-stack.sh --desktop --fake-clis --open --demo -- node scripts/ui-setup-check.mjs [--out PREFIX] [--width 1440,390]
//
// Per width it walks: the page as it shows by itself (first width: it must not come back once
// it was finished), the choices, an install dialog, a sign-in and the way back by itself, a
// new project with a refused name, "Start", and the session that opens. Then the same page as a
// Windows without Git or agents would see it, in the four languages: those answers are made up
// in the page, since nothing here is Windows.
// Screenshots: PREFIX-<step>-W.png. Exit status 1 when a check or the browser complains.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work } = process.env;
if (!origin || !work) {
  console.error('ui-setup-check: run it through scripts/ui-stack.sh --desktop --fake-clis --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-setup');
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
const fits = `(() => { const root = document.querySelector('#setup-page'); const box = root.getBoundingClientRect(); const seen = [...root.querySelectorAll('*')].map((e) => [e, e.getBoundingClientRect()]).filter(([e, b]) => b.width > 1 && !e.closest('.su-said')); const small = matchMedia('(pointer: coarse)').matches ? [...root.querySelectorAll('button:not(.linklike), a.btn')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && b.height < 40; }).map((e) => e.id || e.className) : []; return 'fits ' + JSON.stringify({ inside: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight + 1, page: document.documentElement.scrollWidth <= innerWidth, wide: seen.filter(([, b]) => b.right > box.right + 1).map(([e]) => e.className || e.tagName), small }); })()`;
const shell = `(window.ghostdevShell = { openExternal() {}, download() {}, reveal() {} }, 'shell')`;
const auto = `import('/js/setup/index.js').then((m) => m.initSetup()).then(() => 'auto ' + !!document.querySelector('#setup-page[open]'))`;
const open = `import('/js/setup/index.js').then((m) => { m.openSetup(); return 'open'; })`;
const settled = `new Promise((r) => { const t = setInterval(() => { if (!document.querySelector('#setup-again')?.disabled) { clearInterval(t); r('settled'); } }, 100); })`;
const pickIn = (group, value) => `(() => { const i = document.querySelector('#setup-page input[name="su-${group}"][value="${value}"]'); i.click(); return 'picked ' + i.value; })()`;
const setName = (name) => `(() => { const i = document.querySelector('#setup-name'); i.value = ${JSON.stringify(name)}; i.dispatchEvent(new Event('input')); return 'typed'; })()`;
const answer = `fetch('/api/accounts').then((r) => r.json()).then((j) => fetch('/api/sessions/send', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ s: j.agents.find((a) => a.id === 'claude').flow, text: 'code', enter: true }) })).then((r) => 'answered ' + r.status)`;

// The same page on a Windows with nothing on it.
const windows = `(() => {
  const real = window.fetch;
  const say = (body) => Promise.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }));
  const setup = { desktop: true, platform: 'win32', done: false, show: true, folder: 'C:\\\\Users\\\\ada\\\\Projects', writable: true, unsigned: true,
    git: { ok: false, version: null, page: 'https://git-scm.com/downloads/win', command: 'winget install --id Git.Git -e --source winget' },
    shell: { choosable: true, fixed: false, default: 'powershell', shells: [{ id: 'powershell', name: 'Windows PowerShell', by: 'windows', version: null }, { id: 'cmd', name: 'Command Prompt', by: 'windows', version: null }],
      better: { id: 'pwsh', name: 'PowerShell 7', page: 'https://learn.microsoft.com/powershell/', command: 'winget install --id Microsoft.PowerShell --source winget' } } };
  const tool = (id, name, latest) => ({ id, kind: 'tool', name, command: null, docs: 'https://example.com/' + id, notes: null, available: false, version: null, path: null, by: null, mine: false, problem: null, latest, update: false, skipped: false, keep: true, keepSet: false, selfUpdates: false, previous: null, node: false, running: 0, older: 0, superseded: null });
  const software = { updates: true, keep: true, paused: false, nextAt: Date.now() + 7e7, lastAt: null, items: [tool('pwsh', 'PowerShell 7', '7.7.1'), tool('git', 'Git', '2.56.1')], jobs: [], history: [] };
  window.fetch = async (url, options) => {
    const path = new URL(String(url?.url || url), location.href).pathname;
    if (path.endsWith('/api/setup')) { const body = options?.body && JSON.parse(options.body); if (body?.shell) setup.shell.default = body.shell; return say(setup); }
    if (path.endsWith('/api/projects/discover')) return say([]);
    if (path.endsWith('/api/agents/versions')) { const v = await (await real(url, options)).json(); for (const a of v.agents) Object.assign(a, { available: false, installed: null, installCommand: a.installCommand || 'x' }); return say(v); }
    if (path.endsWith('/api/software')) return say(software);
    if (path.endsWith('/api/accounts')) return say({ agents: [] });
    return real(url, options);
  };
  return 'windows';
})()`;
const speak = (lang) => `import('/js/i18n/index.js').then((m) => { document.querySelector('#setup-page')?.close(); m.setLang('${lang}'); return 'lang'; })`;
const bottom = `(() => { const s = document.querySelector('#setup-page .su-scroll'); s.scrollTop = s.scrollHeight; return 'bottom'; })()`;

for (const [i, width] of widths.entries()) {
  for (const s of await api('GET', '/sessions')) await api('POST', '/sessions/kill', { s: s.name });
  for (const w of await api('GET', '/workspaces')) await api('POST', '/workspaces/delete', { id: w.id }).catch(() => {});
  for (const p of await api('GET', '/projects')) await api('POST', '/projects/remove', { id: p.id, force: true });
  rmSync(join(work, 'home', '.claude', 'in'), { force: true });
  rmSync(join(work, 'home', '.codex', 'in'), { force: true });
  await api('GET', '/accounts?refresh=1');
  const project = `first-${width}`;

  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '150000', '--allow', 'tty/ticket 501', '--allow', 'chat/steps.* 404', '--allow', 'setup/folder 400',
    '--wait', '#topbar', '--sleep', '500', '--eval', shell, '--eval', i ? open : auto, '--wait', '#setup-agents', '--eval', settled, '--sleep', '300',
    '--eval', `'page ' + ${text('#setup-page')}`, '--eval', fits, '--shot', `${out}-page`, '--eval', bottom, '--sleep', '150', '--shot', `${out}-page-end`,
    // ---- an agent that is not there: the same dialog as everywhere, and back ----
    '--click', '#setup-page .is-absent .btn', '--wait', '#agent-setup-dialog .ask-actions .btn', '--sleep', '400', '--shot', `${out}-install`, '--click', '#agent-setup-dialog .ask-actions .btn',
    // ---- signing in: the page steps aside and comes back when it is done ----
    '--click', '#setup-page .su-choice:has(input[value="claude"]) > .btn', '--wait', '#acc-signin-ok', '--sleep', '200', '--click', '#acc-signin-ok',
    '--wait', '#setup-pending', '--wait', '#acc-flow', '--sleep', '700', '--eval', `'pending ' + ${text('#setup-pending')}`, '--shot', `${out}-pending`,
    '--eval', answer, '--wait', '#setup-page', '--eval', settled, '--sleep', '300', '--eval', `'back ' + ${text('#setup-agents .is-on')}`,
    // ---- a new project ----
    '--eval', pickIn('folder', '~new'), '--wait', '#setup-name', '--eval', setName('a/b'), '--click', '#setup-start', '--wait', '#setup-alert', '--eval', `'refused ' + ${text('#setup-alert')}`, '--shot', `${out}-refused`,
    '--eval', setName(project), '--eval', `'where ' + ${text('.su-new')}`, '--click', '#setup-start', '--sleep', '2500',
    '--eval', `fetch('/api/workspaces').then((r) => r.json()).then((w) => 'made ' + JSON.stringify(w.map((x) => [x.name, x.kind, x.agent, x.status, !!x.projectId])) + ' open ' + !!document.querySelector('#setup-page'))`, '--shot', `${out}-session`,
    '--eval', auto.replace("'auto '", "'again '"),
    // ---- a Windows with nothing on it ----
    '--eval', windows, ...['en', 'es', 'pt', 'fr'].flatMap((lang) => ['--eval', speak(lang), '--sleep', '200', '--eval', open, '--wait', '#setup-shell', '--eval', settled, '--sleep', '250',
      '--eval', fits, '--eval', `'windows-${lang} ' + ${text('#setup-page')}`, '--shot', `${out}-windows-${lang}`, '--eval', bottom, '--sleep', '100', '--shot', `${out}-windows-${lang}-end`]),
    '--eval', pickIn('shell', 'cmd'), '--sleep', '300', '--eval', `'shell ' + ${text('#setup-shell .is-on')}`,
    '--click', '#setup-skip', '--sleep', '300', '--eval', `'skipped ' + !document.querySelector('#setup-page')`,
  ], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });

  let report;
  try { report = JSON.parse(run.stdout); } catch (e) { problems.push(`${width}: ui-shot printed no report`); process.stdout.write(run.stdout || ''); continue; }
  console.log(JSON.stringify({ width, ...report, evals: (report.evals || []).map((e) => e.value) }, null, 2));
  if (run.status) problems.push(`${width}: ui-shot exit status ${run.status}`);
  const said = (prefix) => (report.evals || []).map((e) => String(e.value)).filter((v) => v.startsWith(prefix + ' ')).map((v) => v.slice(prefix.length + 1));
  const has = (prefix, re) => check(said(prefix).length && said(prefix).every((v) => re.test(v)), `${width}: ${prefix}: ${said(prefix).join(' | ') || 'nothing'} is not ${re}`);
  if (!i) has('auto', /^true$/);
  has('page', /Set up ghostdev.*Project.*demo.*Agent.*Claude Code.*Not signed in yet.*Only a terminal.*Git \d.*Start/);
  has('fits', /^\{"inside":true,"page":true,"wide":\[\],"small":\[\]\}$/);
  has('pending', /Finish signing in to Claude Code.*Continue setup/);
  has('back', /Claude Code.*Signed in/);
  has('refused', /cannot have that name/);
  has('where', new RegExp(`Projects/${project}$`));
  has('made', new RegExp(`\\["${project}","main","claude","ready",true\\].* open false$`));
  has('again', /^false$/);
  has('windows-en', /Git is not installed.*Install Git.*PowerShell 7 recommended.*Install PowerShell 7.*Windows PowerShell.*Why did Windows warn me.*No agent is installed yet/);
  has('windows-es', /Preparar ghostdev.*Git no está instalado.*Empezar/);
  has('windows-pt', /Preparar o ghostdev.*Começar/);
  has('windows-fr', /Préparer ghostdev.*Commencer/);
  has('shell', /Command Prompt|cmd/);
  has('skipped', /^true$/);
}
console.log(JSON.stringify({ checks: problems.length ? problems : 'all passed' }, null, 2));
process.exit(problems.length ? 1 : 0);
