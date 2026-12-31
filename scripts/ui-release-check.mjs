#!/usr/bin/env node
// Closing agents that are no longer in use, as the user sees it: members that reported say when
// they close, are released and woken by hand, close by themselves after the grace, the view of
// what is not in use closes one and all, a finished mission closes the rest, and the crew's
// setting is in its editor. A "minute" of the crew settings lasts 100 ms here:
//
//   GHOSTDEV_CREW_MINUTE_MS=100 scripts/ui-stack.sh --open --demo --fake-clis --fake-agent -- node scripts/ui-release-check.mjs [--out PREFIX]
//
// Exit status: 0, or 1 when a check failed.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files } = process.env;
if (!origin || !files || process.env.GHOSTDEV_CREW_MINUTE_MS !== '100') { console.error('ui-release-check: run it as its first lines say'); process.exit(2); }
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/ghostdev-release';
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got)}`); if (!ok) failures.push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, body, headers = { 'X-Ghostdev': '1' }) {
  const ask = () => fetch(`${origin}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  // The browser runs for longer than the server keeps an idle connection.
  const res = await ask().catch(ask);
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
}
const get = (path) => call('GET', path);
const post = (path, body) => call('POST', path, body);
async function until(what, check, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const value = await check(); if (value) return value; }
  throw new Error('timed out: ' + what);
}
// An agent of a mission, speaking as its `ghostdev` command does.
async function agent(ws) {
  const session = await until('the session of ' + ws, async () => { const w = (await get('/workspaces')).find((x) => x.id === ws); return w?.status === 'ready' && w.sessions.at(-1); });
  const token = readFileSync(join(dirname(files), 'state', 'run', session, 'env', 'GHOSTDEV_TOKEN'), 'utf8');
  return { ws, session, say: (path, body) => call('POST', path, body, { 'X-Ghostdev-Agent': token }) };
}

const listed = await get('/projects');
const demo = (listed.projects || listed)[0] || await post('/projects/add', { path: join(files, 'demo') });
const member = (name, role, extra = {}) => ({ name, role, agent: 'fake', instructions: 'x', ...extra });
const team = [member('Ada', 'lead', { lead: true, canSpawn: true }), member('Bo', 'developer'), member('Cy', 'qa-engineer')];
const LONG = 1440; // 144 s here: nothing closes by itself meanwhile

// A mission whose two members have reported.
async function reported(crew, title) {
  const mission = await post('/crews/assign', { crew: crew.id, project: demo.id, title, body: 'x' });
  const lead = await agent(mission.lead);
  const members = [];
  for (const to of ['Bo', 'Cy']) {
    const given = await lead.say('/agent/crew/delegate', { to, brief: `${title}: the part of ${to}`, title: `Part of ${to}` });
    members.push(await agent(given.ws));
    await members.at(-1).say('/agent/crew/report', { text: `${to} is done`, uncommitted: true });
  }
  return { id: mission.id, lead, bo: members[0], cy: members[1] };
}
const row = async (id, ws) => (await get(`/crews/missions/get?id=${id}`)).members.find((m) => m.ws === ws);
// At their prompts for a while: the stand-in is looked at by its output, and has just started.
const idle = (r) => r.releaseAt && Date.now() - r.idleSince > 4000;
const settled = (m) => until('both idle', async () => idle(await row(m.id, m.bo.ws)) && idle(await row(m.id, m.cy.ws)));
// The same where nothing closes by itself, for the list of agents not in use.
const bothListed = (m) => until('both listed', async () => {
  const quiet = (r) => r.idleSince && Date.now() - r.idleSince > 4000;
  return quiet(await row(m.id, m.bo.ws)) && quiet(await row(m.id, m.cy.ws)) && (await get('/sessions/unused')).sessions.length === 2;
});
const open = async (ws) => (await get('/sessions')).some((s) => s.workspaceId === ws);

// One run of the browser; the values of its --eval steps.
function browse(width, ...steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', String(width), '--timeout', '90000', '--allow', 'tty', ...steps], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); failures.push(`the browser at ${width}`); }
  const values = [];
  const walk = (node) => { if (node && typeof node === 'object') { if ('value' in node && node.value?.mark) values.push(node.value); else Object.values(node).forEach(walk); } };
  try { walk(JSON.parse(run.stdout)); } catch { failures.push('the browser report'); }
  return values;
}
// What the server answered to the clicks of the page, for the report of a failure.
const answers = `(() => { const ask = window.fetch; window.answers = []; window.fetch = async (...a) => { const r = await ask(...a); const url = String(a[0]?.url || a[0]);
  if (/unused\\/close|members\\//.test(url)) window.answers.push(url.split('/api').pop() + ' ' + r.status + ' ' + (await r.clone().text()).replace(/"mission":\\{.*$/, '').slice(0, 400)); return r; }; })()`;
const office = (id) => `Promise.all([import('/js/orch/crews/office.js'), import('/js/orch/crews/data.js')]).then(async ([o, d]) => { await d.loadMissions(); await o.openOffice(${JSON.stringify(id)}); })`;
const unused = `import('/js/orch/crews/unused.js').then((m) => m.openUnused())`;
const card = (ws) => `.cr-card[data-ws="${ws}"]`;
const read = (mark, ws) => `(() => { const c = document.querySelector('${card(ws)}'); return { mark: '${mark}', answers: window.answers, state: c.dataset.state, use: c.querySelector('.cr-use')?.textContent || '',
  acts: [...c.querySelectorAll('.cr-card-actions [data-act]')].map((b) => b.dataset.act), wide: document.documentElement.scrollWidth > innerWidth }; })()`;
const list = (mark) => `(() => ({ mark: '${mark}', answers: window.answers, rows: [...document.querySelectorAll('.cr-unused-row')].map((r) => r.textContent), wide: document.documentElement.scrollWidth > innerWidth }))()`;

for (const width of [1440, 390]) {
  const crew = await post('/crews/create', { name: `Squad ${width}`, projects: 'all', members: team, limits: { maxActive: 6, maxDepth: 1, maxSpawnsPerMission: 20 }, release: { after: LONG, leadAfter: LONG } });

  // By hand, from the office.
  const first = await reported(crew, `Greeting ${width}`);
  await settled(first);
  const [closing, gone, back] = browse(width, '--eval', answers, '--eval', office(first.id), '--wait', card(first.bo.ws), '--sleep', '500', '--eval', read('closing', first.bo.ws), '--shot', `${out}-closing`,
    '--click', `${card(first.bo.ws)} [data-act="release"]`, '--wait', `${card(first.bo.ws)}[data-state="released"]`, '--sleep', '300', '--eval', read('gone', first.bo.ws), '--shot', `${out}-released`,
    '--click', `${card(first.bo.ws)} [data-act="wake"]`, '--wait', `${card(first.bo.ws)}:not([data-state="released"])`, '--sleep', '300', '--eval', read('back', first.bo.ws));
  expect(`${width}: a member that reported says when it closes, and can be released`, /closes in \d+m/.test(closing?.use || '') && closing.acts.includes('release') && !closing.wide, closing);
  expect(`${width}: released by hand, it says so and can be woken`, gone?.state === 'released' && /by you/.test(gone.use) && gone.acts.includes('wake') && !gone.wide, gone);
  expect(`${width}: woken, it is at work again`, back && back.state !== 'released' && await open(first.bo.ws), back);

  // By itself, after the grace.
  await post('/crews/update', { id: crew.id, release: { after: 10 } });
  await until('both released by the rule', async () => (await row(first.id, first.bo.ws)).released && (await row(first.id, first.cy.ws)).released);
  expect(`${width}: after the grace the sessions are gone, and the lead's is not`, !await open(first.bo.ws) && !await open(first.cy.ws) && await open(first.lead.ws));
  const [itself] = browse(width, '--eval', office(first.id), '--wait', `${card(first.cy.ws)}[data-state="released"]`, '--sleep', '300', '--eval', read('itself', first.cy.ws), '--shot', `${out}-itself`);
  expect(`${width}: the card says it finished and was idle`, /finished and idle/.test(itself?.use || ''), itself);

  // The end of the mission closes who is left.
  await post('/crews/update', { id: crew.id, release: { leadAfter: 5 } });
  await first.lead.say('/agent/crew/report', { text: 'All of it is done.', force: true, uncommitted: true });
  await until('the lead released', async () => (await row(first.id, first.lead.ws)).released);
  const [ended] = browse(width, '--eval', office(first.id), '--wait', '.cr-closed', '--sleep', '300', '--eval', `({ mark: 'ended', text: document.querySelector('.cr-closed').textContent })`, '--shot', `${out}-ended`);
  expect(`${width}: the summary of the mission says how many sessions were closed`, /^4 sessions/.test(ended?.text || ''), ended);

  // What is not in use, closed one by one and all at once.
  await post('/crews/update', { id: crew.id, release: { after: null } });
  const second = await reported(crew, `Farewell ${width}`);
  await bothListed(second);
  const OK = 'dialog[open] .btn.danger';
  const [two, one, none] = browse(width, '--eval', answers, '--eval', unused, '--wait', '.cr-unused-row', '--sleep', '300', '--eval', list('two'), '--shot', `${out}-unused`,
    '--click', '.cr-unused-row [data-act="close"]', '--wait', OK, '--shot', `${out}-confirm`, '--click', OK, '--wait', '.cr-unused .cr-list:has(> li:only-child)', '--eval', list('one'),
    '--click', '[data-act="close-all"]', '--wait', OK, '--click', OK, '--wait', '.cr-unused .or-state', '--sleep', '300', '--eval', list('none'), '--shot', `${out}-unused-empty`);
  expect(`${width}: the view lists the two members that finished`, two?.rows.length === 2 && two.rows.every((r) => r.includes(`Farewell ${width}`)) && !two.wide, two);
  expect(`${width}: closing one leaves the other`, one?.rows.length === 1, one);
  // An agent on its way out is off the list already; its program has a few seconds to end.
  const running = async () => ({ bo: await open(second.bo.ws), cy: await open(second.cy.ws), lead: await open(second.lead.ws) });
  await until('both closed', async () => { const r = await running(); return !r.bo && !r.cy; }, 10000).catch(() => {});
  const left = await running();
  expect(`${width}: closing all leaves none, and only the lead runs`, none?.rows.length === 0 && !left.bo && !left.cy && left.lead, { none, left });
  await post('/crews/missions/stop', { id: second.id });

  // The setting, in the editor.
  const [set] = browse(width, '--eval', `import('/js/orch/crews/data.js').then((d) => Promise.all([d.loadCrews(), d.loadCatalogue()])).then(() => import('/js/orch/crews/editor.js')).then((m) => m.openCrewEditor(${JSON.stringify(crew.id)}))`,
    '--wait', '#cr-release-after', '--eval', `(() => { const s = document.querySelector('#cr-release-after'); const was = s.value; s.scrollIntoView({ block: 'center' }); s.value = '30'; s.dispatchEvent(new Event('change')); return { mark: 'set', was, lead: document.querySelector('#cr-release-leadAfter').value }; })()`,
    '--sleep', '300', '--shot', `${out}-setting`, '--click', '.cr-editor button[type="submit"]', '--sleep', '1200');
  expect(`${width}: the editor shows the crew's setting`, set?.was === 'null' && set.lead === '5', set);
  expect(`${width}: and saves it`, (await get(`/crews/get?id=${crew.id}`)).release.after === 30);
}
console.log(failures.length ? `${failures.length} failed` : `clean; screenshots ${out}-NAME-WIDTH.png`);
process.exit(failures.length ? 1 : 0);
