#!/usr/bin/env node
// The dialog that gives a mission to a crew, for crews that work on some projects only: opened
// from a crew it starts on a project of that crew and keeps the crew; a crew that does not work
// on the chosen project can still be chosen, and is given the project with one button. And a
// mission's office opens in the workspace of its lead, not among the tabs of another project. Run it
// inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --fake-clis -- node scripts/ui-crew-assign-check.mjs [--out PREFIX]
//
// Exit status: 0, or 1 when a check failed.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files } = process.env;
if (!origin || !files) { console.error('ui-crew-assign-check: run it through scripts/ui-stack.sh --open --demo --fake-clis -- ...'); process.exit(2); }
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/ghostdev-crew-assign';
const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got)}`); if (!ok) failures.push(what); };

// Two more repositories beside the demo one.
const repo = (name) => {
  const dir = join(files, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=ui', '-c', 'user.email=ui@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'first']);
  return api('POST', '/projects/add', { path: dir });
};
const listed = await api('GET', '/projects');
const demo = (listed.projects || listed)[0] || await api('POST', '/projects/add', { path: join(files, 'demo') });
const second = await repo('second'), third = await repo('third');
const member = { name: 'Lead', role: 'lead', agent: 'claude', lead: true };
const scoped = await api('POST', '/crews/create', { name: 'Scoped', projects: [second.id], members: [member] });
const orphan = await api('POST', '/crews/create', { name: 'Orphan', projects: [third.id], members: [member] });
await api('POST', '/crews/create', { name: 'Everywhere', projects: 'all', members: [member] });
// How a crew is left with no project at all: its only one is removed.
await api('POST', '/projects/remove', { id: third.id });
expect('a crew whose only project was removed has none', (await api('GET', `/crews/get?id=${orphan.id}`)).projects.length === 0);
const refused = await fetch(`${origin}/api/crews/update`, { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ id: scoped.id, projects: [] }) });
expect('a crew cannot be saved with an empty list of projects', refused.status === 400, refused.status);

// A mission of the second project, started while the user is somewhere else.
const mission = await api('POST', '/crews/assign', { crew: scoped.id, project: second.id, title: 'Elsewhere', body: 'x' });
const office = `Promise.all([import('/js/orch/crews/office.js'), import('/js/workbench/index.js'), import('/js/orch/crews/data.js')]).then(async ([o, wb, d]) => {
  await d.loadMissions();
  const before = wb.currentKey();
  await o.openOffice(${JSON.stringify(mission.id)});
  await new Promise((r) => setTimeout(r, 400));
  const shown = () => [...document.querySelectorAll('.cr-office')].filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden').length;
  const there = { office: true, before, at: wb.currentKey(), shown: shown() };
  wb.select(before);
  await new Promise((r) => setTimeout(r, 400));
  return { ...there, back: wb.currentKey(), shownBack: shown() };
})`;
const state = `(() => { const d = document.querySelector('dialog.cr-assign'); const q = (s) => d.querySelector(s);
  return { crew: q('#cr-as-crew').value, project: q('#cr-as-project').value, note: q('.cr-as-note').hidden ? '' : q('.cr-as-note span').textContent,
    add: !q('#cr-as-add').hidden && !q('.cr-as-note').hidden, submit: !q('button[type=submit]').disabled, disabled: [...q('#cr-as-crew').options].filter((o) => o.disabled).length }; })()`;
const open = (preset) => `import('/js/orch/crews/home.js').then((m) => m.assign(${JSON.stringify(preset)})).then(() => new Promise((r) => setTimeout(r, 300))).then(() => ${state})`;
const close = `document.querySelector('dialog.cr-assign')?.close()`;
const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', '390', '--timeout', '90000', '--allow', 'tty/ticket 501',
  '--eval', open({ crewId: scoped.id }), '--eval', close,
  '--eval', open({ crewId: orphan.id, projectId: demo.id }), '--shot', out + '-outside',
  '--click', '#cr-as-add', '--sleep', '600', '--eval', state, '--shot', out + '-added', '--eval', close,
  '--eval', open({ projectId: second.id }), '--eval', close, '--eval', office], { encoding: 'utf8' });
if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); failures.push('the browser pass'); }
// The report lists what each --eval gave: the dialog's states are the ones with a crew.
const values = [];
let went = null;
const walk = (node) => { if (node && typeof node === 'object') { if (node.value && 'crew' in node.value) values.push(node.value); else if (node.value && node.value.office) went = node.value; else Object.values(node).forEach(walk); } };
try { walk(JSON.parse(run.stdout)); } catch { failures.push('the browser report'); }
const [fromCrew, outside, added, fromProject] = values;
expect('opened from a crew: the dialog is on that crew and on its project', fromCrew?.crew === scoped.id && fromCrew.project === second.id && fromCrew.submit && !fromCrew.note, fromCrew);
expect('a crew that does not work on the project can be chosen, and says so', outside?.crew === orphan.id && outside.project === demo.id && !!outside.note && outside.add && !outside.submit && outside.disabled === 0, outside);
expect('one button gives it the project, and the mission can start', added?.crew === orphan.id && !added.add && added.submit, added);
expect('the crew was given the project', JSON.stringify((await api('GET', `/crews/get?id=${orphan.id}`)).projects) === JSON.stringify([demo.id]));
expect('opened from a project: a crew that works on it is chosen', fromProject?.project === second.id && fromProject.submit && !fromProject.note, fromProject);
expect("a mission's office opens in the workspace of its lead, not where the user was", went?.at === mission.lead && went.before !== mission.lead && went.shown === 1, went);
expect('back where the user was, that office is not among the tabs', went?.back === went?.before && went?.shownBack === 0, went);
console.log(failures.length ? `${failures.length} failed` : `clean; screenshots ${out}-NAME-390.png`);
process.exit(failures.length ? 1 : 0);
