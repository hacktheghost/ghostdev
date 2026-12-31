#!/usr/bin/env node
// Tabs and workspaces at phone size (390x844), with crews in more than one project: a view of one
// project never opens among the tabs of another; a crew view is open once; a draft of a crew does
// not undo what changed meanwhile; filters do not go on hiding things because of what was deleted;
// the tabs of every pane are one strip; an archived workspace says so behind an open view, and its
// terminals come back when it is restored elsewhere. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --fake-clis --fake-agent -- node scripts/ui-tabs-check.mjs [--out PREFIX]
//
// Exit status: 0, or 1 when a check failed.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files } = process.env;
if (!origin || !files) { console.error('ui-tabs-check: run it through scripts/ui-stack.sh --open --demo --fake-clis --fake-agent -- ...'); process.exit(2); }
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/ghostdev-tabs';
const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got)}`); if (!ok) failures.push(what); };

// ---- two projects with workspaces, two without ----
const repo = (name) => {
  const dir = join(files, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=ui', '-c', 'user.email=ui@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'first']);
  return api('POST', '/projects/add', { path: dir });
};
const listed = await api('GET', '/projects');
const demo = (listed.projects || listed)[0] || await api('POST', '/projects/add', { path: join(files, 'demo') });
const beta = await repo('beta'), empty = await repo('empty'), doomed = await repo('doomed');
const workspace = async (project, name) => {
  const made = await api('POST', '/workspaces/create', { projectId: project.id, kind: 'worktree', name, agent: 'fake' });
  const id = (made.workspace || made).id;
  for (let i = 0; i < 100; i++) {
    const all = await api('GET', '/workspaces');
    if ((all.workspaces || all).find((w) => w.id === id)?.status === 'ready') return id;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${name} did not become ready`);
};
const a1 = await workspace(demo, 'Alpha one'), a2 = await workspace(demo, 'Alpha two');
const b1 = await workspace(beta, 'Beta one'), b2 = await workspace(beta, 'Beta two');
const second = (await api('POST', '/workspaces/terminal', { id: a2, agent: 'shell' })).session;
const member = { name: 'Lead', role: 'lead', agent: 'fake', lead: true };
const crew = await api('POST', '/crews/create', { name: 'Betas', projects: [beta.id], members: [member] });
const mission = await api('POST', '/crews/assign', { crew: crew.id, project: beta.id, title: 'A mission with a title that takes more than one line of a phone', body: 'x' });

// ---- the page ----
const tools = `const [wb, board, messages, home, editor, office, data, harness, insight, store, blocks] = await Promise.all(['workbench/index', 'orch/board', 'orch/messages',
    'orch/crews/home', 'orch/crews/editor', 'orch/crews/office', 'orch/crews/data', 'harness/index', 'insight/index', 'core/store', 'workspaces/actions'].map((m) => import('/js/' + m + '.js')));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (test) => { for (let i = 0; i < 100; i++) { const v = await test(); if (v) return v; await wait(100); } return null; };
  const call = (path, body) => fetch('/api' + path, { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const tabs = () => [...document.querySelectorAll('#topbar-tabs .tab')].map((t) => t.querySelector('.tab-name').textContent);
  const seen = (sel) => [...document.querySelectorAll(sel)].filter((el) => el.checkVisibility({ visibilityProperty: true }));
  const active = () => document.querySelector('#topbar-tabs .tab.active .tab-name')?.textContent;
  const go = async (key) => { wb.select(key); await wait(150); };`;
const step = (name, body) => ['--eval', `(async () => { ${tools}\n ${body} })().then((value) => ({ step: ${JSON.stringify(name)}, value }))`];
const id = JSON.stringify;
const [firstOfA2] = ((all) => (all.sessions || all).filter((x) => x.name.startsWith('gw-' + a2) && x.name !== second).map((x) => x.name))(await api('GET', '/sessions'));
const steps = [
  // Two panes, as a wide screen leaves them: a narrow one shows one strip.
  ...step('panes', `await until(() => store.session(${id(second)}) && store.data.loaded.workspaces);
    const group = (g, tab) => ({ id: g, kind: 'group', tabs: [tab], active: tab });
    localStorage.setItem('ghost.dev.layout.' + ${id(a2)}, JSON.stringify({ root: { id: 's1', kind: 'split', dir: 'row', ratio: 0.5, a: group('g1', 't1'), b: group('g2', 't2') }, focus: 'g1', max: null, mode: 'tiles', closed: [],
      tabs: { t1: { kind: 'terminal', session: ${id(firstOfA2)} }, t2: { kind: 'terminal', session: ${id(second)} } } }));
    await go(${id(a2)}); const before = tabs().length;
    document.querySelector('#topbar-tabs .tab.active .tab-more').click(); await wait(200);
    const other = seen('[role=menuitem]').find((x) => x.textContent.startsWith('Close other tabs')); other?.click(); await wait(200);
    return { before, offered: !!other, after: tabs().length };`),
  ...step('places', `await until(() => store.workspace(${id(b2)}) && store.data.loaded.projects);
    const out = {};
    const views = { board: () => board.openBoard(${id(beta.id)}), messages: () => messages.openMessages(${id(beta.id)}), checks: () => insight.openChecks(${id(beta.id)}, ${id(a1)}), harness: () => harness.openHarness(${id(beta.id)}) };
    for (const [name, open] of Object.entries(views)) {
      await go(${id(a1)}); const before = tabs().length; open(); await wait(200);
      out[name] = { at: wb.currentKey(), active: active() };
      await go(${id(a1)}); out[name].left = tabs().length - before;
    }
    await go(${id(a1)}); board.openBoard(${id(empty.id)}); await wait(150); out.none = wb.currentKey();
    await go(${id(a1)}); board.openBoard(${id(demo.id)}); await wait(150); out.own = wb.currentKey();
    await go('sessions'); board.openBoard(${id(beta.id)}); await wait(150); out.loose = wb.currentKey();
    return out;`),
  ...step('recent', `await go(${id(b1)}); await go(${id(b2)}); await go(${id(a2)});
    const last = wb.placeOf(${id(beta.id)}, 'orch:nowhere open');
    await go(${id(b1)}); await go(${id(a1)}); insight.openChecks(${id(beta.id)}); await wait(150);
    return { last, open: wb.currentKey() };`),
  ...step('once', `await data.loadCrews(); await data.loadMissions();
    await go(${id(a1)}); home.openCrews(); await wait(150); const first = seen('.cr-home').length;
    await go(${id(b1)}); home.openCrews(); await wait(150);
    return { first, now: seen('.cr-home').length, all: document.querySelectorAll('.cr-home').length };`),
  '--shot', out + '-home',
  ...step('draft', `await go(${id(a1)});
    const open = async () => { editor.openCrewEditor(${id(crew.id)}); return until(() => seen('.cr-editor #cr-name')[0]); };
    const shut = () => { const el = document.querySelector('#topbar-tabs .tab.active .tab-close'); el.click(); return wait(150); };
    const save = async () => { seen('.cr-editor button[type=submit]')[0].click(); await until(() => !document.querySelector('.cr-editor')); return data.crews.get(${id(crew.id)}); };
    await open(); await shut();
    await call('/crews/update', { id: ${id(crew.id)}, projects: [${id(beta.id)}, ${id(demo.id)}] });
    await until(() => data.crews.get(${id(crew.id)}).projects.length === 2);
    await open(); const untouched = await save();
    const name = await open(); name.value = 'Betas renamed'; name.dispatchEvent(new Event('input', { bubbles: true })); await shut();
    await call('/crews/update', { id: ${id(crew.id)}, description: 'Said meanwhile' });
    await until(() => data.crews.get(${id(crew.id)}).description);
    const again = await open(); const kept = again.value; const touched = await save();
    const blank = await open(); blank.value = ''; blank.dispatchEvent(new Event('input', { bubbles: true }));
    seen('.cr-editor button[type=submit]')[0].click(); await wait(100);
    const error = seen('.cr-editor .cr-error')[0]?.textContent;
    seen('.cr-editor .cr-actions .btn')[0].click(); await wait(150);
    return { projects: untouched.projects.length, kept, name: touched.name, description: touched.description, still: touched.projects.length, error, closed: !document.querySelector('.cr-editor') };`),
  ...step('filter', `await go(${id(a1)}); home.openCrews({ tab: 'missions', project: ${id(doomed.id)} }); await wait(150);
    const before = seen('.cr-mission').length;
    await call('/projects/remove', { id: ${id(doomed.id)} });
    await until(() => !store.project(${id(doomed.id)})); await wait(200);
    const row = seen('.cr-mission')[0]; const select = seen('.cr-filter')[0]?.options[0];
    data.missions.forEach((m) => data.upsertMission({ ...m })); await wait(200);
    const title = seen('.cr-mission-title')[0];
    return { before, after: seen('.cr-mission').length, sameRow: !!row && row.isConnected, sameOption: !!select && select.isConnected, cut: title ? title.scrollHeight - title.clientHeight : null };`),
  ...step('paused', `await call('/crews/update', { id: ${id(crew.id)}, paused: true }); await until(() => data.crews.get(${id(crew.id)}).paused);
    await home.assign({ crewId: ${id(crew.id)} }); const d = document.querySelector('dialog.cr-assign'); const ready = () => !d.querySelector('button[type=submit]').disabled;
    const before = ready(); d.querySelector('#cr-as-add').click(); await until(ready); const after = ready(); d.close(); return { before, after };`),
  ...step('office', `await go(${id(a1)}); await office.openOffice(${id(mission.id)}); await until(() => seen('.cr-card [data-act=term]')[0]);
    const at = wb.currentKey(); seen('.cr-card [data-act=term]')[0].click(); await wait(200);
    return { at, terminal: wb.activeSession() };`),
  // What a reload would find, with a view in front of a terminal that is not the first.
  ...step('behind', `await go(${id(a1)}); const made = await call('/workspaces/terminal', { id: ${id(a1)}, agent: 'shell' }); await until(() => store.session(made.session));
    const tab = await until(() => wb.terminalTabs().find((x) => x.session === made.session)); wb.activate(tab.id); insight.openOverview(); await wait(200);
    const said = seen('#topbar-tabs .tab.active .tab-close')[0]?.title || document.querySelector('#topbar-tabs .tab.active .tab-close').title;
    const back = (await import('/js/workbench/persist.js')).loadLayout(${id(a1)});
    return { title: said, active: back.tabs.get(back.root.active)?.session, want: made.session };`),
  ...step('archived', `await go(${id(b2)}); board.openBoard(${id(beta.id)}); await wait(150);
    blocks.archive(${id(b2)}); const ok = await until(() => seen('dialog .ask-actions .btn, dialog .form-actions .btn').at(-1)); ok?.click();
    await until(() => store.workspace(${id(b2)}).status === 'archived' && !store.sessionsOf(${id(b2)}).length); await wait(300);
    const banner = seen('.view-banner')[0]; const said = { text: banner?.textContent || '', button: !!banner?.querySelector('.btn') };
    return said;`),
  '--shot', out + '-archived',
  ...step('restored', `await call('/workspaces/restore', { id: ${id(b2)} }); await until(() => store.workspace(${id(b2)}).status === 'ready');
    const made = await call('/workspaces/terminal', { id: ${id(b2)}, agent: 'shell' }); await until(() => store.session(made.session));
    await go(${id(b2)}); const tab = wb.terminalTabs().find((x) => x.session === made.session); if (tab) wb.activate(tab.id); await wait(300);
    return { tab: !!tab, attached: !!tab && !!document.getElementById('content-' + tab.id), banner: seen('.view-banner').length };`),
  ...step('gone', `await call('/workspaces/delete', { id: ${id(mission.lead)}, force: true, deleteBranch: false }); await until(() => !store.workspace(${id(mission.lead)}));
    await go(${id(a1)}); await office.openOffice(${id(mission.id)}); await until(() => seen('.cr-card')[0]);
    const at = wb.currentKey(); const before = tabs().length; seen('.cr-card [data-act=term]')[0]?.click(); await wait(200);
    return { at, stayed: wb.currentKey(), more: tabs().length - before, toast: seen('.toast').map((x) => x.textContent) };`),
  // A notice about a mission: here that its lead is gone, which names no workspace to go to.
  ...step('notice', `await go(${id(a1)}); await until(() => store.data.notices.some((n) => n.code === 'mission.failed'));
    document.getElementById('inbox-button').click(); await wait(200);
    const items = seen('#inbox-pop .notice-main'); const item = items.find((x) => /failed/i.test(x.textContent)); item?.click(); await wait(400);
    return { found: !!item, office: seen('.cr-office').length };`),
];
const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', '390', '--timeout', '180000', '--allow', 'tty/ticket', ...steps], { encoding: 'utf8', maxBuffer: 1 << 26 });
if (run.status) { process.stdout.write(run.stdout.slice(-6000)); process.stderr.write(run.stderr); failures.push('the browser pass'); }
// The report has what each --eval gave.
const got = {};
const walk = (node) => { if (node && typeof node === 'object') { if (node.value?.step) got[node.value.step] = node.value.value; else Object.values(node).forEach(walk); } };
try { walk(JSON.parse(run.stdout)); } catch { failures.push('the browser report'); }
const { behind, notice, panes, places, recent, once, draft, filter, paused, office, archived, restored, gone } = got;
expect('"close other tabs" closes those of every pane of the strip', panes?.before === 2 && panes.offered && panes.after === 1, panes);
for (const view of ['board', 'messages', 'checks', 'harness']) {
  expect(`the ${view} view of another project opens in a workspace of that project`, [b1, b2, mission.lead].includes(places?.[view]?.at) && places[view].left === 0, places?.[view]);
}
expect('a project without workspaces has its board among the loose sessions', places?.none === 'sessions', places?.none);
expect('a view of the project on screen stays there', places?.own === a1, places?.own);
expect('from the loose sessions a view opens where the user is', places?.loose === 'sessions', places?.loose);
expect('of the workspaces of a project, the one looked at last', recent?.last === b2, recent);
expect('or the one where the view is open already', !!recent?.open && recent.open === places?.checks?.at, recent);
expect('the crews tab moves to where it is asked for', once?.first === 1 && once.now === 1 && once.all === 1, once);
expect('a draft nobody touched does not take back a project added meanwhile', draft?.projects === 2, draft);
expect('what the user changed in a draft stays, the rest follows the crew', draft?.kept === 'Betas renamed' && draft.name === 'Betas renamed' && draft.description === 'Said meanwhile' && draft.still === 2, draft);
expect('a missing name is asked for by its label', draft?.error === 'Name is required.', draft?.error);
expect('cancel closes the editor', draft?.closed === true, draft);
expect('a filter on a project that is removed lets go', filter?.before === 0 && filter.after === 1, filter);
expect('news of a mission does not replace the row under the finger, nor an open list', filter?.sameRow && filter.sameOption, filter);
expect('a long mission title is not cut after its first line', filter?.cut !== null && filter?.cut <= 1, filter);
expect('a paused crew can be set going from the dialog', paused?.before === false && paused.after === true, paused);
expect("a member's terminal opens from its card", office?.at === mission.lead && String(office.terminal).startsWith('gw-' + mission.lead), office);
expect('an archived workspace says so behind an open view, and can be restored', /archived/.test(archived?.text || '') && archived.button, archived);
expect('restored somewhere else, its terminals attach again', restored?.tab && restored.attached && restored.banner === 0, restored);
expect('the office of a mission whose lead is deleted stays in its project', [b1, b2].includes(gone?.at), gone);
expect('the card of a deleted workspace says so, and leads nowhere', gone?.stayed === gone?.at && gone.more === 0 && gone.toast.some((x) => /Deleted workspace/.test(x)), gone);
expect('a reload brings back the terminal a view was opened from', !!behind?.want && behind.active === behind.want, behind);
expect('closing a view does not speak of a session', behind?.title === 'Close tab', behind);
expect('the notice of a mission opens its office', notice?.found && notice.office === 1, notice);
console.log(failures.length ? `${failures.length} failed` : `clean; screenshots ${out}-NAME-390.png`);
process.exit(failures.length ? 1 : 0);
