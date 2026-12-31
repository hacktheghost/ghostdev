#!/usr/bin/env node
// Looks for folders on the whole machine as a person does it: "Open folder…" and "Browse…", the
// folder browser, and what comes after one is chosen. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --fake-clis --ttyd -- node scripts/ui-browse-check.mjs [--out PREFIX] [--width 1440,390]
//
// Per width W, each with folders of its own beside the files root:
//   PREFIX-home-W.png      where it starts: the home folder, with the places
//   PREFIX-system-W.png    the top of the system, which can be looked at and not chosen
//   PREFIX-outside-W.png   a folder outside the allowed ones: a repository, a link, one without permission
//   PREFIX-hidden-W.png    with the hidden ones; PREFIX-denied-W.png, PREFIX-empty-W.png: nothing to list, and why
//   PREFIX-cut-W.png       a listing too long to show whole; PREFIX-found-W.png: one from past the cut
//   PREFIX-reading-W.png   a folder that takes its time
//   PREFIX-allow-W.png     chosen: "Allow this folder?"; PREFIX-decide-W.png: allowed, it is no repository
//   PREFIX-field-W.png     "Browse…" in Add project, the field filled in
//   PREFIX-new-W.png       "Browse…" in New workspace; PREFIX-roots-W.png: in Settings, Allowed folders
//   PREFIX-relay-W.png     as a paired phone sees it; PREFIX-es-W.png: in Spanish
// The dialog of the desktop application is a stand-in in the page: what is checked is that it is
// used, and that ours takes over when it fails. Exit status: 0, or 1 when a step or a check failed.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work, UI_STACK_FILES: files } = process.env;
if (!origin || !work || !files) {
  console.error('ui-browse-check: run it through scripts/ui-stack.sh --open --demo --fake-clis --ttyd -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-browse');
const widths = option('--width', '1440,390').split(',');

const retry = (ask) => ask().catch(ask);
const api = async (path) => {
  const res = await retry(() => fetch(`${origin}/api${path}`));
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
const until = async (fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const value = await fn();
    if (value) return value;
  }
  return null;
};
const failures = [];
const expect = (what, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); };
let status = 0;
function shot(width, what, steps) {
  // The refusals are part of it: the browser reports each as a failed request.
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501',
    '--allow', '(roots/browse|projects/add|git/(status|forge))[^ ]* 40[0349]', '--allow', 'status of 40[0349]', ...steps], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); }
  expect(`${width}: ${what}`, !run.status);
  status = Math.max(status, run.status ?? 2);
}

const mod = (path, body) => `import('/js/${path}').then((m) => { ${body} })`;
const eventually = (test, what) => ['--eval', `new Promise((done, fail) => { const end = Date.now() + 15000; (function look() {
  let value; try { value = ${test}; } catch (e) { value = null; }
  if (value) done(true); else if (Date.now() > end) fail(new Error(${JSON.stringify('never: ' + what)})); else setTimeout(look, 60); })(); })`];
const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
const at = (path) => eventually(`${q('#browse-folder .br-target')}.textContent === ${JSON.stringify(path)} && !${q('#browse-folder.is-reading')}`, `the browser at ${path}`);
const rows = (names) => eventually(`[...document.querySelectorAll('.br-row')].map((r) => r.dataset.name).join() === ${JSON.stringify(names.join())}`, `the folders ${names}`);
const active = (name) => eventually(`${q('.br-row[aria-selected="true"]')}?.dataset.name === ${JSON.stringify(name)}`, `${name} pointed at`);
const says = (sel, text) => eventually(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((el) => el.textContent.includes(${JSON.stringify(text)}))`, `${sel} saying ${text}`);
const row = (name) => `.br-row[data-name=${JSON.stringify(name)}]`;
const disabled = (yes) => eventually(`${q('#br-choose')}.disabled === ${yes}`, `the choice ${yes ? 'closed' : 'open'}`);
const noDialog = eventually(`!${q('dialog[open]')}`, 'the dialogs to close');
const goTo = (path) => ['--click', '#br-path', '--type', path, '--key', 'Enter', ...at(path)]; // focus selects what is there
const sidebar = ['--eval', mod('app/shell.js', `m.revealSidebar(); return 'sidebar';`), '--sleep', '400'];
// The buttons above the list; on a phone they are the second and the third action of the menu of "Workspaces".
const press = (width, id) => (Number(width) > 480 ? ['--click', '#' + id]
  : ['--click', '#more-workspaces', '--sleep', '200', '--eval', `[...document.querySelectorAll('.menu [role=menuitem]')][${id === 'side-open-folder' ? 1 : 2}].click()`]);
// Nothing sticks out, and with a finger nothing is too small for one.
const fits = eventually(`(() => { const d = ${q('#browse-folder')}; const box = d.getBoundingClientRect();
  const coarse = matchMedia('(pointer: coarse)').matches;
  const controls = [...d.querySelectorAll('button, input:not([type="checkbox"]), .br-switch, .br-row')].filter((el) => el.getClientRects().length);
  return d.scrollWidth <= d.clientWidth && box.right <= innerWidth && box.bottom <= innerHeight && ${q('#br-choose')}.getBoundingClientRect().bottom <= innerHeight
    && (!coarse || (box.height >= innerHeight - 1 && controls.every((el) => el.getBoundingClientRect().height >= 40))); })()`, 'the dialog fitting the screen');

const home = realpathSync(join(work, 'home'));
for (const name of ['Desktop', 'Documents', 'Downloads', 'code', 'Música']) mkdirSync(join(home, name), { recursive: true });
const git = (cwd, ...argv) => execFileSync('git', argv, { cwd, stdio: 'pipe' });

for (const width of widths) {
  const openFolder = [...sidebar, ...press(width, 'side-open-folder'), '--wait', '#browse-folder[open]'];
  const phone = Number(width) <= 480;
  const top = join(realpathSync(work), `opt-${width}`);
  const dir = (...parts) => { const path = join(top, ...parts); mkdirSync(path, { recursive: true }); return path; };
  const plain = dir('colibri'), shop = dir('shop'), shut = dir('private');
  dir('colibri', 'site'); dir('colibri', 'agent', 'tools'); dir('.cache'); dir('empty');
  for (let i = 1; i <= 620; i++) dir('many', `job-${String(i).padStart(3, '0')}`);
  writeFileSync(join(top, 'empty', 'notes.txt'), '');
  symlinkSync(plain, join(top, 'latest'));
  writeFileSync(join(shop, 'index.js'), 'console.log(1);\n');
  git(shop, 'init', '-q', '-b', 'main');
  git(shop, 'add', '-A');
  git(shop, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first');
  chmodSync(shut, 0);
  const listed = ['colibri', 'empty', 'latest', 'many', 'private', 'shop'];

  // ---- looking around ----
  shot(width, 'looks around: places, marks, no permission, nothing there, hidden ones', [...openFolder, ...at(home), '--wait', row('Música'), ...fits, '--sleep', '300', '--shot', `${out}-home`,
    '--click', '.br-place[data-kind="system"]', ...at('/'), ...disabled(true), '--sleep', '200', '--shot', `${out}-system`,
    ...goTo(top), ...rows(listed), ...disabled(false), ...says(row('shop'), 'repository'), ...says(row('latest'), 'link'), ...says(row('private'), 'no permission'), ...fits, '--sleep', '200', '--shot', `${out}-outside`,
    '--click', '.br-switch', ...rows(['.cache', ...listed]), '--sleep', '200', '--shot', `${out}-hidden`, '--click', '.br-switch', ...rows(listed),
    '--click', row('private'), ...says('.br-state', 'may not open'), ...disabled(true), '--sleep', '200', '--shot', `${out}-denied`,
    '--click', '#br-up', ...at(top), ...active('private'),
    '--click', row('empty'), ...says('.br-state', 'It holds 1 file'), ...disabled(false), '--sleep', '200', '--shot', `${out}-empty`,
    '--click', '#br-up', ...at(top), '--click', row('latest'), ...at(plain)]);

  // ---- a long listing ----
  shot(width, 'a cut listing says so, and is searched past the cut', [...openFolder, ...at(home), ...goTo(join(top, 'many')), ...says('.br-count', '500 of 620'), ...eventually(`document.querySelectorAll('.br-row').length === 500`, '500 rows'), '--sleep', '200', '--shot', `${out}-cut`,
    '--click', '#br-filter', '--type', '61', ...rows(['job-061', 'job-161', 'job-261', 'job-361', 'job-461', 'job-561', 'job-610', 'job-611', 'job-612', 'job-613', 'job-614', 'job-615', 'job-616', 'job-617', 'job-618', 'job-619']), '--sleep', '200', '--shot', `${out}-found`,
    '--key', 'Escape', ...says('.br-count', '500 of 620'),
    '--eval', `(() => { const real = window.fetch; window.fetch = async (url, o) => { if (String(url).includes('roots/browse')) await new Promise((r) => setTimeout(r, 1500)); return real(url, o); }; return 'slow'; })()`,
    '--click', '#br-up', ...says('.br-count', 'Reading'), '--sleep', '200', '--shot', `${out}-reading`, ...at(top), ...rows(listed)]);

  // ---- with the keyboard alone, from the home folder to a workspace ----
  const keys = (...names) => names.flatMap((name) => ['--key', name]);
  shot(width, 'keyboard: filter, arrows, Enter, Backspace, Ctrl+Enter; then allowed and opened', [...openFolder, ...at(home), ...(phone ? ['--click', '#br-filter'] : []),
    ...eventually(`document.activeElement.id === 'br-filter'`, 'the filter to have the keyboard'), ...goTo(top), '--click', '#br-filter',
    ...keys('ArrowDown', 'ArrowDown'), ...active('empty'), ...keys('ArrowUp'), ...active('colibri'), ...keys('Enter'), ...at(plain), ...rows(['agent', 'site']),
    ...keys('ArrowDown', 'ArrowRight'), ...at(join(plain, 'agent')), ...keys('Backspace'), ...at(plain), ...active('agent'), ...keys('Backspace'), ...at(top), ...active('colibri'),
    '--type', 'coli', ...rows(['colibri']), ...active('colibri'), ...keys('Enter'), ...at(plain), ...keys('Ctrl+Enter'),
    '--wait', '#root-allow', ...says('.root-facts', plain), '--sleep', '200', '--shot', `${out}-allow`, '--click', '#root-allow',
    '--wait', '#folder-open', '--sleep', '200', '--shot', `${out}-decide`, '--click', '#folder-open', ...noDialog, '--wait', 'iframe.content.terminal.on']);
  const ws = await until(async () => (await api('/workspaces')).find((w) => w.path === plain && w.status === 'ready'));
  expect(`${width}: ${plain} is a folder workspace`, ws?.kind === 'dir');
  shot(width, 'the same folder again: its workspace, no question', [...openFolder, ...goTo(plain), ...says('#br-meaning', 'may already use'), '--click', '#br-choose', ...noDialog,
    '--eval', mod('workbench/index.js', `if (m.currentWorkspace()?.path !== ${JSON.stringify(plain)}) throw new Error('not selected'); return true;`)]);

  // ---- "Browse…" beside a field ----
  shot(width, 'declining to allow leaves everything as it was', [...openFolder, ...goTo(shop), '--click', '#br-choose', '--wait', '#root-allow', '--key', 'Escape', ...noDialog]);
  expect(`${width}: nothing was allowed or added`, !(await api('/roots')).roots.some((r) => r.path === shop) && !(await api('/projects')).some((p) => p.path === shop));
  shot(width, 'Add project, Browse, allow, Add', [...sidebar, ...press(width, 'side-add-project'), '--wait', '#ap-repos .repo', '--click', '#ap-browse', ...at(home), ...goTo(top), '--click', row('shop'), ...at(shop),
    '--click', '#br-choose', '--click', '#root-allow', ...eventually(`!${q('#allow-folder')} && ${q('#ap-path')}.value === ${JSON.stringify(shop)}`, 'the field filled in'), '--sleep', '200', '--shot', `${out}-field`,
    '--click', '#ap-add', '--wait', '#new-workspace[open]']);
  expect(`${width}: ${shop} is a project`, (await api('/projects')).some((p) => p.path === shop));
  shot(width, 'a folder that is a project is marked, and opens a new workspace of it', [...openFolder, ...goTo(top), ...says(row('shop'), 'project'), '--click', row('shop'), ...at(shop), '--click', '#br-choose', '--wait', '#new-workspace[open]', '--sleep', '300',
    '--eval', `(() => { const s = document.getElementById('nw-project'); s.value = '~folder'; s.dispatchEvent(new Event('change')); return s.value; })()`, '--click', '#nw-browse', ...goTo(join(plain, 'site')), '--click', '#br-choose',
    ...eventually(`!${q('#browse-folder')} && ${q('#nw-path')}.value === ${JSON.stringify(join(plain, 'site'))}`, 'the field filled in'), '--sleep', '200', '--shot', `${out}-new`]);
  shot(width, 'Settings, Allowed folders, Browse', ['--click', '#settings-button || #more-button', '--click-if', '#more-settings', '--click', '#settings-tab-files', '--click', '#set-roots', '--wait', '#root-browse', '--sleep', '200', '--shot', `${out}-roots`,
    '--click', '#root-browse', ...goTo(join(top, 'empty')), '--click', '#br-choose', '--click', '#root-allow', ...says('#roots-dialog', join(top, 'empty'))]);

  // ---- the desktop application, and the languages ----
  const shell = (body) => ['--eval', `(() => { window.asked = []; window.ghostdevShell = { pickFolder: async (start) => { window.asked.push(start); ${body} } }; return 'shell'; })()`];
  shot(width, 'the dialog of the system where there is one', [...shell(`return ${JSON.stringify(join(plain, 'agent'))};`), ...sidebar, ...press(width, 'side-open-folder'), '--wait', '#folder-open',
    ...eventually(`window.asked.length === 1 && !${q('#browse-folder')}`, 'the dialog of the system'), ...eventually(`${q('#ap-folder')}.textContent === ${JSON.stringify(join(plain, 'agent'))}`, 'its folder')]);
  shot(width, 'it is cancelled, and then it fails: ours', [...shell('return null;'), ...sidebar, ...press(width, 'side-open-folder'), '--sleep', '500', ...noDialog, ...shell(`throw new Error('no dialog here');`), ...press(width, 'side-open-folder'), '--wait', '#browse-folder[open]', ...at(home)]);
  shot(width, 'over the relay: the allowed folders and nothing above them', ['--eval', `(() => { const real = window.fetch; window.fetch = (url, o = {}) => real(url, String(url).includes('roots/browse') ? { ...o, headers: { ...o.headers, 'X-Ghostdev-Relay': 'phone' } } : o); return 'phone'; })()`,
    ...openFolder, ...at(realpathSync(files)), ...says('.br-note', 'Only the allowed folders'), ...eventually(`${q('#br-up')}.disabled && !${q('.br-place[data-kind="system"]')} && document.querySelectorAll('.br-crumbs .crumb').length === 1`, 'no way up'),
    '--click', `.br-place[title=${JSON.stringify(plain)}]`, ...at(plain), '--sleep', '200', '--shot', `${out}-relay`]);
  shot(width, 'in Spanish, from the command palette', ['--eval', mod('i18n/index.js', `m.setLang('es'); return m.lang();`), '--eval', mod('app/commands.js', `m.COMMANDS.find((c) => c.id === 'folder.open').run(); return 'run';`), ...at(home), ...goTo(top), ...says('#br-choose', 'Elegir esta carpeta'), ...fits, '--sleep', '200', '--shot', `${out}-es`]);
  for (const lang of ['pt', 'fr']) shot(width, `fits in ${lang}`, ['--eval', mod('i18n/index.js', `m.setLang(${JSON.stringify(lang)}); return m.lang();`), ...openFolder, ...at(home), ...goTo(top), ...fits]);
  chmodSync(shut, 0o700);
  expect(`${width}: looking changed nothing in ${plain}`, !existsSync(join(plain, '.git')));
}
console.log(`${failures.length ? 'failed' : 'clean'}; screenshots ${out}-*-W.png`);
process.exit(failures.length || status ? 1 : 0);
