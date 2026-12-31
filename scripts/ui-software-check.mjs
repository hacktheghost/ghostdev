#!/usr/bin/env node
// Looks at programs being installed and kept up to date without a terminal. Run it inside a
// throwaway stack with stand-ins for npm, node, the registry and the vendors (nothing real is
// installed or downloaded):
//
//   scripts/ui-stack.sh --fake-npm --open --demo -- node scripts/ui-software-check.mjs [--out PREFIX] [--width 1440,390]
//
// Per width it walks: the list, the one confirmation, the steps and what is under Details, Cancel
// (nothing is left), the installation, a failure and its way out, an update that waits for the
// user and its badge, one that goes in by itself, a broken one that is taken back, going back a
// version, the same in Spanish, and the setup page of a Windows: PowerShell 7 and Git missing,
// being installed, failed and there. Those last answers are made up in the page, since nothing
// here is Windows. Screenshots: PREFIX-<step>-W.png. Exit status 1 when a check or the browser complains.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work } = process.env;
if (!origin || !work || !existsSync(join(work, 'npm-bin'))) {
  console.error('ui-software-check: run it through scripts/ui-stack.sh --fake-npm --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-software');
const widths = option('--width', '1440,390').split(',');
const QWEN = '@qwen-code/qwen-code', PI = '@earendil-works/pi-coding-agent';

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', connection: 'close' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const item = async (id) => (await api('GET', '/software')).items.find((i) => i.id === id);
const publish = (all) => writeFileSync(join(work, 'published.json'), JSON.stringify(all));
const problems = [];
const check = (ok, what) => { if (!ok) problems.push(what); };
const text = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.innerText || '').replace(/\\s+/g, ' ').trim()`;
// Inside the screen, no sideways scrolling, and on a phone no button under 40 px (docs/mobile.md).
const fits = (sel) => `(() => { const root = document.querySelector(${JSON.stringify(sel)}); const box = root.getBoundingClientRect(); const all = [...root.querySelectorAll('*')].map((e) => [e, e.getBoundingClientRect()]).filter(([e, b]) => b.width > 1 && !e.closest('.sw-sr, .su-said, pre')); const small = matchMedia('(pointer: coarse)').matches ? [...root.querySelectorAll('button:not(.linklike), a.btn, summary')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.height < 40 || b.width < 40); }).map((e) => e.id || e.className || e.innerText) : []; const wide = all.filter(([, b]) => b.right > Math.min(innerWidth, box.right) + 1).map(([e]) => e.className || e.tagName); return 'fits ' + JSON.stringify({ inside: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight + 1, page: document.documentElement.scrollWidth <= innerWidth, wide, small }); })()`;
const list = `import('/js/settings/agents.js').then((m) => { m.openAgents(); return 'list'; })`;
const button = (id, action) => `#agents-dialog .agent-setup-btn[data-agent="${id}"][data-action="${action}"]`;
const state = (id, s, root = '#agent-setup-dialog') => `${root} .sw-job[data-software="${id}"][data-state="${s}"]`;
const show = (sel) => `(document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: 'center' }), 'scrolled')`;
const speak = (lang) => `import('/js/i18n/index.js').then((m) => { m.setLang('${lang}'); return 'lang'; })`;
const row = (id) => `#agents-dialog .agent[data-id="${id}"]`;

// The setup page of a Windows. window.win(change) moves it on, as the events of the server would.
const windows = `(() => {
  const real = window.fetch;
  const say = (body) => Promise.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }));
  const tool = (id, name, latest) => ({ id, kind: 'tool', name, command: null, docs: 'https://example.com/' + id, notes: 'https://example.com/notes', available: false, version: null, path: null, by: null, mine: false, problem: null, latest, update: false, skipped: false, keep: true, keepSet: false, selfUpdates: false, previous: null, node: false, running: 0, older: 0, superseded: null });
  const s = { updates: true, keep: true, paused: false, nextAt: Date.now() + 7e7, lastAt: null, items: [tool('pwsh', 'PowerShell 7', '7.7.1'), tool('git', 'Git', '2.56.1')], jobs: [], history: [] };
  const setup = { desktop: true, platform: 'win32', done: false, show: true, folder: 'C:\\\\Users\\\\ada\\\\Projects', writable: true, unsigned: false,
    git: { ok: false, version: null, page: 'https://git-scm.com/downloads/win', command: 'winget install --id Git.Git -e --source winget' },
    shell: { choosable: true, fixed: false, default: 'powershell', shells: [{ id: 'powershell', name: 'Windows PowerShell', by: 'windows', version: '5.1', recommended: true }, { id: 'cmd', name: 'Command Prompt', by: 'windows', version: null }],
      better: { id: 'pwsh', name: 'PowerShell 7', page: 'https://learn.microsoft.com/powershell/', command: 'winget install --id Microsoft.PowerShell --source winget' } } };
  const steps = (...states) => ['download', 'install', 'check'].map((id, i) => ({ id, state: states[i] || 'waiting', received: id === 'download' ? 61e6 : 0, total: id === 'download' ? 115e6 : 0 }));
  const job = (id, more) => ({ key: id + '1', id, name: s.items.find((i) => i.id === id).name, kind: 'tool', action: 'install', method: 'managed', by: 'user', state: 'running', wait: null, from: null, to: '7.7.1', cause: null, params: {}, also: [], detail: '', others: [], kept: null, steps: steps('running'),
    facts: [{ kind: 'file', url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-x64.zip', from: 'github.com', sha256: 'ab'.repeat(32), checked: true }], output: '', queuedAt: 1, startedAt: 2, endedAt: null, ...more });
  const put = (j) => { s.jobs = [...s.jobs.filter((x) => x.id !== j.id), j]; };
  window.win = async (what) => {
    if (what === 'fail') put(job('git', { to: '2.56.1', state: 'failed', cause: 'checksum', steps: steps('failed'), endedAt: 3 }));
    if (what === 'done') {
      put(job('pwsh', { state: 'done', steps: steps('done', 'done', 'done'), endedAt: 3 }));
      Object.assign(s.items[0], { available: true, version: '7.7.1', path: 'C:\\\\Users\\\\ada\\\\AppData\\\\Local\\\\ghostdev\\\\tools\\\\bin\\\\pwsh.cmd', by: 'ghostdev', mine: true });
      setup.shell.better = null; setup.shell.shells = [{ id: 'pwsh', name: 'PowerShell 7', by: 'ghostdev', version: '7.7.1', recommended: true }, ...setup.shell.shells.map((x) => ({ ...x, recommended: false }))];
    }
    if (what === 'theirs') { s.jobs = []; Object.assign(s.items[0], { by: 'store', mine: false, keep: false, version: '7.7.0', update: true }); setup.shell.shells[0].version = '7.7.0'; Object.assign(s.items[1], { available: true, version: '2.56.1', by: 'installer', keep: false }); Object.assign(setup.git, { ok: true, version: '2.56.1' }); }
    await (await import('/js/settings/software-state.js')).loadSoftware();
    return 'win ' + what;
  };
  window.fetch = async (url, options) => {
    const at = new URL(String(url?.url || url), location.href), path = at.pathname, body = options?.body && JSON.parse(options.body);
    if (path.endsWith('/api/setup')) { if (body?.shell) setup.shell.default = body.shell; return say(setup); }
    if (path.endsWith('/api/software')) return say(s);
    if (path.endsWith('/api/software/plan')) return say({ method: 'managed', from: 'github.com', what: 'PowerShell 7', where: 'C:\\\\Users\\\\ada\\\\AppData\\\\Local\\\\ghostdev\\\\tools\\\\managed\\\\pwsh', blocked: [], warnings: [], id: 'pwsh', name: s.items.find((i) => i.id === at.searchParams.get('id')).name, kind: 'tool', action: 'install', installed: null, version: '7.7.1', size: 115e6, mb: 300, docs: '', unreachable: false, others: [], replaces: null, terminal: false, superseded: null });
    if (path.endsWith('/api/software/install')) { put(job(body.id, body.id === 'git' ? { to: '2.56.1' } : {})); return say({ job: s.jobs.find((j) => j.id === body.id) }); }
    if (path.endsWith('/api/projects/discover')) return say([]);
    if (path.endsWith('/api/accounts')) return say({ agents: [] });
    return real(url, options);
  };
  return 'windows';
})()`;
const setupPage = `import('/js/setup/index.js').then((m) => { document.querySelector('#setup-page')?.close(); m.openSetup(); return 'open'; })`;
const closeAll = `([...document.querySelectorAll('dialog[open]')].reverse().forEach((d) => d.close()), 'closed')`;

for (const width of widths) {
  const said = [];
  const look = (name, ...steps) => {
    const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501', '--allow', 'chat/steps.* 404', '--wait', '#topbar', '--sleep', '300', ...steps], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
    let report;
    try { report = JSON.parse(run.stdout); } catch (e) { problems.push(`${width}: ${name}: ui-shot printed no report`); process.stdout.write(run.stdout || ''); return; }
    const values = (report.evals || []).map((e) => String(e.value));
    said.push(...values);
    console.log(JSON.stringify({ width, name, ...report, evals: values.filter((v) => !/^(scrolled|list|lang|closed|open|windows)$/.test(v)) }, null, 2));
    if (run.status) problems.push(`${width}: ${name}: ui-shot exit status ${run.status}`);
  };
  const has = (prefix, re) => { const v = said.filter((x) => x.startsWith(prefix + ' ')).map((x) => x.slice(prefix.length + 1)); check(v.length && v.every((x) => re.test(x)), `${width}: ${prefix}: ${v.join(' | ') || 'nothing'} is not ${re}`); };
  const say = (prefix, sel) => ['--eval', `'${prefix} ' + ${text(sel)}`];
  const shot = (name) => ['--sleep', '250', '--shot', `${out}-${name}`];

  // As on the first day. The server uses an answer about the newest version for a minute, and the
  // width before ended with 0.38.0: it is asked again while Qwen Code is still there to ask for.
  publish({ [QWEN]: { version: '0.34.0' }, [PI]: { version: '1.12.0' } });
  if ((await item('qwen'))?.available) {
    await new Promise((r) => setTimeout(r, 3500)); // an answer is used for 3 s even by "Check now"
    await api('POST', '/software/check', {});
    check((await item('qwen')).latest === '0.34.0', `${width}: the stand-in registry was not asked again`);
  }
  for (const i of (await api('GET', '/software')).items) if (i.mine && i.available && i.id !== 'node') await api('POST', '/software/remove', { id: i.id });
  if (await item('node')) await api('POST', '/software/remove', { id: 'node' });
  for (const id of ['qwen', 'pi']) { await api('POST', '/software/dismiss', { id }); await api('POST', '/software/settings', { id, keep: true, skip: null }); }
  await api('POST', '/software/settings', { keep: true, paused: false });

  publish({ [QWEN]: { version: '0.34.0', slow: 5000 } });
  look('install', '--eval', list, '--wait', button('qwen', 'install'), '--sleep', '300', '--eval', fits('#agents-dialog'), ...shot('list'),
    '--click', button('qwen', 'install'), '--wait', '#sw-go', ...say('consent', '#agent-setup-dialog'), '--eval', fits('#agent-setup-dialog'), ...shot('consent'),
    '--click', '#sw-go', '--wait', `${state('qwen', 'running')} [data-step="download"][data-state="running"]`, '--sleep', '900', ...say('steps', '#agent-setup-dialog'), '--eval', fits('#agent-setup-dialog'), ...shot('steps'),
    '--click', '#agent-setup-dialog .sw-details summary', '--sleep', '200', ...say('details', '#agent-setup-dialog .sw-details'), '--eval', fits('#agent-setup-dialog'), ...shot('details'),
    '--click', `${state('qwen', 'running')} [data-act="cancel"]`, '--wait', state('qwen', 'cancelled'), ...say('cancelled', '#agent-setup-dialog'), ...shot('cancelled'));
  check(!(await item('qwen')).available, `${width}: cancelled and installed all the same`);
  const left = join(work, 'state', 'tools', 'managed', 'qwen');
  check(!existsSync(left) || !readdirSync(left).filter((n) => n !== 'versions.json').length, `${width}: cancelling left something in ${left}`);

  publish({ [QWEN]: { version: '0.34.0' }, [PI]: { version: '1.12.0', fails: 'ENOSPC' } });
  look('done', '--eval', list, '--wait', state('qwen', 'cancelled', row('qwen')), '--click', `${row('qwen')} [data-act="retry"]`, '--wait', state('qwen', 'done', row('qwen')), '--eval', show(row('qwen')), ...say('done', row('qwen')), ...shot('done'),
    '--click', `${row('qwen')} [data-act="close"]`, '--sleep', '500', ...say('closed', row('qwen')),
    '--click', button('pi', 'install'), '--wait', '#sw-go', '--click', '#sw-go', '--wait', state('pi', 'failed'), ...say('failed', '#agent-setup-dialog'), '--eval', fits('#agent-setup-dialog'), ...shot('failed'));
  publish({ [QWEN]: { version: '0.34.0' } });
  look('way out', '--eval', list, '--wait', state('pi', 'failed', row('pi')), '--eval', show(row('pi')), ...shot('failed-row'), '--click', `${row('pi')} [data-act="retry"]`, '--wait', state('pi', 'done', row('pi')), ...say('repaired', row('pi')));

  // A new version that waits for the user.
  await api('POST', '/software/dismiss', { id: 'pi' });
  await api('POST', '/software/settings', { id: 'qwen', keep: false });
  publish({ [QWEN]: { version: '0.36.0' } });
  look('update', '--eval', list, '--wait', row('qwen'), '--click', '#agent-recheck', '--wait', button('qwen', 'update'), '--eval', show(row('qwen')), ...say('available', row('qwen')), '--click', '#sw-more-qwen', '--wait', '#sw-skip-qwen', ...say('more', row('qwen')), '--eval', show(row('qwen')), '--eval', fits('#agents-dialog'), ...shot('available'),
    '--eval', `(document.querySelector('.sw-updates').scrollIntoView(), 'scrolled')`, ...shot('policy'),
    '--eval', closeAll, '--eval', `import('/js/settings/surface.js').then((m) => { m.openSettings('agents'); return 'open'; })`, '--wait', '#set-agents', ...say('badge', '#settings-agents'), ...shot('badge'), '--eval', closeAll,
    '--eval', list, '--click', button('qwen', 'update'), '--wait', '#sw-go', ...shot('update-consent'), '--click', '#sw-go', '--wait', state('qwen', 'done'), ...say('updated', '#agent-setup-dialog'), ...shot('updated'));

  // One that goes in by itself, and one that does not start.
  await api('POST', '/software/dismiss', { id: 'qwen' });
  await api('POST', '/software/settings', { id: 'qwen', keep: true });
  publish({ [QWEN]: { version: '0.38.0' } });
  look('by itself', '--eval', list, '--wait', row('qwen'), '--click', '#agent-recheck', '--wait', state('qwen', 'done', row('qwen')), '--sleep', '500', ...say('auto', row('qwen')), '--eval', show(row('qwen')), ...shot('auto'),
    '--click', '#sw-history summary', '--sleep', '200', ...say('history', '#sw-history'), '--eval', `(document.querySelector('#sw-history').scrollIntoView(), 'scrolled')`, '--eval', fits('#agents-dialog'), ...shot('history'));
  await api('POST', '/software/dismiss', { id: 'qwen' });
  publish({ [QWEN]: { version: '0.39.0', broken: ['0.39.0'] } });
  look('taken back', '--eval', list, '--wait', row('qwen'), '--click', '#agent-recheck', '--wait', state('qwen', 'failed', row('qwen')), ...say('broken', row('qwen')), '--eval', show(row('qwen')), ...shot('broken'),
    '--eval', closeAll, '--click', '#inbox-button', '--sleep', '400', ...say('notice', '#inbox-pop'), ...shot('notice'));
  check((await item('qwen')).version === '0.38.0', `${width}: a version that does not start stayed in use`);

  publish({ [QWEN]: { version: '0.38.0' }, [PI]: { version: '1.12.0' } });
  await api('POST', '/software/dismiss', { id: 'qwen' });
  await api('POST', '/software/remove', { id: 'pi' });
  await new Promise((r) => setTimeout(r, 3500)); // an answer is used for 3 s
  await api('POST', '/software/check', {});
  look('back', '--eval', list, '--wait', row('qwen'), '--click', '#sw-more-qwen', '--click', '#sw-back-qwen', '--sleep', '300', ...shot('back-ask'), '--click', 'dialog[open]:not(#agents-dialog) .btn.primary', '--wait', state('qwen', 'done', row('qwen')), '--sleep', '300', ...say('back', row('qwen')), '--eval', show(row('qwen')), ...shot('back'),
    '--eval', closeAll, '--eval', speak('es'), '--sleep', '200', '--eval', list, '--wait', row('qwen'), '--sleep', '300', '--click', '#sw-more-qwen', '--sleep', '300', ...say('es-row', row('qwen')), ...say('es-policy', '.sw-updates'), '--eval', fits('#agents-dialog'), ...shot('es-list'), '--eval', `(document.querySelector('.sw-updates').scrollIntoView(), 'scrolled')`, ...shot('es-policy'),
    '--click', button('pi', 'install'), '--wait', '#sw-go', ...say('es-consent', '#agent-setup-dialog'), '--eval', fits('#agent-setup-dialog'), ...shot('es-consent'), '--eval', closeAll, '--eval', speak('en'));

  look('windows', '--eval', windows, '--eval', setupPage, '--wait', '#setup-get-pwsh', '--sleep', '400', ...say('win-missing', '#setup-page'), '--eval', fits('#setup-page'), '--eval', show('#setup-shell'), ...shot('win-missing'),
    '--click', '#setup-get-pwsh', '--wait', '#sw-go', ...say('win-consent', '#agent-setup-dialog'), ...shot('win-consent'), '--click', '#sw-go', '--wait', state('pwsh', 'running', '#setup-shell'), ...say('win-steps', '#setup-shell'), '--eval', show('#setup-shell'), '--eval', fits('#setup-page'), ...shot('win-steps'),
    '--eval', `window.win('fail')`, '--wait', state('git', 'failed', '#setup-git'), ...say('win-failed', '#setup-git'), '--eval', show('#setup-git'), ...shot('win-failed'),
    '--eval', `window.win('done')`, '--wait', '#setup-shell .is-on input[value="pwsh"]', '--sleep', '400', ...say('win-there', '#setup-shell'), '--eval', show('#setup-shell'), '--eval', fits('#setup-page'), ...shot('win-there'),
    '--eval', `window.win('theirs')`, '--eval', setupPage, '--wait', '#setup-get-pwsh', '--sleep', '400', ...say('win-theirs', '#setup-page'), '--eval', show('#setup-shell'), ...shot('win-theirs'),
    '--eval', closeAll, '--eval', list, '--wait', row('pwsh'), ...say('win-tools', '#sw-tools'));

  has('fits', /^\{"inside":true,"page":true,"wide":\[\],"small":\[\]\}$/);
  has('consent', /ghostdev downloads Qwen Code 0\.34\.0 from registry\.npmjs\.org.*tools\/managed\/qwen.*No administrator.*its own Node 24.*Keep it up to date.*Other ways.*Cancel Install$/);
  has('steps', /Installing Qwen Code.*Getting Node.*Downloading.*Installing.*Checking that it starts.*Sign in.*Cancel/);
  has('details', /nodejs.*matches the published checksum.*Package .*npm compares it with the published checksum.*Command .*npm install .*@qwen-code\/qwen-code@0\.34\.0/);
  has('cancelled', /Cancelled\. Nothing was changed\..*Try again/);
  has('done', /0\.34\.0.*Qwen Code 0\.34\.0 is installed and starts\. (Details )?Sign in Close/);
  has('failed', /Pi was not installed.*disk is full.*Nothing was left behind.*Try again.*Run it yourself in a terminal/);
  has('repaired', /Pi 1\.12\.0 is installed/);
  has('available', /0\.34\.0 0\.36\.0 available Update/);
  has('more', /Installed with ghostdev.*Folder .*tools\/bin\/qwen.*Newest 0\.36\.0.*Keep it up to date.*Skip this version.*What changed.*Remove/);
  has('badge', /1 update Manage/);
  has('updated', /Qwen Code went from 0\.34\.0 to 0\.36\.0/);
  has('auto', /0\.38\.0.*Qwen Code went from 0\.36\.0 to 0\.38\.0/);
  has('history', /Qwen Code: 0\.36\.0 → 0\.38\.0 .*Qwen Code: 0\.34\.0 → 0\.36\.0 .*Pi 1\.12\.0 did not go in .*disk is full.*Qwen Code 0\.34\.0 installed/);
  has('broken', /0\.38\.0.*Qwen Code was not updated.*0\.38\.0 stays in use/);
  has('notice', /Qwen Code could not be updated/);
  has('back', /0\.36\.0.*Qwen Code is back at 0\.36\.0\. 0\.38\.0 is skipped/);
  has('es-row', /Instalado con ghostdev.*Mantenerlo actualizado.*No omitir 0\.38\.0.*Qué cambió.*Quitar/);
  has('es-policy', /Actualizaciones Mantener actualizado lo que instala ghostdev.*Próxima comprobación.*Comprobar ahora Pausar actualizaciones/);
  has('es-consent', /¿Instalar Pi\? ghostdev descarga Pi 1\.12\.0 de registry\.npmjs\.org.*Mantenerlo actualizado.*Otras formas.*Cancelar Instalar$/);
  has('win-missing', /Git is not installed.*Install Git.*PowerShell 7 recommended.*Install PowerShell 7.*Windows PowerShell 5\.1 .*Comes with Windows, which updates it.*Command Prompt/);
  has('win-consent', /PowerShell 7 7\.7\.1 from github\.com \(about 115 MB\).*Microsoft’s own package/);
  has('win-steps', /Downloading 61 of 115 MB/);
  has('win-failed', /Git was not installed.*Try again.*By hand/);
  has('win-there', /PowerShell 7 7\.7\.1 recommended.*Installed with ghostdev.*Kept up to date.*PowerShell 7 7\.7\.1 is installed.*New terminals use it/);
  has('win-theirs', /PowerShell 7 7\.7\.0 recommended.*Installed with the Microsoft Store or winget.*Update to 7\.7\.1/);
  has('win-tools', /PowerShell 7 7\.7\.0 7\.7\.1 available Update.*Git 2\.56\.1/);
}
console.log(JSON.stringify({ checks: problems.length ? problems : 'all passed' }, null, 2));
process.exit(problems.length ? 1 : 0);
