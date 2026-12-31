#!/usr/bin/env node
// The first hour on a server that already had crews: the server of the stack is stopped, its
// state is made that of a version that closed nothing by itself, and it is started again. The
// user finds one notice and the list of who would be closed, keeps one crew, puts the list away,
// and only the other crew closes, after the hour. A "minute" lasts a second here:
//
//   GHOSTDEV_CREW_MINUTE_MS=1000 scripts/ui-stack.sh --open --demo --fake-clis --fake-agent -- node scripts/ui-release-first-check.mjs [--out PREFIX]
//
// Exit status: 0, or 1 when a check failed. Linux only.
import { spawn, spawnSync } from 'node:child_process';
import { openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_WORK: work, UI_STACK_SERVER_PID: pid } = process.env;
if (!origin || !files || !pid || process.env.GHOSTDEV_CREW_MINUTE_MS !== '1000') { console.error('ui-release-first-check: run it as its first lines say'); process.exit(2); }
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/ghostdev-release-first';
const state = join(dirname(files), 'state');
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got)}`); if (!ok) failures.push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, body, headers = { 'X-Ghostdev': '1' }) {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers }, body: body ? JSON.stringify(body) : undefined });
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
async function agent(ws) {
  const session = await until('the session of ' + ws, async () => { const w = (await get('/workspaces')).find((x) => x.id === ws); return w?.status === 'ready' && w.sessions.at(-1); });
  const token = readFileSync(join(state, 'run', session, 'env', 'GHOSTDEV_TOKEN'), 'utf8');
  return { ws, say: (path, body) => call('POST', path, body, { 'X-Ghostdev-Agent': token }) };
}
const listed = await get('/projects');
const demo = (listed.projects || listed)[0] || await post('/projects/add', { path: join(files, 'demo') });
const member = (name, role, extra = {}) => ({ name, role, agent: 'fake', instructions: 'x', ...extra });

async function crewWithFinished(name) {
  const crew = await post('/crews/create', { name, projects: 'all', members: [member('Ada', 'lead', { lead: true }), member('Bo', 'developer'), member('Cy', 'qa-engineer')], release: { after: null, leadAfter: null } });
  const mission = await post('/crews/assign', { crew: crew.id, project: demo.id, title: `Work of ${name}`, body: 'x' });
  const lead = await agent(mission.lead);
  for (const to of ['Bo', 'Cy']) {
    const given = await lead.say('/agent/crew/delegate', { to, brief: `The part of ${to}`, title: `Part of ${to}` });
    await (await agent(given.ws)).say('/agent/crew/report', { text: `${to} is done`, uncommitted: true });
  }
  return { crew: crew.id, mission: mission.id };
}
const member_ = async (x, name) => (await get(`/crews/missions/get?id=${x.mission}`)).members.find((m) => m.name === name);

function browse(width, ...steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', String(width), '--timeout', '90000', '--allow', 'tty', ...steps], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); failures.push(`the browser at ${width}`); }
  const values = [];
  const walk = (node) => { if (node && typeof node === 'object') { if ('value' in node && node.value?.mark) values.push(node.value); else Object.values(node).forEach(walk); } };
  try { walk(JSON.parse(run.stdout)); } catch { failures.push('the browser report'); }
  return values;
}
const read = (mark) => `(() => { const p = document.querySelector('.cr-first'); return { mark: '${mark}', hidden: p.hidden, text: p.innerText, acts: [...p.querySelectorAll('[data-act]')].map((b) => b.dataset.act),
  small: [...p.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().height < (innerWidth < 500 ? 40 : 24)).length, wide: document.documentElement.scrollWidth > innerWidth, raw: /\\b(or|ma)_[a-z]/i.test(document.body.innerText) }; })()`;

const keeps = await crewWithFinished('Harbour');
const closes = await crewWithFinished('Lantern');

// The same server again, on the state an older one would have left.
const environ = Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
process.kill(Number(pid), 'SIGTERM');
await until('the server to stop', async () => { try { return /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return true; } });
const file = join(state, 'state.json');
const saved = JSON.parse(readFileSync(file, 'utf8'));
delete saved.data['mod:orchestration:crewRelease'];
for (const c of saved.data['mod:orchestration:crews']) delete c.release;
for (const m of saved.data['mod:orchestration:missions']) for (const a of m.agents) for (const key of ['released', 'idleSince', 'memory', 'wokenAt', 'awake', 'toldAt', 'merged']) delete a[key];
writeFileSync(file, JSON.stringify(saved));
const log = openSync(join(work, 'server-again.log'), 'a');
const server = spawn(process.execPath, [join(here, '..', 'server', 'index.js')], { env: environ, stdio: ['ignore', log, log] });
process.on('exit', () => server.kill('SIGTERM'));
await until('the server to answer', () => get('/healthz').then(() => true, () => false));

const notice = await until('the notice', async () => (await get('/notices')).find((n) => n.code === 'crew.releaseSoon'));
const first = await get('/crews/release/first');
expect('the notice says when the hour ends and who of both crews would be closed', notice.params.until === first.until && notice.params.closing === 4 && /Harbour: .*Lantern: |Lantern: .*Harbour: /.test(notice.body), notice);

const unused = `import('/js/orch/crews/unused.js').then((m) => m.openUnused())`;
// The app has started, with its strings: the sidebar that shows it is not on a phone's screen.
const READY = `import('/js/i18n/index.js').then(async (i) => { while (!i.has('or_crTitle')) await new Promise((r) => setTimeout(r, 50)); })`;
const KEEP = `.cr-first [data-crew="${keeps.crew}"]`;
const [asked, kept] = browse(1440, '--eval', READY, '--eval', unused, '--wait', KEEP, '--sleep', '300', '--eval', read('asked'), '--shot', `${out}-asked`,
  '--click', `${KEEP} [data-act="keep"]`, '--wait', `${KEEP} [data-act="undo"]`, '--sleep', '200', '--eval', read('kept'), '--shot', `${out}-kept`);
expect('1440: the list stands above "Not in use", with Keep for each crew', asked && !asked.hidden && asked.acts.join() === 'keep,keep,dismiss' && /Bo \(/.test(asked.text) && !asked.wide && !asked.small && !asked.raw, asked);
expect('1440: a crew that is kept says so', kept?.acts.includes('undo') && /only closed by hand/.test(kept.text), kept);
const [phone, away] = browse(390, '--eval', READY, '--eval', `import('/js/orch/crews/home.js').then((m) => m.openCrews())`, '--wait', KEEP, '--sleep', '300', '--eval', read('phone'), '--shot', `${out}-phone`,
  '--click', '.cr-first [data-act="dismiss"]', '--sleep', '800', '--eval', read('away'));
expect('390: the same above the crews, within the screen and large enough to touch', phone && !phone.hidden && phone.acts.includes('undo') && !phone.wide && !phone.small && !phone.raw, phone);
expect('390: put away, it is gone', away?.hidden === true, away);
expect('nobody was closed within the hour', Date.now() > first.until || (!(await member_(closes, 'Bo')).released && !(await member_(keeps, 'Bo')).released));

const bo = await until('the other crew to close', async () => { const m = await member_(closes, 'Bo'); return m.released && m; }, 90000);
expect('the other crew closed after the hour', bo.released.at >= first.until, [bo.released, first.until]);
await sleep(3000);
expect('the one that was kept did not', !(await member_(keeps, 'Bo')).released && (await member_(keeps, 'Bo')).releaseHold === 'never', await member_(keeps, 'Bo'));
expect('one notice in all', (await get('/notices')).filter((n) => n.code === 'crew.releaseSoon').length === 1);
console.log(failures.length ? `${failures.length} failed` : `clean; screenshots ${out}-NAME-WIDTH.png`);
const ended = new Promise((r) => server.once('exit', r));
server.kill('SIGTERM');
await ended;
process.exit(failures.length ? 1 : 0);
