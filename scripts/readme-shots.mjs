#!/usr/bin/env node
// Takes the pictures of README.md again, from the real interface on a throwaway stack with
// made-up data. Two runs, because the stand-in provider replaces the other stand-in CLIs:
//
//   scripts/ui-stack.sh --open --ttyd --fake-agent --fake-clis --calm-usage --fake-load --label devbox -- node scripts/readme-shots.mjs --out DIR
//   scripts/ui-stack.sh --open --ttyd --fake-provider --label devbox -- node scripts/readme-shots.mjs --providers --out DIR
//
// Then look at every picture, and make the files of docs/images/ (docs/images/README.md says how).
// The agents in them are the test suite's stand-in; the shells, git and the tests are real.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_WORK: work } = process.env;
if (!origin || !work) { console.error('readme-shots: run it through scripts/ui-stack.sh; the header says with which options'); process.exit(2); }
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/ghostdev-readme';
mkdirSync(out, { recursive: true });

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const call = async (method, path, body, headers = { 'X-Ghostdev': '1' }) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { ...headers, 'Content-Type': 'application/json', Connection: 'close' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const get = (path) => call('GET', path);
const post = (path, body) => call('POST', path, body);
async function until(what, check) {
  for (let i = 0; i < 200; i++) { const value = await check(); if (value) return value; await sleep(200); }
  throw new Error(`timed out: ${what}`);
}
let failed = false;
function shoot(name, size, steps, scale = 1) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', size, '--scale', String(scale), '--timeout', '90000', '--allow', 'tty', '--out', join(out, name), ...steps], { encoding: 'utf8' });
  if (run.status) { failed = true; process.stdout.write(run.stdout); process.stderr.write(run.stderr); }
  console.log(`${run.status ? 'FAIL' : 'ok  '} ${name}`);
}
const page = (js) => ['--eval', `(async () => { const wait = (ms) => new Promise((r) => setTimeout(r, ms)); ${js} })()`];
const goTo = (key) => page(`const wb = await import('/js/workbench/index.js'); wb.select(${JSON.stringify(key)}); await wait(900);`);
const DESKTOP = '1440x900', PHONE = '390x844';

// ---- a small shop, with something wrong in it ----
const dir = join(files, 'storefront');
const write = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
const git = (at, ...args) => execFileSync('git', ['-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { stdio: 'pipe' });
mkdirSync(dir, { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main', dir]);
write('README.md', '# Storefront\n\nA small shop.\n');
write('package.json', '{\n  "name": "storefront",\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n');
write('src/session.js', `// Where to send a visitor after signing in.
const SAFE = /^\\/[A-Za-z0-9/_-]*$/;

export function redirectTarget(query, fallback = '/') {
  const next = query.get('next');
  return next && SAFE.test(next) ? next : fallback;
}

export function signIn(user, query) {
  return { user: user.id, location: redirectTarget(query, '/home') };
}
`);
write('test/session.test.js', `import test from 'node:test';
import assert from 'node:assert';
import { redirectTarget, signIn } from '../src/session.js';

const query = (next) => new URLSearchParams({ next });

test('goes back to the page the visitor came from', () => {
  assert.strictEqual(redirectTarget(query('/orders')), '/orders');
});

test('signs in to the home page without one', () => {
  assert.strictEqual(signIn({ id: 7 }, new URLSearchParams()).location, '/home');
});
`);
git(dir, 'add', '-A');
git(dir, 'commit', '-q', '-m', 'A small shop');
const project = await post('/projects/add', { path: dir });

const workspace = async (name, agent, prompt) => {
  const made = await post('/workspaces/create', { projectId: project.id, kind: 'worktree', name, agent, ...(prompt ? { prompt } : {}) });
  const id = (made.workspace || made).id;
  return until(`${name} is ready`, async () => { const all = await get('/workspaces'); const w = (all.workspaces || all).find((x) => x.id === id); return w?.status === 'ready' && w; });
};

const type = (s, text) => post('/sessions/send', { s, text, enter: true });
// Instead of the prompt with the name of the machine this runs on.
const PROMPT = (name) => `PS1='\\[\\e[38;5;79m\\]${name}\\[\\e[0m\\] $ '; clear`;

if (process.argv.includes('--providers')) {
  const { UI_STACK_PROVIDER_KEY: key } = process.env;
  await post('/providers/save', { preset: 'deepseek', key, caps: { day: 2, month: 30 } });
  await post('/providers/test', { id: 'deepseek' });
  const shown = await workspace('Rename the settings', 'deepseek', 'hello');
  await workspace('Translate the emails', 'deepseek', 'hello');
  await sleep(3000);
  // Not on the first shell: its prompt has the name of the machine this runs on.
  shoot('providers', DESKTOP, ['--wait', '#usage-provider', '--sleep', '1500', ...goTo(shown.id), '--click', '#usage-provider', '--wait', '#usage-provider-body .pv-open', '--click', '#usage-provider-body .pv-open', '--wait', '#pv-billing .pv-hero', '--sleep', '800']);
  process.exit(failed ? 1 : 0);
}

// The stand-in agent, with the hooks of Claude Code: its states are the ones they report.
await post('/agents/save', { id: 'demo', name: 'Demo agent', command: process.execPath, args: [join(here, '../server/test/fake-agent.js'), '--agent'], detect: 'claude-hooks' });

// ---- workspaces in different states ----
const login = await workspace('Fix login redirect', 'shell');
const at = login.path;
writeFileSync(join(at, 'src/session.js'), readFileSync(join(at, 'src/session.js'), 'utf8')
  .replace("const SAFE = /^\\/[A-Za-z0-9/_-]*$/;", "const SAFE = /^\\/(?!\\/)[A-Za-z0-9/_-]*$/;")
  .replace("  return next && SAFE", "  // \"//evil.example\" is another site: only paths of this one are followed.\n  return next && SAFE")
  .replace("  return { user: user.id, location: redirectTarget(query, '/home') };", "  const location = redirectTarget(query, '/home');\n  return { user: user.id, location, remembered: location !== '/home' };"));
writeFileSync(join(at, 'test/session.test.js'), readFileSync(join(at, 'test/session.test.js'), 'utf8')
  + `\ntest('never leaves the site', () => {\n  assert.strictEqual(redirectTarget(query('//evil.example')), '/');\n});\n`);
git(at, 'add', 'test/session.test.js');
const session = login.sessions[0].name || login.sessions[0];
await sleep(1500);
await type(session, PROMPT('fix-login-redirect'));
await sleep(600);
await type(session, 'git status --short');
await sleep(600);
await type(session, 'npm test');
await sleep(4000);
const asking = await workspace('Update dependencies', 'demo', 'permission');
await workspace('Search by category', 'demo', 'busy:900');
await workspace('Write the API guide', 'demo', 'Write the API guide');
await sleep(2500);

const openDiff = `const changes = await import('/js/panels/host.js'); if (!changes.isOpen() || changes.activeId() !== 'changes') changes.open('changes'); await wait(1200);`;
shoot('workspace', DESKTOP, ['--wait', '#topbar', '--sleep', '1500', ...goTo(login.id), ...page(openDiff), '--sleep', '1500']);
shoot('review', DESKTOP, ['--wait', '#topbar', '--sleep', '1500', ...goTo(login.id), ...page(openDiff),
  ...page(`[...document.querySelectorAll('[title*="session.js"], .gf-row, [role=treeitem]')].find((e) => /session\\.js/.test(e.textContent) && !/test/.test(e.textContent) && e.getClientRects().length)?.click(); await wait(1500);`), '--sleep', '800']);
// The narrow terminal draws the lines again from a clean screen. At one pixel per pixel: with an
// emulated scale of 2, headless Chromium draws ttyd's canvas at twice its size.
const again = page(`const send = (text) => fetch('/api/sessions/send', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ghostdev': '1' }, body: JSON.stringify({ s: ${JSON.stringify(session)}, text, enter: true }) }); await send('clear; git status --short; npm test'); await wait(4500);`);
shoot('phone-terminal', PHONE, ['--wait', '#topbar', '--sleep', '1500', ...goTo(login.id), '--sleep', '1500', ...again]);
shoot('phone-list', PHONE, ['--wait', '#topbar', '--sleep', '1500', ...goTo(asking.id), '--sleep', '800', '--click', '#topbar button', '--sleep', '800'], 2);

// ---- a crew on a mission ----
const token = (name) => {
  for (const file of readdirSync(work, { recursive: true })) if (String(file).endsWith(join('run', name, 'env', 'GHOSTDEV_TOKEN'))) return readFileSync(join(work, String(file)), 'utf8').trim();
  throw new Error(`no token of ${name}`);
};
const speak = async (ws) => {
  const w = await until(`the session of ${ws}`, async () => { const all = await get('/workspaces'); const one = (all.workspaces || all).find((x) => x.id === ws); return one?.status === 'ready' && one.sessions.length && one; });
  const name = w.sessions[0].name || w.sessions[0];
  return (path, body) => call('POST', path, body, { 'X-Ghostdev-Agent': token(name) });
};
const member = (name, role, more = {}) => ({ name, role, agent: 'demo', instructions: '', ...more });
const crew = await post('/crews/create', { name: 'Checkout squad', projects: 'all', limits: { maxActive: 6, maxDepth: 1, maxSpawnsPerMission: 20 },
  members: [member('Ada', 'lead', { lead: true, canSpawn: true }), member('Bo', 'builder'), member('Cy', 'tester'), member('Dee', 'writer')] });
const mission = await post('/crews/assign', { crew: crew.id, project: project.id, title: 'Checkout in one page', body: 'Address, delivery and payment on one page.' });
const lead = await speak(mission.lead);
const bo = await lead('/agent/crew/delegate', { to: 'Bo', title: 'Build the one-page form', brief: 'busy:900' });
const cy = await lead('/agent/crew/delegate', { to: 'Cy', title: 'Tests for every payment method', brief: 'permission' });
const dee = await lead('/agent/crew/delegate', { to: 'Dee', title: 'Update the shop guide', brief: 'Update the shop guide.' });
await speak(bo.ws); await speak(cy.ws);
await (await speak(dee.ws))('/agent/crew/report', { text: 'The guide shows the new page, with a picture of each step.', uncommitted: true });
await sleep(3000);
const office = `const [o, d] = await Promise.all([import('/js/orch/crews/office.js'), import('/js/orch/crews/data.js')]); await d.loadMissions(); (await import('/js/panels/host.js')).close(); await o.openOffice(${JSON.stringify(mission.id)}); await wait(1500);`;
shoot('crew', DESKTOP, ['--wait', '#topbar', '--sleep', '1500', ...page(office), '--sleep', '1000']);
shoot('phone-crew', PHONE, ['--wait', '#topbar', '--sleep', '1500', ...page(office), '--sleep', '1000'], 2);
shoot('machine', DESKTOP, ['--wait', '#topbar', '--sleep', '1500', ...page(`const m = await import('/js/machine/index.js'); (m.openMachine || m.open)(); await wait(1200);`)]);

// ---- a company: the plan of its chief waits for a yes ----
const form = page(`(await import('/js/orch/company/home.js')).newCompany(); await wait(1200);
  document.querySelector('.co-template[data-id="software-product"]').click(); await wait(1200);
  const set = (sel, value) => { const el = document.querySelector(sel); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  set('#co-name', 'Storefront Inc.'); set('#co-agent', 'fake'); await wait(1200); document.querySelector('.co-waive').click(); await wait(500);
  const quiet = [...document.querySelectorAll('.co-form .cr-toggle')].find((e) => /Quiet hours/.test(e.textContent)).querySelector('input'); if (quiet.checked) quiet.click();
  document.querySelector('.co-form button[type=submit]').click(); await wait(2000);`);
shoot('company-new', DESKTOP, ['--wait', '#topbar', '--sleep', '1500', ...form]);
let company = (await get('/companies')).find?.((c) => c.name === 'Storefront Inc.') || (await get('/companies')).companies.find((c) => c.name === 'Storefront Inc.');
const read = () => get(`/companies/get?id=${company.id}`);
const openCompany = page(`(await import('/js/orch/company/home.js')).openCompanies(${JSON.stringify(company.id)}); await wait(1500);`);
shoot('company-start', DESKTOP, ['--wait', '#topbar', '--sleep', '1500', ...openCompany, '--click', '.co-tools .btn.primary', '--wait', '.co-state [class*="is-idle"]', '--sleep', '500', '--click', '.co-tools .btn:first-child', '--sleep', '1000']);
company = await until('the chief at work', async () => { const c = await read(); return c.cycle?.status === 'thinking' && c; });
const chief = await speak(company.cycle.ws);
const department = (n) => company.departments[n].name;
await chief('/agent/company/assign', { department: department(1), objective: company.objectives[1].id, title: 'Reproduce and fix the empty basket after signing in', brief: 'Write the failing test first, then the smallest fix.' });
await chief('/agent/company/assign', { department: department(2), objective: company.objectives[0].id, title: 'Find the slowest tests', brief: 'Run the suite three times and write the times down.' });
await chief('/agent/company/skip', { department: department(0), why: 'The candidates of the last cycle are still waiting for your choice.' });
await chief('/agent/company/submit', { text: 'Defects first: they are what customers notice.' });
await until('the plan', async () => (await read()).cycle?.status === 'proposed');
shoot('company', DESKTOP, ['--wait', '#topbar', '--sleep', '1500', ...openCompany, '--sleep', '800']);
process.exit(failed ? 1 : 0);
