#!/usr/bin/env node
// Crews that agents propose and crews from agent files, in a browser at 1440 and 390 px: the
// proposal arrives while the page is open, is read and edited, shows what was asked for and not
// granted, is accepted with a mission or declined with a note; a team is imported from
// .claude/agents, says when its files changed and is written back; the list of what agents can do;
// a company; and the same in Spanish. The proposals are made with the real command, as an agent
// does. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --fake-agent --fake-clis -- node scripts/ui-crew-proposals-check.mjs [--out PREFIX]
//
// Exit status: 0, or 1 when a check failed.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files } = process.env;
if (!origin || !files) { console.error('ui-crew-proposals-check: run it through scripts/ui-stack.sh --open --demo --fake-agent --fake-clis -- ...'); process.exit(2); }
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/ghostdev-crew-proposals';
const q = JSON.stringify;
const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', Connection: 'close' }, body: body && q(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + q(got)}`); if (!ok) failures.push(what); };

const listed = await api('GET', '/projects');
const demo = (listed.projects || listed)[0] || await api('POST', '/projects/add', { path: join(files, 'demo') });
const agents = join(demo.path, '.claude', 'agents');
mkdirSync(agents, { recursive: true });
const meter = join(agents, 'metering-engineer.md');
writeFileSync(meter, '---\r\nname: metering-engineer\r\ndescription: Modbus acquisition and register profiles.\r\ntools: [Read, Grep, Glob, Edit, Write, Bash]\r\nmodel: opus\r\n---\r\n\r\nYou own collector/.\r\n');
writeFileSync(join(agents, 'reviewer.md'), '---\nname: reviewer\ndescription: Reads every change before it is merged.\ntools: Read, Grep, Glob\n---\n\nYou change nothing.\n');

async function workspace(where, name) {
  const { id: ws } = await api('POST', '/workspaces/create', { ...where, name, agent: 'fake', permission: 'manual' });
  for (const end = Date.now() + 30000; ;) {
    const found = (await api('GET', '/workspaces')).find((w) => w.id === ws && w.status === 'ready');
    if (found) {
      const env = (key) => readFileSync(join(process.env.UI_STACK_WORK, 'state', 'run', found.sessions[0], 'env', key), 'utf8');
      return { path: found.path, env: { PATH: process.env.PATH, GHOSTDEV_URL: env('GHOSTDEV_URL'), GHOSTDEV_WS: ws, GHOSTDEV_TOKEN: env('GHOSTDEV_TOKEN') } };
    }
    if (Date.now() > end) throw new Error('the workspace was never ready');
    await new Promise((r) => setTimeout(r, 200));
  }
}
let designer;
const cli = (words, input, who = designer) => {
  const r = spawnSync(process.execPath, [join(here, '..', 'bin', 'ghostdev'), ...words], { cwd: who.path, env: who.env, encoding: 'utf8', input });
  if (r.status) throw new Error(`ghostdev ${words.join(' ')}: ${r.status} ${r.stdout}${r.stderr}`);
  return r.stdout;
};
const crewText = (name) => `name: ${name}\r
purpose: Keeps the collector and the dashboard right.\r
why: |\r
  The repository has two parts that change for different reasons.\r
limits: { maxActive: 9 }\r
members:\r
  - { name: Nora, role: lead, lead: true }\r
  - name: Milo\r
    role: Modbus engineer\r
    permission: yolo\r
    instructions: Owns collector/ and its profiles.\r
mission:\r
  title: Cover the collector with tests\r
  body: Start with the register profiles.\r
`;
const company = (name) => q({ name, purpose: 'Runs the electrical monitor.', departments: [{ name: `${name} build`, remit: 'Builds it.', members: [{ name: 'Ada', role: 'lead', lead: true }, { name: 'Bo', role: 'Developer', permission: 'yolo' }] }], objectives: [{ title: 'First release', department: `${name} build`, result: 'Installed at one site' }] });

const walk = (node, into) => { if (node && typeof node === 'object') { if (node.value && typeof node.value === 'object' && 'step' in node.value) into[node.value.step] = node.value; else Object.values(node).forEach((v) => walk(v, into)); } return into; };
const say = (step, js) => ['--eval', `(async () => ({ step: ${q(step)}, ...(await (async () => { ${js} })()) }))()`];
// Everything the user would have to scroll sideways for, or that sticks out of the page.
const wide = `const page = [...document.querySelectorAll('.cr-page')].find((el) => el.getClientRects().length); const wide = page ? [...page.querySelectorAll('*')].filter((el) => el.getClientRects().length && !el.closest('.sr-only') && el.getBoundingClientRect().right > innerWidth + 1).slice(0, 3).map((el) => el.className || el.tagName) : ['no page'];`;
const open = `const m = await import('/js/orch/crews/home.js'); m.openCrews(); await new Promise((r) => setTimeout(r, 500));`;
const set = (sel, value) => `{ const el = document.querySelector(${q(sel)}); el.value = ${q(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }`;
const shot = (width, name, steps) => {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', String(width), '--timeout', '90000', '--allow', 'tty/ticket 501', ...steps, '--out', `${out}-${name}`], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); failures.push(`${width}: the browser pass "${name}"`); }
  try { return walk(JSON.parse(run.stdout), {}); } catch { return {}; }
};
const pic = (name) => ['--shot', `${out}-${name}`];

for (const width of [1440, 390]) {
  const at = (what) => `${width}: ${what}`;
  // ---- a proposal is read, changed, partly granted, and accepted with its mission ----
  // A folder at one width, a worktree of the project at the other: a workspace proposes six times an hour.
  designer = await workspace(width === 1440 ? { kind: 'dir', path: 'demo' } : { projectId: demo.id }, `designer ${width}`);
  const name = `Metering ${width}`, other = `Unwanted ${width}`;
  cli(['crew', 'propose', '--file', '-'], crewText(name));
  cli(['crew', 'propose', '--file', '-'], crewText(other));
  const id = (await api('GET', '/crews/proposals')).find((p) => p.name === name).id;
  let got = shot(width, 'accept', [...say('cards', `${open} const cards = [...document.querySelectorAll('.cr-proposals li')]; return { names: cards.map((c) => c.querySelector('strong').textContent), text: cards.map((c) => c.textContent).join(' ') };`), ...pic('cards'),
    '--click', `.cr-proposals [data-proposal="${id}"] .primary`, '--wait', '.cr-prop-head',
    ...say('read', `${wide} const asks = [...document.querySelectorAll('.cr-asked li')]; const f = asks[0].closest('.cr-page'); return { wide, asks: asks.map((a) => a.dataset.ask), why: f.querySelector('.cr-prop-why').textContent, active: f.querySelector('#cr-maxActive').value, title: f.querySelector('[data-field="mission.title"]').value };`), ...pic('read'),
    ...say('granted', `const row = document.querySelector('[data-ask="limits.maxActive"]'); row.querySelector('button').click(); await new Promise((r) => setTimeout(r, 100)); return { active: document.querySelector('#cr-maxActive').value, on: document.querySelector('[data-ask="limits.maxActive"]').className, yolo: document.querySelector('[data-ask="members.1.permission"]').className };`),
    '--eval', set('.cr-page [data-field="mission.title"]', 'Cover the profiles'), '--click', '.cr-page button[value="start"]', '--sleep', '1500', ...say('after', `return { office: !!document.querySelector('.cr-office') };`)]);
  expect(at('both proposals are cards, with who and what is asked for'), got.cards?.names.includes(name) && got.cards.names.includes(other) && /designer/.test(got.cards.text) && /asked for, not granted/.test(got.cards.text), got.cards);
  expect(at('the proposal opens with its reason, its mission and what was not granted'), /two parts/.test(got.read?.why) && got.read.title === 'Cover the collector with tests' && q(got.read.asks.toSorted()) === q(['limits.maxActive', 'members.1.permission']) && got.read.active !== '9', got.read);
  expect(at('nothing sticks out of the page'), got.read?.wide.length === 0, got.read?.wide);
  expect(at('granting one changes that field and no other'), got.granted?.active === '9' && got.granted.on === 'is-granted' && !got.granted.yolo, got.granted);
  const crew = (await api('GET', '/crews')).find((c) => c.name === name);
  expect(at('the crew exists as it was read'), crew?.limits.maxActive === 9 && crew.members.every((m) => m.permission !== 'yolo') && crew.members[1].instructions.startsWith('Owns collector/'), crew);
  const mission = (await api('GET', '/crews/missions')).find((m) => m.crew === crew?.id);
  expect(at('its first mission began, with the title given here, and its office opened'), mission?.title === 'Cover the profiles' && got.after?.office, [mission?.title, got.after]);
  if (mission) await api('POST', '/crews/missions/stop', { id: mission.id });

  // ---- arriving while the page is open, changed meanwhile, declined with a note, in Spanish ----
  const no = (await api('GET', '/crews/proposals')).find((p) => p.name === other && p.state === 'pending').id;
  const late = spawnLate(['crew', 'propose', '--file', '-'], crewText(other).replace('the dashboard', 'its screens'), 9000);
  got = shot(width, 'decline', ['--eval', `import('/js/i18n/index.js').then((m) => m.setLang('es'))`, ...say('cards', `${open} return { text: document.querySelector('.cr-proposals').textContent };`),
    '--click', `.cr-proposals [data-proposal="${no}"] .primary`, '--wait', '.cr-prop-head', ...pic('es'), '--wait', '.cr-prop-stale:not([hidden])', '--click', '.cr-prop-stale button', '--sleep', '300',
    ...say('new', `return { purpose: document.querySelector('.cr-page').innerHTML.includes('its screens') || [...document.querySelectorAll('.cr-page input, .cr-page textarea')].some((i) => i.value.includes('its screens')), stale: !document.querySelector('.cr-prop-stale').hidden, text: document.querySelector('.cr-prop-head').textContent };`),
    '--click', '.cr-actions .btn', '--wait', 'dialog.cr-decline', '--eval', set('#pr-note', 'Dos personas bastan.'), ...pic('note'), '--click', 'dialog.cr-decline .danger', '--sleep', '700', ...say('left', `return { open: !!document.querySelector('.cr-prop-head'), es: document.documentElement.lang };`)]);
  await late;
  expect(at('the cards are in Spanish'), /Esperan tu decisión/.test(got.cards?.text) && /pedidas, no concedidas/.test(got.cards.text), got.cards);
  expect(at('a proposal the agent changes meanwhile says so, and the new one can be read'), got.new?.purpose && !got.new.stale && /Pedido, no concedido/.test(got.new.text), got.new);
  expect(at('declining closes it'), got.left && !got.left.open, got.left);
  expect(at('the agent reads the note'), /Dos personas bastan\./.test(cli(['crew', 'proposals'])));
  expect(at('no crew was made of it'), !(await api('GET', '/crews')).some((c) => c.name === other));

  // ---- from a folder that is no project yet: one button makes it one ----
  const lone = join(files, `lone-${width}`);
  mkdirSync(lone);
  for (const a of [['init', '-q', '-b', 'main'], ['-c', 'user.name=ui', '-c', 'user.email=ui@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'first']]) spawnSync('git', ['-C', lone, ...a]);
  const other2 = await workspace({ kind: 'dir', path: `lone-${width}` }, `lone-${width}`);
  cli(['crew', 'propose', '--file', '-'], crewText(`Lone ${width}`), other2);
  const loneId = (await api('GET', '/crews/proposals')).find((p) => p.name === `Lone ${width}`).id;
  got = shot(width, 'lone', [...say('home', `${open} return {};`), '--click', `.cr-proposals [data-proposal="${loneId}"] .primary`, '--wait', '.cr-prop-head', '--eval', set('.cr-page [data-field="name"]', `Kept ${width}`), ...pic('lone-before'), '--click', '.cr-prop-head .primary', '--sleep', '1500',
    ...say('added', `return { name: document.querySelector('.cr-page [data-field="name"]').value, ask: !!document.querySelector('.cr-prop-head .primary') };`), '--click', '.cr-page button[type=submit]:not([value])', '--sleep', '900']);
  const own = (await api('GET', '/projects')), added = (own.projects || own).find((p) => p.path.endsWith(`lone-${width}`));
  expect(at('a folder that is no project becomes one, and what was edited stays'), !!added && got.added?.name === `Kept ${width}` && !got.added.ask, got.added);
  expect(at('and the crew is made for it'), q((await api('GET', '/crews')).find((c) => c.name === `Kept ${width}`)?.projects) === q([added?.id]));

  // ---- from the files of Claude Code ----
  const team = `Imported ${width}`;
  got = shot(width, 'import', ['--eval', `import('/js/i18n/index.js').then((m) => m.setLang('en'))`, '--eval', `import('/js/orch/crews/editor.js').then((m) => m.openImport({}))`, '--wait', '.cr-im-file', ...say('files', `return { names: [...document.querySelectorAll('.cr-im-file strong')].map((e) => e.textContent) };`), ...pic('files'),
    '--click', '.cr-page button[type=submit]', '--wait', '.cr-member', ...say('team', `${wide} return { wide, notes: document.querySelector('.cr-prop-notes')?.textContent || '', members: document.querySelectorAll('.cr-member').length };`), ...pic('import-form'),
    '--eval', set('.cr-page [data-field="name"]', team), '--click', '.cr-page button[type=submit]', '--sleep', '900', ...say('done', `return { open: !!document.querySelector('.cr-prop-notes') };`)]);
  expect(at('the files of the project are offered'), got.files?.names.includes('metering-engineer') && got.files.names.includes('reviewer'), got.files);
  const made = (await api('GET', '/crews')).find((c) => c.name === team);
  expect(at('the imported crew keeps the link to its files'), made?.source?.files.length === got.files?.names.length && made.members.some((m) => /collector/.test(m.instructions)), made || got);
  expect(at('the form of an import fits the page'), got.team?.wide.length === 0 && got.team.members >= 2, got.team);
  if (made) {
    writeFileSync(meter, readFileSync(meter, 'utf8').replace(/You own .*/, `You own collector/ and its alarms at ${width}.`));
    got = shot(width, 'source', ['--eval', `import('/js/orch/crews/editor.js').then((m) => m.openCrewEditor(${q(made.id)}))`, '--wait', '.cr-source .is-changed', '--click', '.cr-source-do .btn', '--sleep', '200', ...say('held', `return { export: document.querySelector('.cr-export .btn').disabled };`), ...pic('changed'), '--click', '.cr-page button[type=submit]', '--sleep', '900',
      '--eval', `import('/js/orch/crews/editor.js').then((m) => m.openCrewEditor(${q(made.id)}))`, '--wait', '.cr-source .is-same', '--sleep', '300', '--click', '.cr-export .btn', '--sleep', '500',
      ...say('export', `const d = document.querySelector('dialog[open]'); const text = d?.textContent || ''; d?.querySelector('.danger')?.click(); await new Promise((r) => setTimeout(r, 500)); return { text };`)]);
    expect(at('nothing is written over files that changed until that is decided'), got.held?.export === true, got.held);
    const now = await api('GET', `/crews/get?id=${made.id}`);
    expect(at('what the files say now is used, once saved'), now.members.some((m) => m.instructions.includes(`alarms at ${width}`)), now.members);
    expect(at('writing over files that are there is asked first'), /reviewer|metering/.test(got.export?.text), got.export);
    expect(at('and are not taken for changed since'), (await api('GET', `/crews/source?id=${made.id}`)).files.every((f) => f.state === 'same'), await api('GET', `/crews/source?id=${made.id}`));
    expect(at('and the files are written'), existsSync(meter) && /description:/.test(readFileSync(meter, 'utf8')));
  }

  // ---- a company, the way to a design, and what agents can do ----
  const firm = `Works ${width}`;
  cli(['company', 'propose', '--file', '-'], company(firm));
  const co = (await api('GET', '/crews/proposals')).find((p) => p.name === firm).id;
  got = shot(width, 'company', ['--eval', `import('/js/orch/crews/design.js').then((m) => m.openDesign())`, '--wait', 'dialog.cr-design', ...pic('design'), '--eval', `document.querySelector('dialog.cr-design').close()`,
    '--eval', `import('/js/settings/surface.js').then((m) => m.openSettings('capabilities'))`, '--wait', '.cap-row', ...say('can', `return { rows: [...document.querySelectorAll('.cap-row')].map((r) => r.dataset.topic) };`), ...pic('capabilities'),
    '--eval', `import('/js/settings/surface.js').then((m) => m.closeSettings())`, ...say('home', `${open} return {};`), '--click', `.cr-proposals [data-proposal="${co}"] .primary`, '--wait', '.co-form .cr-prop-head', '--sleep', '500',
    ...say('firm', `${wide} return { wide, asks: [...document.querySelectorAll('.co-form .cr-asked li')].map((a) => a.dataset.ask) };`), ...pic('company'), '--click', '.co-form button[type=submit]', '--sleep', '1500']);
  expect(at('the settings list what agents can do'), ['crews', 'tasks', 'browser'].every((id) => got.can?.rows.includes(id)), got.can);
  expect(at('a proposed company opens in its form, with what was not granted'), q(got.firm?.asks) === q(['crews.1.members.1.permission']) && got.firm.wide.length === 0, got.firm);
  expect(at('and is created when accepted'), (await api('GET', '/companies')).some((c) => c.name === firm));
}

function spawnLate(words, input, ms) {
  // In a process of its own: spawnSync below keeps this one still.
  const js = `setTimeout(() => { const r = require('child_process').spawnSync(process.execPath, ${q([join(here, '..', 'bin', 'ghostdev'), ...words])}, { cwd: ${q(designer.path)}, input: ${q(input)}, stdio: ['pipe', 'inherit', 'inherit'] }); process.exit(r.status); }, ${ms})`;
  return new Promise((r) => { spawn(process.execPath, ['-e', js], { env: designer.env, stdio: 'ignore' }).on('close', r); });
}
console.log(failures.length ? `${failures.length} failed` : `clean; screenshots ${out}-NAME-WIDTH.png`);
process.exit(failures.length ? 1 : 0);
