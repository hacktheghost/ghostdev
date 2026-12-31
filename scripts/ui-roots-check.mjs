#!/usr/bin/env node
// Adds folders outside the files root as a person does it: Add project, the path typed, the help
// the dialog gives, "Allow this folder", and what comes after. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --fake-clis --ttyd -- node scripts/ui-roots-check.mjs [--out PREFIX] [--width 1440,390]
//
// Per width W, each with folders of its own beside the files root:
//   PREFIX-outside-W.png    a plain folder refused, with why and what is allowed
//   PREFIX-allow-W.png      the dialog that allows it: real path, owner, writable, what it grants
//   PREFIX-notrepo-W.png    allowed; it is no repository, and the two ways on
//   PREFIX-folder-W.png     opened as a folder, with its terminal
//   PREFIX-files-W.png      its files; PREFIX-allfiles-W.png: all files, with the choice of folder
//   PREFIX-repo-W.png       a repository outside, allowed and added in one go: the new workspace
//   PREFIX-init-W.png       the question before git init, with the command
//   PREFIX-suggest-W.png    folders suggested while a path is written
//   PREFIX-refused-W.png    a system folder, refused with the reason
//   PREFIX-settings-W.png   the list in Settings
// It checks through the API and on disk what each step left. Exit status: 0, or 1 when a step or
// a check failed.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work, UI_STACK_FILES: files } = process.env;
if (!origin || !work || !files) {
  console.error('ui-roots-check: run it through scripts/ui-stack.sh --open --demo --fake-clis --ttyd -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-roots');
const widths = option('--width', '1440,390').split(',');

const retry = (ask) => ask().catch(ask);
const api = async (method, path, body) => {
  // A connection kept from before a browser pass may have been closed meanwhile: ask again.
  const res = await retry(() => fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }));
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
const failures = [];
const expect = (what, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); };
let status = 0;
function shot(width, steps) {
  // The refusals are the point here: the browser reports each as a failed request.
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501',
    '--allow', '(projects/add|git/(status|forge)[^ ]*) 40[0349]', '--allow', 'status of 40[0349]', ...steps], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); }
  status = Math.max(status, run.status ?? 2);
}

const mod = (path, body) => `import('/js/${path}').then((m) => { ${body} })`;
const eventually = (test, what) => `new Promise((done, fail) => { const end = Date.now() + 15000; (function look() {
  let value; try { value = ${test}; } catch (e) { value = null; }
  if (value) done(value === true ? true : String(value)); else if (Date.now() > end) fail(new Error(${JSON.stringify('never: ' + what)})); else setTimeout(look, 100); })(); })`;
const says = (sel, text) => ['--eval', eventually(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((el) => el.textContent.includes(${JSON.stringify(text)}))`, `${sel} saying ${text}`)];
const noDialog = ['--eval', eventually(`!document.querySelector('dialog[open]')`, 'the dialogs to close')];
// With the button of the sidebar; on a phone, in the drawer, it is in the menu of "Workspaces".
const addProject = (width) => (Number(width) > 480 ? ['--click', '#side-add-project']
  : ['--click', '#more-workspaces', '--sleep', '200', '--eval', `[...document.querySelectorAll('.menu button')].find((b) => /Add project/.test(b.textContent)).click()`]);
const addByPath = (width, path, name) => ['--eval', mod('app/shell.js', `m.revealSidebar(); return 'sidebar';`), '--sleep', '400', ...addProject(width), '--wait', '#add-project[open]',
  '--wait', '#ap-repos .repo', // the list pushes the fields down when it arrives
  '--click', '#ap-path', '--type', path, ...(name ? ['--click', '#ap-name', '--type', name] : []), '--click', '#ap-add'];

const git = (cwd, ...argv) => execFileSync('git', argv, { cwd, stdio: 'pipe' });
for (const width of widths) {
  const folder = (name) => { const path = join(work, `${name}-${width}`); mkdirSync(path, { recursive: true }); return realpathSync(path); };
  const plain = folder('colibri'), repo = folder('shop'), notes = folder('notes');
  for (const d of ['site', 'agent']) mkdirSync(join(plain, d));
  writeFileSync(join(plain, 'CLAUDE.md'), '# Colibri\n');
  writeFileSync(join(notes, 'todo.md'), '- write\n');
  writeFileSync(join(repo, 'index.js'), 'console.log(1);\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first');
  const name = `Colibri ${width}`;

  // ---- the owner's case ----
  shot(width, [...addByPath(width, plain + '/', name), '--wait', '#folder-allow', ...says('#add-project .form-error', files), '--shot', `${out}-outside`,
    '--click', '#folder-allow', '--wait', '#root-allow', ...says('.root-facts', plain), '--shot', `${out}-allow`,
    '--click', '#root-allow', '--wait', '#folder-open', '--wait', '#folder-init', '--shot', `${out}-notrepo`,
    '--click', '#folder-open', ...noDialog, '--wait', 'iframe.content.terminal.on', '--sleep', '1500', '--shot', `${out}-folder`,
    '--eval', mod('panels/host.js', `m.open('files'); return m.activeId();`), ...says('.files-list', 'CLAUDE.md'), '--sleep', '400', '--shot', `${out}-files`,
    '--click', '.files-scope button[data-scope="all"]', '--wait', '#files-root', ...says('.files-list', 'demo'), '--eval', `(() => { const s = document.getElementById('files-root'); s.selectedIndex = [...s.options].findIndex((o) => o.text === ${JSON.stringify(plain)}); s.dispatchEvent(new Event('change')); return s.value; })()`,
    ...says('.files-list', 'CLAUDE.md'), '--sleep', '300', '--shot', `${out}-allfiles`,
    '--eval', mod('workbench/index.js', `return m.currentWorkspace()?.path;`)]);
  const ws = await until('the folder workspace', async () => (await api('GET', '/workspaces')).find((w) => w.path === plain && w.status === 'ready')).catch(() => null);
  expect(`${width}: ${plain} is a folder workspace named ${name}`, ws?.kind === 'dir' && ws.name === name);
  if (ws) {
    await api('POST', '/sessions/send', { s: ws.sessions[0], text: 'pwd > where.txt', enter: true });
    const where = await until('the terminal', () => existsSync(join(plain, 'where.txt')) && readFileSync(join(plain, 'where.txt'), 'utf8').trim(), 8000).catch((e) => e.message);
    expect(`${width}: its terminal works in ${plain} (${where})`, where === plain);
  }
  expect(`${width}: it was not made a repository`, !existsSync(join(plain, '.git')));

  // ---- a repository: allowed and added in one go, then a worktree ----
  shot(width, [...addByPath(width, repo), '--click', '#folder-allow', '--click', '#root-allow', '--wait', '#new-workspace[open]', '--sleep', '500', '--shot', `${out}-repo`,
    '--click', '#nw-name', '--type', 'Fix cart', '--eval', `(() => { const s = document.getElementById('nw-agent'); s.value = 'shell'; s.dispatchEvent(new Event('change')); return s.value; })()`,
    '--click', '#nw-create', ...noDialog, '--wait', 'iframe.content.terminal.on', '--sleep', '500']);
  const project = (await api('GET', '/projects')).find((p) => p.path === repo);
  expect(`${width}: ${repo} is a project`, !!project);
  const tree = await until('the worktree', async () => (await api('GET', '/workspaces')).find((w) => w.projectId === project?.id && w.status === 'ready')).catch(() => null);
  expect(`${width}: its worktree is with the others (${tree?.path})`, tree?.kind === 'worktree' && existsSync(join(tree.path, 'index.js')) && tree.path.startsWith(realpathSync(files)));

  // ---- a plain folder made a repository ----
  shot(width, [...addByPath(width, notes), '--click', '#folder-allow', '--click', '#root-allow', '--click', '#folder-init', ...says('.ask-command', `git -C ${notes} init`), '--shot', `${out}-init`,
    '--click', 'dialog[open] .ask .btn.primary', '--wait', '#new-workspace[open]',
    '--eval', eventually(`document.querySelector('#nw-kind input[value="main"]').checked`, 'the project folder to be chosen, for want of a commit'),
    '--click', '#nw-name', '--type', 'Notes', '--eval', `(() => { const s = document.getElementById('nw-agent'); s.value = 'shell'; s.dispatchEvent(new Event('change')); return s.value; })()`,
    '--click', '#nw-create', ...noDialog, '--wait', 'iframe.content.terminal.on']);
  expect(`${width}: ${notes} is a repository and a project`, existsSync(join(notes, '.git')) && (await api('GET', '/projects')).some((p) => p.path === notes));
  expect(`${width}: with a workspace in it`, (await api('GET', '/workspaces')).some((w) => w.path === notes));

  // ---- suggestions, refusals, Settings ----
  const link = join(files, `innocent-${width}`);
  symlinkSync('/etc', link);
  shot(width, ['--eval', mod('workspaces/projects.js', `m.openAddProject(); return 'opened';`), '--wait', '#ap-repos .repo', '--click', '#ap-path', '--type', files + '/', '--wait', '.combo-item', ...says('.combo-item', 'demo'), '--shot', `${out}-suggest`,
    '--type', 'nope', '--sleep', '400', '--key', 'Enter', ...says('#add-project .form-error', 'nope'),
    '--eval', `(() => { const i = document.getElementById('ap-path'); i.value = ${JSON.stringify(link)}; i.focus(); return i.value; })()`, '--key', 'Enter', '--click', '#folder-allow', ...says('#allow-folder .form-error', '/etc'),
    '--eval', eventually(`document.getElementById('root-allow').hidden`, 'no way to allow it'), '--shot', `${out}-refused`]);
  shot(width, ['--click', '#settings-button || #more-button', '--click-if', '#more-settings', '--click', '#settings-tab-files', '--click', '#set-roots', ...says('#roots-dialog', plain), '--sleep', '300', '--shot', `${out}-settings`]);
  const { roots } = await api('GET', '/roots');
  expect(`${width}: the list holds the three folders and nothing else of this pass`, roots.filter((r) => r.path.endsWith(`-${width}`)).length === 3 && !roots.some((r) => r.path.startsWith('/etc')));
}
console.log(`${failures.length ? 'failed' : 'clean'}; screenshots ${out}-*-W.png`);
process.exit(failures.length || status ? 1 : 0);
