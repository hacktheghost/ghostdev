#!/usr/bin/env node
// Each thing in its scope (docs/design/scopes.md), on a desktop and on a phone, in English and in
// Spanish: no terminal starts by itself nor comes back after its tab is closed; the user's
// workspaces, a mission under way with a released member, a finished one, a company with a cycle and
// what is archived each have their place; what needs the user is counted while a scope is shut; the
// filter looks everywhere; a workspace says what it is part of. Run it inside a throwaway stack:
//
//   GHOSTDEV_CREW_MINUTE_MS=100 scripts/ui-stack.sh --open --demo --fake-clis --fake-agent --ttyd -- node scripts/ui-scopes-check.mjs [--out PREFIX] [--width 1440,390]
//
// Exit status: 0, or 1 when a check failed.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files } = process.env;
if (!origin || !files) { console.error('ui-scopes-check: run it as its first lines say'); process.exit(2); }
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const out = arg('--out', '/tmp/ghostdev-scopes');
const widths = arg('--width', '1440,390').split(',');
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got)}`); if (!ok) failures.push(what); };
const same = (what, got, want) => expect(what, JSON.stringify(got) === JSON.stringify(want), got);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function call(method, path, body, headers = { 'X-Ghostdev': '1' }) {
  const ask = () => fetch(`${origin}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const res = await ask().catch(ask); // a connection the server closed meanwhile
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
}
const get = (path) => call('GET', path);
const post = (path, body) => call('POST', path, body);
async function until(what, check, ms = 60000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const value = await check(); if (value) return value; }
  throw new Error('timed out: ' + what);
}
const workspace = async (id) => (await get('/workspaces')).find((w) => w.id === id);
async function agent(ws) {
  const session = await until('the session of ' + ws, async () => { const w = await workspace(ws); return w?.status === 'ready' && w.sessions.at(-1); });
  const token = readFileSync(join(dirname(files), 'state', 'run', session, 'env', 'GHOSTDEV_TOKEN'), 'utf8').trim();
  return { ws, session, say: (path, body) => call('POST', path, body, { 'X-Ghostdev-Agent': token }) };
}

// One run of the browser; what its `read` steps saw, by name.
function browse(width, ...steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '120000', '--allow', 'tty', ...steps.flat(Infinity)], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); failures.push(`the browser at ${width}`); }
  const seen = {};
  const walk = (n) => { if (n && typeof n === 'object') { if (n.value?.mark) seen[n.value.mark] = n.value.at; else Object.values(n).forEach(walk); } };
  try { walk(JSON.parse(run.stdout)); } catch { failures.push('the browser report'); }
  return seen;
}
const evaluate = (js) => ['--eval', `(async () => { ${js} })()`];
const read = (mark, js) => evaluate(`return { mark: ${JSON.stringify(mark)}, at: (() => { ${js} })() };`);
const shot = (name) => ['--shot', `${out}-${name}`];
// The page goes away under the step: it leaves first.
const reload = [evaluate('setTimeout(() => location.reload(), 50);'), '--sleep', '900'];
const loaded = ['--wait', 'html[data-ready="true"] #topbar', '--sleep', '1200'];
const drawer = (width) => (Number(width) > 480 ? [] : [evaluate(`const m = await import('/js/app/shell.js'); if (!document.body.classList.contains('sidebar-open')) m.revealSidebar(); await new Promise((r) => setTimeout(r, 500));`)]);
const rows = (tree) => `[...document.querySelectorAll('#${tree} [role=treeitem]')].map((e) => e.getAttribute('aria-level') + ' ' + e.className.match(/is-(\\w+)/)[1] + ' ' + e.querySelector('.item-name').textContent)`;
const visible = `const v = (s) => !!document.querySelector(s)?.getClientRects().length;`;
const start = `return { page: !!document.querySelector('.is-start'), tabs: document.querySelectorAll('.tab').length, frames: document.querySelectorAll('iframe.terminal').length, wide: document.documentElement.scrollWidth > innerWidth };`;
const type = (text) => evaluate(`const f = document.getElementById('side-filter'); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 300));`);
const fold = (id) => evaluate(`document.getElementById('fold-${id}').click(); await new Promise((r) => setTimeout(r, 250));`);
const loose = async () => (await get('/sessions')).filter((s) => !s.workspaceId).map((s) => s.name);

// ---- 1. nothing starts by itself ----
for (const width of widths) {
  console.log(`\n${width} px: nothing open`);
  const phone = Number(width) <= 480;
  const seen = browse(width, '--sleep', '1500', phone ? evaluate(`(await import('/js/app/shell.js')).closeDrawer(); await new Promise((r) => setTimeout(r, 400));`) : [], read('first', start), shot('1-start'), reload, loaded, read('again', start));
  same('a first visit shows where to begin, and no terminal', seen.first, { page: true, tabs: 0, frames: 0, wide: false });
  same('nor does a reload start one', seen.again, { page: true, tabs: 0, frames: 0, wide: false });
  same('no session was made', await loose(), []);
  const used = browse(width, '--sleep', '1000', phone ? evaluate(`(await import('/js/app/shell.js')).closeDrawer(); await new Promise((r) => setTimeout(r, 400));`) : [],
    evaluate(`[...document.querySelectorAll('.is-start .btn')].find((b) => /New terminal/.test(b.textContent)).click();`), '--wait', 'iframe.terminal.on', '--sleep', '3500',
    drawer(width), read('open', `${visible} return { tabs: document.querySelectorAll('.tab').length, listed: v('#side-sessions'), rows: ${rows('session-tree')} };`), shot('2-session'),
    evaluate(`const wb = await import('/js/workbench/index.js'); (await import('/js/app/shell.js')).closeDrawer(); wb.closeTab(wb.activeTab().id); await new Promise((r) => setTimeout(r, 500));`),
    read('closed', `return { tabs: document.querySelectorAll('.tab').length, toast: document.querySelector('#toasts .toast')?.textContent || '', again: [...document.querySelectorAll('.start-row')].map((r) => r.dataset.id) };`), shot('3-closed'),
    evaluate(`document.querySelector('#toasts .toast .btn').click(); await new Promise((r) => setTimeout(r, 500)); document.querySelector('dialog[open] .btn.danger').click(); await new Promise((r) => setTimeout(r, 2500));`),
    reload, loaded, read('after', `${visible} return { tabs: document.querySelectorAll('.tab').length, listed: v('#side-sessions'), rows: document.querySelectorAll('#session-tree .item').length, frames: document.querySelectorAll('iframe.terminal').length };`));
  expect('one that was asked for is there, in a place of its own', used.open?.tabs === 1 && used.open.listed && /session dev-1$/.test(used.open.rows[0]), used.open);
  expect('closing its tab says that it still runs, and offers it again', used.closed?.tabs === 0 && /dev-1.*keeps running.*End it/.test(used.closed.toast) && used.closed.again.includes('s:g-dev-1'), used.closed);
  same('ended, it does not come back, nor does its section stay', used.after, { tabs: 0, listed: false, rows: 0, frames: 0 });
  same('and nothing runs', await loose(), []);
}

// ---- 2. a session that ends by itself, a bookmark of one that is gone ----
{
  const seen = browse(widths[0], '--sleep', '800', evaluate(`(await import('/js/workbench/index.js')).newLooseSession();`), '--wait', 'iframe.terminal.on', '--sleep', '3000',
    evaluate(`document.querySelector('iframe.terminal.on').contentWindow.term.input('exit\\r'); await new Promise((r) => setTimeout(r, 6000));`), read('exit', start),
    evaluate(`localStorage.setItem('ghost.dev.layout.sessions', JSON.stringify({ root: { kind: 'group', id: 'g1', tabs: ['t1'], active: 't1' }, focus: 'g1', tabs: { t1: { kind: 'terminal', session: 'g-main', name: 'main' } }, closed: [], mode: 'tiles' }));`),
    evaluate(`Object.defineProperty(Storage.prototype, 'setItem', { value() {} }); setTimeout(() => location.reload(), 50);`), '--sleep', '900', loaded, '--sleep', '1500', read('main', start));
  same('"exit" closes the tab', seen.exit, { page: true, tabs: 0, frames: 0, wide: false });
  same('a tab "main" from before, whose session is gone, does not make it anew', [seen.main, await loose()], [{ page: true, tabs: 0, frames: 0, wide: false }, []]);
}

// ---- the work of a day ----
const demo = (await get('/projects'))[0] || await post('/projects/add', { path: join(files, 'demo') });
const make = async (name) => { const w = await post('/workspaces/create', { projectId: demo.id, kind: 'worktree', name, agent: 'fake' }); await agent(w.id); return w.id; };
const mine = [await make('Fix the login'), await make('Try the new parser')];
await post('/workspaces/archive', { id: await make('An old idea') });
const member = (name, role, extra = {}) => ({ name, role, agent: 'fake', instructions: 'x', ...extra });
const LONG = { release: { after: 1440, leadAfter: 1440 } };
const crew = await post('/crews/create', { name: 'Web crew', members: [member('Ada', 'lead', { lead: true, canSpawn: true }), member('Bo', 'developer'), member('Cy', 'qa-engineer')], ...LONG });
const mission = await post('/crews/assign', { crew: crew.id, project: demo.id, title: 'Dark mode', body: 'x' });
const ada = await agent(mission.lead);
const given = {};
for (const to of ['Bo', 'Cy']) given[to] = await agent((await ada.say('/agent/crew/delegate', { to, brief: `the part of ${to}`, title: `Part of ${to}` })).ws);
await given.Cy.say('/agent/crew/report', { text: 'done', uncommitted: true });
await until('Cy released', async () => (await post('/crews/members/release', { id: mission.id, ws: given.Cy.ws, force: true })).mission.members.find((m) => m.name === 'Cy').released);
const over = await post('/crews/assign', { crew: crew.id, project: demo.id, title: 'Translate the site', body: 'x' });
await (await agent(over.lead)).say('/agent/crew/report', { text: 'all done', uncommitted: true });
await until('the mission over', async () => (await get(`/crews/missions/get?id=${over.id}`)).status === 'done');

const solo = (name) => post('/crews/create', { name, members: [member(name === 'Direction' ? 'Eva' : 'Leo', 'lead', { lead: true })], ...LONG });
const direction = await solo('Direction'), engineering = await solo('Engineering');
const company = await post('/companies/create', {
  name: 'Acme', purpose: 'Sell more.', projects: [demo.id], chief: { crew: direction.id }, departments: [{ crew: engineering.id, name: 'Engineering', remit: 'Builds.' }],
  objectives: [{ title: 'The shop works', result: 'Tests pass', priority: 'high', department: 0 }], quiet: null, rhythm: { type: 'manual' }, digest: null, ceilings: { services: { fake: null } },
});
const firm = () => get(`/companies/get?id=${company.id}`);
await post('/companies/resume', { id: company.id });
const cycle = async () => {
  await post('/companies/cycle', { id: company.id });
  return agent((await until('the chief', async () => { const c = await firm(); return c.cycle?.status === 'thinking' && c; })).cycle.ws);
};
await (await cycle()).say('/agent/company/submit', { text: 'Nothing to do yet.' });
await until('the first cycle closed', async () => (await firm()).cycle.status === 'closed');
// Its chief ends its turn: until then that cycle is still at work, and shown.
const first = (await firm()).cycle.ws;
await until('its chief done', async () => !(await get('/sessions')).some((s) => s.workspaceId === first && s.state === 'busy') && first);
const chief = await cycle();
const item = await chief.say('/agent/company/assign', { department: 'Engineering', objective: company.objectives[0].id, title: 'Repair the checkout', brief: 'x' });
await chief.say('/agent/company/submit', { text: 'One thing.' });
await until('the plan', async () => (await firm()).cycle.status === 'proposed');

// ---- 3. each thing in its scope ----
const scopes = `const n = (id) => document.querySelector('#fold-' + id + ' .side-n').textContent, a = (id) => { const e = document.getElementById('asks-' + id); return e.hidden ? 0 : Number(e.textContent); };
  return { user: ${rows('ws-tree')}, archived: ${rows('archived-tree')}, missions: ${rows('mission-tree')}, companies: ${rows('company-tree')}, n: ['workspaces', 'missions', 'companies'].map(n), asks: ['workspaces', 'missions', 'companies'].map(a), wide: document.documentElement.scrollWidth > innerWidth, sessions: !!document.querySelector('#side-sessions').getClientRects().length };`;
const inScope = (what, at, asks) => {
  same(`${what}: the user's are the user's`, [at.user, at.archived], [['1 project demo', '2 workspace Fix the login', '2 workspace Try the new parser'], ['1 archived ' + (what.includes('Spanish') ? 'Archivados' : 'Archived')]]);
  same(`${what}: the missions, the one under way open and the one that ended shut`, at.missions, ['1 mission Dark mode', '2 workspace Ada', '3 workspace Bo', '3 workspace Cy', '1 mission Translate the site']);
  same(`${what}: the counts, what needs the user, and Sessions with its way in, though empty`, [at.n, at.asks, at.sessions, at.wide], [['2', '2', '1'], asks, true, false]);
};
for (const width of widths) {
  console.log(`\n${width} px: scopes`);
  const seen = browse(width, '--sleep', '1500', drawer(width), read('en', scopes), shot('4-scopes'),
    evaluate(`const { setLang } = await import('/js/i18n/index.js'); setLang('es'); await new Promise((r) => setTimeout(r, 600));`), read('es', scopes), read('esText', `return document.getElementById('sidebar').innerText;`), shot('5-espanol'));
  inScope('in English', seen.en, [0, 0, 1]);
  same('the company: its cycle, the chief, and the earlier one behind a line', seen.en.companies, ['1 company Acme', '2 cycle Cycle 2', '3 workspace Eva', '2 history Earlier cycles']);
  inScope('in Spanish', seen.es, [0, 0, 1]);
  expect('no key without its text', !/scp_|or_[a-z]+[A-Z_]/.test(seen.esText) && /Misiones/.test(seen.esText) && /Empresas/.test(seen.esText) && /Liberado/.test(seen.esText), seen.esText);
}

// ---- 4. what needs the user is seen with everything shut, and is one click away ----
await post('/companies/plan/decide', { id: company.id, cycle: (await firm()).cycle.id, approve: [item.item] });
const leo = await agent((await until('the mission of the company', async () => { const m = (await get('/crews/missions')).find((x) => x.company && !x.company.chief && x.lead); return m; })).lead);
await given.Bo.say('/agent/files/request', { what: 'The logo as SVG' });
await leo.say('/agent/files/request', { what: 'The price list' });
await until('both ask', async () => (await get('/sessions')).filter((s) => s.attention === 'needs-you').length === 2);
for (const width of widths) {
  console.log(`\n${width} px: attention, filter, back and forth`);
  const phone = Number(width) <= 480;
  const seen = browse(width, '--sleep', '1500', drawer(width), read('open', scopes), fold('missions'), fold('companies'), read('shut', scopes), shot('6-shut'), reload, loaded, drawer(width), read('kept', scopes),
    evaluate(`document.getElementById('asks-missions').click(); await new Promise((r) => setTimeout(r, 1200));`),
    read('went', `const p = document.getElementById('nav-part'); return { title: document.title, part: p.textContent, label: p.getAttribute('aria-label'), seen: !!p.getClientRects().length, tip: document.querySelector('.tab')?.title || document.querySelector('.tab [title]')?.title || '', wide: document.documentElement.scrollWidth > innerWidth };`), shot('7-part-of'),
    '--click', '#nav-part', '--sleep', '1200', read('office', `return document.querySelector('.cr-office, .cr-head, [class*="cr-"]')?.closest('.content, .panel, section, div')?.innerText.slice(0, 400) || '';`), shot('8-mission'),
    evaluate(`const wb = await import('/js/workbench/index.js'); wb.closeTab(wb.activeTab().id);`),
    fold('missions'), fold('companies'), drawer(width), type('leo'), read('leo', `${visible} return { found: document.getElementById('side-found').textContent, user: v('#side-workspaces'), missions: v('#side-missions'), companies: ${rows('company-tree')} };`), shot('9-filter'),
    type('idea'), read('idea', `return { found: document.getElementById('side-found').textContent, archived: ${rows('archived-tree')} };`), type(''),
    evaluate(`document.getElementById('more-missions').click(); await new Promise((r) => setTimeout(r, 200));`), shot('10-menu'), evaluate(`[...document.querySelectorAll('.menu button')].find((b) => /Only what needs you/.test(b.textContent)).click(); await new Promise((r) => setTimeout(r, 300));`),
    read('needs', `return { rows: ${rows('mission-tree')}, line: document.getElementById('view-missions').textContent };`), shot('11-needs'), '--click', '#view-missions', '--sleep', '300', read('all', `return ${rows('mission-tree')}.length;`));
  same('each scope counts what waits in it', seen.open.asks, [0, 1, 1]);
  same('also while it is shut, and it stays shut after a reload', [seen.shut.missions, seen.shut.companies, seen.shut.asks, seen.kept.missions, seen.kept.asks], [[], [], [0, 1, 1], [], [0, 1, 1]]);
  expect('the number goes to who asks; the workspace says what it is part of', /Bo/.test(seen.went.title) && seen.went.part === 'Dark mode' && /Part of: Mission: Dark mode · Web crew/.test(seen.went.label) && seen.went.seen && !seen.went.wide, seen.went);
  expect('and one click goes to its mission', /Dark mode/.test(seen.office), seen.office);
  same('the filter looks in every scope and says where', [seen.leo.found, seen.leo.user, seen.leo.missions, seen.leo.companies], ['1 in Companies', false, false, ['1 company Acme', '2 cycle Cycle 2', '3 mission Repair the checkout', '4 workspace Leo']]);
  same('also in what is archived', seen.idea, { found: '1 in Workspaces', archived: ['1 archived Archived', '2 workspace An old idea'] });
  same('only what needs the user', seen.needs, { rows: ['1 mission Dark mode', '2 workspace Ada', '3 workspace Bo'], line: 'Only what needs you' });
  same('and everything again', seen.all, 5);
  if (phone) continue;
  // The same everywhere workspaces are listed.
  const lists = browse(width, '--sleep', '1200', evaluate(`(await import('/js/palette/index.js')).openPalette(); await new Promise((r) => setTimeout(r, 300));`), read('palette', `return [...document.querySelectorAll('.palette-group, .palette-item')].map((e) => (e.className === 'palette-group' ? '# ' : '') + e.innerText.replace(/\\n+/g, ' | '));`), shot('12-palette'), '--key', 'Escape', '--sleep', '300',
    evaluate(`(await import('/js/sessions/actions.js')).allSessions(); await new Promise((r) => setTimeout(r, 600));`), read('sessions', `return [...document.querySelectorAll('#sessions-list > li:not([hidden])')].map((e) => (e.className === 'sheet-scope' ? '# ' : '') + e.innerText.split('\\n')[0]);`), shot('13-sessions'), '--key', 'Escape', '--sleep', '300',
    evaluate(`const { COMMANDS } = await import('/js/app/commands.js'); COMMANDS.find((c) => c.id === 'in.overview').run(); await new Promise((r) => setTimeout(r, 1800));`), read('overview', `return [...document.querySelectorAll('.in-overview .in-scope')].map((e) => e.innerText.trim());`), shot('14-overview'),
    '--click', '#inbox-button', '--sleep', '500', read('inbox', `return [...document.querySelectorAll('#inbox-list .notice-where')].map((e) => e.innerText);`), shot('15-inbox'));
  const under = (head, name) => { const at = lists.palette.indexOf('# ' + head); const end = lists.palette.findIndex((x, i) => i > at && x.startsWith('# ')); return at >= 0 && lists.palette.slice(at, end < 0 ? undefined : end).some((x) => x.includes(name)); };
  expect('the palette: the user\'s apart from the crews\'', under('Workspaces', 'Fix the login') && !under('Workspaces', 'Bo ·') && under('Missions', 'Cy') && under('Companies', 'Eva'), lists.palette);
  const heads = lists.sessions.filter((x) => x.startsWith('# '));
  same('all sessions: by scope', heads, ['# Workspaces', '# Missions', '# Companies']);
  same('the overview: by scope', lists.overview.map((x) => x.replace(/ · \d+$/, '')), ['Workspaces', 'Missions', 'Companies']);
  expect('the inbox says what a notice is part of', lists.inbox.some((x) => /Mission: Dark mode/.test(x)) && lists.inbox.some((x) => /Acme/.test(x)), lists.inbox);
}

// ---- 5. keep one, give it back, tidy up ----
{
  console.log('\nkeep and tidy');
  const menuOf = (id, label) => evaluate(`document.querySelector('[data-key="w:${id}"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 300 })); await new Promise((r) => setTimeout(r, 250)); [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes(${JSON.stringify(label)})).click(); await new Promise((r) => setTimeout(r, 900));`);
  const seen = browse(widths[0], '--sleep', '1500', menuOf(given.Cy.ws, 'Keep in my workspaces'), read('kept', scopes), shot('16-kept'), menuOf(given.Cy.ws, 'Return to its mission'), read('back', scopes),
    evaluate(`document.getElementById('more-missions').click(); await new Promise((r) => setTimeout(r, 200)); [...document.querySelectorAll('.menu button')].find((b) => /Archive the workspaces of finished/.test(b.textContent)).click(); await new Promise((r) => setTimeout(r, 400));`), shot('17-tidy'),
    evaluate(`[...document.querySelectorAll('dialog[open] .btn')].find((b) => b.textContent === 'Archive').click(); await new Promise((r) => setTimeout(r, 2500));`), read('tidied', scopes), shot('18-tidied'),
    // The keyboard: from a mission to its lead and back, and shut.
    evaluate(`document.querySelector('[data-key="x:${mission.id}"]').focus();`), '--key', 'ArrowRight', read('right', `return document.activeElement.querySelector('.item-name').textContent;`), '--key', 'ArrowLeft', '--key', 'ArrowLeft', '--sleep', '200',
    read('left', `const e = document.activeElement; return [e.getAttribute('aria-expanded'), e.getAttribute('aria-label'), document.querySelectorAll('#sidebar [role=treeitem][tabindex="0"]').length];`));
  expect('kept, it is among the user\'s; given back, in its mission', seen.kept.user.length === 4 && !seen.kept.missions.some((x) => /Cy$/.test(x)) && seen.back.user.length === 3 && seen.back.missions.some((x) => /Cy$/.test(x)), [seen.kept, seen.back]);
  same('a finished mission without workspaces goes to the history of its scope, not to the user\'s archive', [seen.tidied.missions[0], seen.tidied.missions.at(-1), seen.tidied.archived], ['1 mission Dark mode', '1 history Finished', ['1 archived Archived']]);
  same('its files stay: it can be restored', (await workspace(over.lead)).status, 'archived');
  expect('the keyboard goes in, out and shuts it; a screen reader hears what waits', seen.right === 'Ada' && seen.left?.[0] === 'false' && /^Dark mode, .*1 waiting for you$/.test(seen.left[1]) && seen.left[2] === 1, [seen.right, seen.left]);
}

console.log(failures.length ? `\n${failures.length} failed` : '\nall passed');
process.exit(failures.length ? 1 : 0);
