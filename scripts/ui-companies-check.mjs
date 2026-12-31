#!/usr/bin/env node
// Companies of agents from the interface, on a desktop and on a phone: set one up from a template,
// add an objective, start it, run a cycle in "proposes" mode, reorder and approve the plan, see
// the missions start, read the report, see a brake hold a second company, pause, stop everything.
// The agents are the stand-in; this script speaks for the chief and the leads with the tokens
// of their sessions. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --fake-clis --fake-agent --fake-usage -- node scripts/ui-companies-check.mjs [--out PREFIX] [--width 1440,390]
//
// Exit status: 0, or 1 when a check failed.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_WORK: work } = process.env;
if (!origin || !work) { console.error('ui-companies-check: run it through scripts/ui-stack.sh --open --demo --fake-clis --fake-agent --fake-usage -- ...'); process.exit(2); }
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const out = arg('--out', '/tmp/ghostdev-companies');
const widths = arg('--width', '1440,390').split(',');

const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got)}`); if (!ok) failures.push(what); return ok; };
const api = async (method, path, body, headers = { 'X-Ghostdev': '1' }) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { ...headers, 'Content-Type': 'application/json', Connection: 'close' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(what, get, match) {
  let last;
  for (let i = 0; i < 160; i++) {
    last = await get();
    if (match(last)) return last;
    await sleep(250);
  }
  throw new Error(`${what} did not happen; last: ${JSON.stringify(last).slice(0, 800)}`);
}

// The token of a session of this stack, wherever its state folder keeps it.
function token(session) {
  for (const entryName of readdirSync(work, { recursive: true })) {
    if (String(entryName).endsWith(join('run', session, 'env', 'GHOSTDEV_TOKEN'))) return readFileSync(join(work, String(entryName)), 'utf8').trim();
  }
  throw new Error(`no token of ${session} in ${work}`);
}
async function speak(ws) {
  const all = await api('GET', '/workspaces');
  const w = (all.workspaces || all).find((x) => x.id === ws);
  const headers = { 'X-Ghostdev-Agent': token(w.sessions[0].name || w.sessions[0]) };
  return (path, body) => api(body ? 'POST' : 'GET', path, body, headers);
}

const show = (width, name) => ['--shot', `${out}-${name}`];
function browser(width, ...steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501', ...steps], { encoding: 'utf8' });
  let report = null;
  try { report = JSON.parse(run.stdout); } catch { /* said below */ }
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); }
  expect(`${width}: the browser has nothing to complain about`, run.status === 0);
  const values = [];
  const walk = (n) => { if (n && typeof n === 'object') { if ('value' in n && n.value !== undefined && n.value !== null) values.push(n.value); else Object.values(n).forEach(walk); } };
  walk(report);
  return values;
}
const evaluate = (js) => ['--eval', `(async () => { ${js} })()`];
const open = (id = '') => evaluate(`(await import('/js/orch/company/home.js')).openCompanies(${JSON.stringify(id)}); await new Promise((r) => setTimeout(r, 700));`);
// Writes in a field as a person does: the value, then the events the page listens to.
const fill = (selector, value) => evaluate(`const el = document.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));`);
const read = (js) => evaluate(`return { at: ${js} };`);
const text = (selector) => read(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => e.getClientRects().length).map((e) => e.innerText).join(' | ')`);
const fits = read(`[...document.querySelectorAll('.co-home, .co-form-view')].filter((e) => e.getClientRects().length).every((e) => e.scrollWidth <= e.clientWidth + 1)`);
const scroll = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'start' }); await new Promise((r) => setTimeout(r, 200));`);

const listed = await api('GET', '/projects');
if (!(listed.projects || listed).length) await api('POST', '/projects/add', { path: join(files, 'demo') });
const projects = await api('GET', '/projects');
const demo = (projects.projects || projects)[0];
const companies = () => api('GET', '/companies');
const known = new Set();

for (const width of widths) {
  const first = !known.size;
  console.log(`\n${width} px`);
  // ---- set up from a template ----
  // The entry in the sidebar on a desktop, the command on a phone.
  const way = Number(width) > 480 ? ['--click', '#side-tools .side-tool[title="Companies of agents"]', '--sleep', '900'] : open();
  const name = `Taller ${width}`;
  const setup = browser(width, ...way, ...(first ? show(width, '1-empty') : []),
    ...evaluate(`(await import('/js/orch/company/home.js')).newCompany(); await new Promise((r) => setTimeout(r, 900));`), ...show(width, '2-templates'), ...fits,
    '--click', '.co-template[data-id="software-product"]', '--wait', '#co-name', '--sleep', '900', ...show(width, '3-form'),
    ...fill('#co-name', name), ...fill('#co-agent', 'fake'), '--sleep', '900', ...text('.co-service-now'), ...scroll('.co-services'), ...show(width, '4-brakes'),
    '--click', '.co-waive', '--sleep', '600',
    ...evaluate(`const row = [...document.querySelectorAll('.co-form .cr-toggle')].find((e) => /Quiet hours/.test(e.textContent)).querySelector('input'); if (row.checked) row.click();`),
    ...fits, '--click', '.co-form button[type=submit]', '--wait', '.co-banner.is-paused', '--sleep', '900', ...text('.co-banner'), ...show(width, '5-created'), ...fits);
  const texts = setup.map((v) => v.at).filter((v) => typeof v === 'string');
  expect('nothing is wider than the screen', setup.filter((v) => typeof v.at === 'boolean').every((v) => v.at), setup);
  expect('the form says that the agent has no meter', /not known/.test(texts[0] || ''), texts);
  let c = (await companies()).find((x) => x.name === name);
  if (!expect('the company exists, paused', c?.state === 'paused', c)) break;
  known.add(c.id);
  const get = () => api('GET', `/companies/get?id=${c.id}`);
  expect('with its four departments, a chief and four objectives', c.departments.length === 4 && c.objectives.length === 4 && !!c.chief.name, c);
  expect('and conservative: it proposes, 2 missions a cycle, 4 a day, 3 agents', c.autonomy === 'proposes' && c.limits.missionsPerCycle === 2 && c.limits.missionsPerDay === 4 && c.limits.maxAgents === 3, c.limits);

  // ---- an objective, then start it and ask for a cycle ----
  browser(width, ...open(c.id), '--click', '[data-id="add-objective"]', '--wait', '#co-o-title', ...fill('#co-o-title', 'New users finish the setup'), ...fill('#co-o-result', 'The setup guide was followed from a clean machine'), ...show(width, '6-objective'),
    '--click', '.co-dialog button[type=submit]', '--sleep', '600',
    // On a phone the notice covers the head: it is dismissed first.
    '--click', '.co-tools .btn.primary', '--wait', '.co-state [class*="is-idle"]', '--click-if', '#toasts .toast > button:last-child', '--sleep', '300', '--click', '.co-tools .btn:first-child', '--sleep', '1200', ...show(width, '7-thinking'));
  c = await get();
  expect('the objective was added', c.objectives.some((o) => o.title === 'New users finish the setup'));
  c = await until('the chief at work', get, (v) => v.cycle?.status === 'thinking');

  // ---- the chief plans ----
  const chief = await speak(c.cycle.ws);
  const dept = (n) => c.departments[n].name;
  await chief('/agent/company/assign', { department: dept(1), objective: c.objectives[1].id, title: 'Reproduce and fix the greeting of an empty name', brief: 'greet("") prints a comma with nothing after it.\n\nWrite the failing test first, then the smallest fix. Done when the whole suite passes.' });
  await chief('/agent/company/assign', { department: dept(2), objective: c.objectives[0].id, title: 'Measure the test suite', brief: 'Run it from a clean checkout three times and write the times in docs/tests.md.' });
  await chief('/agent/company/skip', { department: dept(0), why: 'The candidates of the last cycle are still waiting for your choice.' });
  await chief('/agent/company/progress', { objective: c.objectives[1].id, text: 'One of three known defects has a failing test', percent: 30 });
  await chief('/agent/company/submit', { text: 'Defects first: they are what users notice. The suite is measured so that the next cycle knows where to cut.' });
  c = await until('the plan', get, (v) => v.cycle?.status === 'proposed');

  // ---- the user puts the second first, reads a brief, drops nothing, approves ----
  const second = c.cycle.items[1].id;
  const planned = browser(width, ...open(c.id), '--wait', '.co-plan', ...show(width, '8-plan'), '--click', `[data-id="up${second}"]`, '--sleep', '300', ...text('.co-item strong'),
    '--click', `[data-id="c${second}"]`, '--sleep', '200', ...text('.co-plan-foot'), ...show(width, '9-dropped'), '--click', `[data-id="c${second}"]`, '--sleep', '200',
    ...fits, '--click', '[data-id="go"]', '--sleep', '1500');
  expect('the user can put a mission before another', /^Measure/.test(planned[0]?.at || planned.find((v) => /Measure/.test(v.at))?.at || ''), planned);
  c = await until('both missions started', get, (v) => v.cycle?.items.every((i) => i.state === 'started'));
  expect('the first of the user started first', c.cycle.items.findIndex((i) => i.id === second) === 0, c.cycle.items.map((i) => i.title));

  // ---- one mission ends, the report comes ----
  const missions = await api('GET', '/crews/missions');
  const lead = (missions.missions || missions).find((m) => m.id === c.cycle.items[0].mission);
  await until('the lead of the mission', () => api('GET', '/workspaces'), (all) => (all.workspaces || all).some((w) => w.id === lead.lead && w.sessions?.length && w.status === 'ready'));
  await sleep(800);
  await (await speak(lead.lead))('/agent/crew/report', { text: 'The suite takes 41 s on average; the times are in docs/tests.md.' });
  c = await until('the report', get, (v) => (v.reports.last ? true : false));
  const after = browser(width, ...open(c.id), '--sleep', '500', ...show(width, '10-working'), ...scroll('[data-part="objectives"]'), ...show(width, '11-objectives'), ...scroll('[data-part="cycles"]'), ...text('.co-cycles'), ...show(width, '12-cycle'),
    ...(Number(width) <= 480 ? [...scroll('[data-part="budget"]'), ...show(width, '13-budget')] : []), ...fits);
  const told = after.map((v) => v.at).find((v) => typeof v === 'string') || '';
  expect('the cycle says what the chief said, assigned and left, and why', /Defects first/.test(told) && /Measure the test suite/.test(told) && /still waiting for your choice/.test(told), told);
  const inbox = await api('GET', '/notices').catch(() => api('GET', '/inbox'));
  const notices = JSON.stringify(inbox);
  expect('the inbox has the plan and the report', /company\.plan/.test(notices) && /company\.report/.test(notices));

  // ---- its settings, in Spanish ----
  const settings = browser(width, ...evaluate(`(await import('/js/i18n/index.js')).setLang('es');`), ...open(c.id), ...show(width, '18-es'), ...text('.co-section h3'), ...evaluate(`(await import('/js/orch/company/form.js')).openCompanyForm(${JSON.stringify(c.id)}); await new Promise((r) => setTimeout(r, 1200));`),
    ...show(width, '19-settings-es'), ...text('.co-form legend'), ...fill('.co-form [data-field="limits.missionsPerDay"]', '6'), ...fits, '--click', '.co-form button[type=submit]', '--sleep', '900', ...evaluate(`(await import('/js/i18n/index.js')).setLang('en');`));
  expect('both pages are in Spanish', /Departamentos/.test(JSON.stringify(settings)) && /Frenos/.test(JSON.stringify(settings)), settings);
  c = await get();
  expect('a setting is saved, and the rest stays', c.limits.missionsPerDay === 6 && c.departments.length === 4 && c.objectives.length === 5 && c.state === 'running' && c.ceilings.services.fake === null && c.digest?.trigger.cron === '0 9 * * 1', c);

  // ---- a brake: Claude is at 88 % of its window, the ceiling is 70 % ----
  const member = (n) => ({ name: n, role: 'lead', agent: 'claude', lead: true });
  const crewA = await api('POST', '/crews/create', { name: `Mando ${width}`, projects: 'all', members: [member('jefa')] });
  const crewB = await api('POST', '/crews/create', { name: `Obra ${width}`, projects: 'all', members: [member('obrera')] });
  const held = await api('POST', '/companies/create', { name: `Freno ${width}`, projects: [demo.id], chief: { crew: crewA.id }, departments: [{ crew: crewB.id, name: 'Obra', remit: 'Builds.' }], objectives: [{ title: 'Something', result: 'Anything', department: 0 }], quiet: null });
  known.add(held.id);
  await api('POST', '/companies/resume', { id: held.id });
  await api('POST', '/companies/cycle', { id: held.id });
  const stopped = await until('the brake', () => api('GET', `/companies/get?id=${held.id}`), (v) => v.cycle?.status === 'held' && v.cycle.brakes.length);
  expect('no agent was started', !stopped.cycle.ws && !stopped.budget.active, stopped.cycle);
  const said = browser(width, ...open(held.id), '--wait', '.co-banner.is-held', ...text('.co-banner'), ...show(width, '14-held'), ...fits,
    '--click', '.co-tools .btn:nth-child(2)', '--wait', '.co-banner.is-paused', '--sleep', '400', ...show(width, '15-paused'));
  expect('the page says which meter holds it, and at how much', /Claude/.test(said[0]?.at || '') && /%|limit/.test(said[0]?.at || ''), said);
  expect('pause', (await api('GET', `/companies/get?id=${held.id}`)).state === 'paused');

  // ---- opened before the list has come: the one that was asked for, not the first ----
  const early = browser(width, ...evaluate(`const home = await import('/js/orch/company/home.js'); const d = await import('/js/orch/company/data.js');
    d.companies.clear(); d.status.state = 'loading'; home.openCompanies(${JSON.stringify(held.id)}); await new Promise((r) => setTimeout(r, 200)); await d.load(); await new Promise((r) => setTimeout(r, 400));`), ...read(`document.querySelector('.co-pick').value`));
  expect('a company opened before the list has come is the one that shows', early.some((v) => v.at === held.id), early);

  // ---- two companies that look alike: a button acts on the one that is shown ----
  await api('POST', '/companies/resume', { id: held.id });
  await until('both run', async () => [await get(), await api('GET', `/companies/get?id=${held.id}`)], (v) => v.every((x) => x.state === 'running'));
  browser(width, ...open(c.id), '--wait', '.co-tools .btn', ...evaluate(`const pick = document.querySelector('.co-pick'); pick.value = ${JSON.stringify(held.id)}; pick.dispatchEvent(new Event('change', { bubbles: true })); await new Promise((r) => setTimeout(r, 500));`),
    '--click', '.co-tools .btn:nth-child(2)', '--sleep', '900');
  expect('Pause pauses the company chosen in the list', (await api('GET', `/companies/get?id=${held.id}`)).state === 'paused');
  expect('and leaves the one shown before alone', (await get()).state === 'running');

  // ---- stop everything ----
  browser(width, ...open(c.id), '--click', '.co-tools .btn.danger', '--sleep', '500', ...show(width, '16-kill'), '--click', 'dialog[open] .btn.danger', '--wait', '.co-banner.is-killed', '--sleep', '600', ...show(width, '17-killed'));
  c = await until('everything stopped', get, (v) => v.state === 'paused' && v.killedAt && !v.budget.active);
  const left = await api('GET', '/crews/missions');
  expect('its missions were stopped', (left.missions || left).filter((m) => m.company === c.id && ['running', 'planning'].includes(m.status)).length === 0);
}
console.log(failures.length ? `\n${failures.length} failed` : `\nclean; screenshots ${out}-N-NAME-WIDTH.png`);
process.exit(failures.length ? 1 : 0);
