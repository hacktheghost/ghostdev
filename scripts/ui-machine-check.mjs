#!/usr/bin/env node
// The resource guard as the user sees it, on a machine that is only said to be short of memory:
// normal, getting tight, under pressure (a delegation waits with the reason, an action is refused
// and started anyway), an emergency (stand-in agents are frozen, missions pause) and back. At 1440
// and 390 px, in English, and the panel once more in Spanish. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --fake-agent --fake-load -- node scripts/ui-machine-check.mjs [--out PREFIX]
//
// Exit status: 0, or 1 when a check failed.
import { spawnSync } from 'node:child_process';
import { renameSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_LOAD: load } = process.env;
if (!origin || !load) { console.error('ui-machine-check: run it through scripts/ui-stack.sh --open --demo --fake-agent --fake-load -- ...'); process.exit(2); }
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/ghostdev-machine';
const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got)}`); if (!ok) failures.push(what); };
const until = async (what, fn, ms = 60000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 300)); }
  throw new Error(`timed out: ${what}`);
};
const calm = JSON.parse(readFileSync(load, 'utf8'));
const read = async (level, fields = {}) => {
  writeFileSync(load + '.new', JSON.stringify({ ...calm, ...fields }));
  renameSync(load + '.new', load); // never half a file
  await until(`the level to be ${level}`, async () => (await api('GET', '/machine/summary')).level === level);
};
const TIGHT = { memAvailable: 2900, cpu: 61, load1: 14 };
const SHORT = { memAvailable: 1500, cpu: 88, load1: 27, swapUsed: 5200, psi: { cpu: { some: 30, full: 0 }, memory: { some: 22, full: 6 }, io: { some: 5, full: 1 } } };
const OUT = { memAvailable: 420, cpu: 97, load1: 49, swapUsed: 7900, psi: { cpu: { some: 70, full: 0 }, memory: { some: 71, full: 38 }, io: { some: 20, full: 9 } } };

const PANEL = "import('/js/machine/index.js').then((m) => m.openMachine())";
const SEEN = `(() => { const v = document.querySelector('.ma-view'), c = document.getElementById('machine-guard');
  const over = document.scrollingElement.scrollWidth > innerWidth, body = v?.querySelector('.in-body');
  return { seen: true, chip: c && !c.hidden && c.getClientRects().length ? c.textContent : '', pill: v?.querySelector('.ma-pill')?.textContent, say: v?.querySelector('.ma-say')?.textContent,
    rows: v?.querySelectorAll('.ma-section .ma-list .ma-row').length, frozen: v?.querySelectorAll('.ma-row.is-frozen').length, queue: v?.querySelectorAll('.ma-section')[1]?.textContent, incidents: v?.querySelectorAll('.ma-inc').length,
    text: v?.textContent.includes('ma_') ? 'a missing string' : '', wide: over || (body && body.scrollWidth > body.clientWidth + 1) }; })()`;
const shot = (...args) => {
  const allow = ['tty/ticket 501', '409'].flatMap((x) => ['--allow', x]);
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', '1440,390', '--timeout', '90000', ...allow, ...args], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); failures.push('a browser pass'); }
  const values = [];
  const walk = (node) => { if (node && typeof node === 'object') { if (node.value && node.value.seen) values.push(node.value); else Object.values(node).forEach(walk); } };
  try { walk(JSON.parse(run.stdout)); } catch { failures.push('the browser report'); }
  return values;
};
const panel = (name, ...more) => shot('--eval', PANEL, '--wait', '.ma-view .in-stats', '--sleep', '700', '--eval', SEEN, '--shot', `${out}-${name}`, ...more);
const sane = (name, seen) => { expect(`${name}: both widths, no missing string, nothing wider than the window`, seen.length >= 2 && seen.every((s) => !s.text && !s.wide), seen); };

const demo = (await api('GET', '/projects').then((p) => (p.projects || p)[0])) || await api('POST', '/projects/add', { path: join(files, 'demo') });
const crew = await api('POST', '/crews/create', { name: 'Builders', projects: 'all', limits: { maxActive: 6, maxDepth: 2 }, members: [
  { name: 'Lead', role: 'lead', agent: 'fake', lead: true, canSpawn: true }, { name: 'Ada', role: 'builder', agent: 'fake' }, { name: 'Grace', role: 'tester', agent: 'fake' }] });
const mission = await api('POST', '/crews/assign', { crew: crew.id, project: demo.id, title: 'Speed up the parser', body: 'busy:900' });
await until('the lead', async () => (await api('GET', '/sessions')).find((s) => s.workspaceId === mission.lead));
// The lead delegates as its CLI does, with its own token.
const token = readFileSync(join(process.env.UI_STACK_WORK, 'state', 'run', (await api('GET', '/sessions')).find((s) => s.workspaceId === mission.lead).name, 'env', 'GHOSTDEV_TOKEN'), 'utf8');
const delegate = async (to, brief) => {
  const res = await fetch(`${process.env.UI_STACK_SERVER}/agent/crew/delegate`, { method: 'POST', headers: { 'X-Ghostdev-Agent': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ to, brief }) });
  return res.json();
};
expect('normal: a delegation starts at once', (await delegate('Ada', 'busy:900 Write the new tokenizer')).state === 'open');

await until('both agents in the readings', async () => (await api('GET', '/machine')).sessions.filter((s) => s.agent).length >= 2);
let seen = panel('normal');
sane('normal', seen);
expect('normal: no chip, the sessions with what they use', seen.every((s) => s.chip === '' && s.rows >= 2 && /enough of everything/.test(s.say)), seen);

await read('warning', TIGHT);
seen = panel('warning');
expect('warning: the bar says so, and the panel why', seen.every((s) => /Getting tight/.test(s.chip) && /2\.8 GB of memory available of 16/.test(s.say)), seen);

await read('contain', SHORT);
const waits = await delegate('Grace', 'busy:900 Test the tokenizer');
expect('contain: a delegation is queued, with the reason', waits.state === 'queued' && waits.machine?.code === 'machine.contain', waits);
seen = panel('contain');
sane('contain', seen);
expect('contain: the panel shows what waits and why', seen.every((s) => /Under pressure/.test(s.chip) && /Grace/.test(s.queue) && /1\.5 GB of memory available/.test(s.queue) && /Start anyway/.test(s.queue)), seen);
// Any action the server refuses for lack of room asks; one press starts it anyway.
const create = (name) => `import('/js/core/api.js').then((a) => { window.made = a.post('workspaces/create', { projectId: ${JSON.stringify(demo.id)}, name: '${name}' + innerWidth, agent: 'fake' }).then((w) => ({ seen: true, made: w.id }), (e) => ({ seen: true, refused: e.data?.code })); })`;
seen = shot('--eval', create('no-'), '--wait', 'dialog[open] form.ask', '--shot', `${out}-anyway`, '--click', 'dialog[open] .ask-actions .btn:not(.primary)', '--eval', 'window.made',
  '--eval', create('yes-'), '--wait', 'dialog[open] form.ask', '--click', 'dialog[open] .ask-actions .btn.primary', '--eval', 'window.made');
expect('contain: refused when the user says no, started when they say anyway', seen.length === 4 && [0, 2].every((i) => seen[i].refused === 'machine.contain') && [1, 3].every((i) => seen[i].made), seen);
const queued = (await api('GET', `/crews/missions/get?id=${mission.id}`)).delegations.find((d) => d.state === 'queued');
await api('POST', '/crews/delegations/start', { mission: mission.id, id: queued.id });
await until('the forced delegation', async () => (await api('GET', `/crews/missions/get?id=${mission.id}`)).delegations.every((d) => d.state === 'open'));
expect('contain: the queued one starts anyway', true);

await read('emergency', OUT);
const frozen = await until('an agent to be frozen', async () => { const v = await api('GET', '/machine'); return v.sessions.filter((s) => s.frozen).length >= 2 && v; });
expect('emergency: members are frozen before their lead', frozen.sessions.filter((s) => s.frozen).every((s) => !s.lead), frozen.sessions.map((s) => [s.name, s.lead, !!s.frozen]));
expect('emergency: the mission is paused by the machine', (await api('GET', `/crews/missions/get?id=${mission.id}`)).pausedBy === 'machine');
seen = panel('emergency');
sane('emergency', seen);
expect('emergency: the bar and the panel say what is frozen', seen.every((s) => /Emergency/.test(s.chip) && s.frozen >= 2), seen);

await read('normal');
seen = panel('recovering');
await until('everything to go on', async () => !(await api('GET', '/machine')).sessions.some((s) => s.frozen), 120000);
expect('recovery: everything goes on', (await api('GET', `/crews/missions/get?id=${mission.id}`)).paused === false);
const codes = (await api('GET', '/notices')).map((n) => n.code);
expect('recovery: one notice for each of the three', ['machine.contain', 'machine.emergency', 'machine.recovered'].every((c) => codes.filter((x) => x === c).length === 1), codes);
expect('one incident, with what was done', (await api('GET', '/machine/incidents')).incidents[0].actions.some((a) => a.type === 'freeze'));

seen = shot('--eval', "import('/js/i18n/index.js').then((i) => i.setLang('en'))", '--eval', PANEL, '--wait', '.ma-inc summary', '--click', '.ma-inc summary', '--wait', '.ma-inc-detail', '--sleep', '400', '--eval', `document.querySelector('.ma-inc').scrollIntoView()`, '--shot', `${out}-incident`, '--eval', SEEN,
  '--eval', "import('/js/i18n/index.js').then((i) => i.setLang('es'))", '--sleep', '900', '--shot', `${out}-es`, '--eval', SEEN,
  '--eval', "import('/js/settings/surface.js').then((s) => s.openSettings('machine'))", '--wait', '#set-guard', '--sleep', '300', '--shot', `${out}-settings`,
  '--eval', `document.querySelector('.ma-prot').scrollIntoView()`, '--shot', `${out}-settings-end`,
  '--eval', "import('/js/settings/surface.js').then((s) => s.closeSettings())", '--click', '#inbox-button', '--sleep', '400', '--shot', `${out}-inbox`);
sane('the incident, and the panel in Spanish', seen);
expect('the panel in Spanish', seen.filter((s) => /Hay de todo/.test(s.say)).length === 2, seen);
console.log(failures.length ? `${failures.length} failed` : `clean; screenshots ${out}-NAME-1440.png and -390.png`);
process.exit(failures.length ? 1 : 0);
