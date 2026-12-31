// From nothing to a first session on one page: a folder, git, a shell, an agent, and "Start".
// It shows by itself in the desktop application until it was finished or there is a project
// (server/modules/setup.js); anywhere it opens from the palette and the home screen.
//
// Agents, PowerShell 7 and Git are installed by ghostdev, with their steps in their own row
// (settings/software-install.js). Signing in, and an installation the user runs by hand, are
// terminals: they need the workbench, so the page steps aside meanwhile, leaves a card to come
// back, and comes back by itself when they end well.
import { append, h, icon, iconButton } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { subscribe, refresh } from '../core/live.js';
import { isOwner } from '../core/role.js';
import { saveSetting } from '../core/settings.js';
import * as store from '../core/store.js';
import { addStrings, has, onLang, t } from '../i18n/index.js';
import { copyWithToast } from '../ui/clipboard.js';
import { anyDialogOpen, askDialog, createDialog, dialogShowing, openDialog } from '../ui/dialog.js';
import { serviceMark } from '../ui/service-mark.js';
import { fail, failTexts, sayError, toast } from '../ui/toast.js';
import { startSetup } from '../settings/agent-setup.js';
import { installSoftware, signInTo } from '../settings/software-install.js';
import { jobView } from '../settings/software-job.js';
import { itemOf, jobOf, rowOf, working } from '../settings/software-model.js';
import { loadSoftware, onSoftware, software } from '../settings/software-state.js';
import { startSignIn } from '../settings/accounts-flow.js';
import { causeText } from '../settings/setup-model.js';
import { onSetup } from '../settings/setup-state.js';
import { chooseAllowedFolder, showFolderError } from '../workspaces/folder-help.js';
import { createWorkspace } from '../workspaces/actions.js';
import * as wb from '../workbench/index.js';
import { agentRows, joinPath, pickAgent, pickFolder, recommended, shellOrder, shownRows, usable, warnings } from './model.js';
import strings from './i18n.js';

addStrings(strings);
failTexts.push((e) => {
  const key = String(e?.code || '').startsWith('setup.') ? 'su_e_' + e.code.slice(6) : '';
  return key && has(key) ? t(key, e.params || {}) : null;
});

const REPOS = 5;
const kept = { folder: null, other: null, name: null, agent: null, made: null, all: false }; // survives stepping aside
let page = null;    // the open dialog: { close(), load() }
let pending = null; // { kind: 'install'|'signin', id, name, since } while the page stands aside
let card = null;

const button = (text, onclick, { cls = '', id, ic, label } = {}) => h('button', { type: 'button', class: ('btn ' + cls).trim(), id, onclick, 'aria-label': label }, ic ? icon(ic) : null, h('span', { text }));

// ---- the card that leads back --------------------------------------------------------------

function dropCard() { card?.remove(); card = null; }
function drawCard() {
  dropCard();
  if (!pending) return;
  card = h('section', { class: 'su-card', id: 'setup-pending', role: 'region', 'aria-label': t('su_pending') },
    h('p', {}, h('strong', { text: t('su_pending') }), h('span', { text: t(pending.kind === 'install' ? 'su_pendingInstall' : 'su_pendingSignIn', { name: pending.name }) })),
    button(t('su_continue'), () => openSetup(), { cls: 'primary', id: 'setup-continue' }),
    iconButton('x', t('close'), () => { pending = null; dropCard(); }));
  document.body.append(card);
}
function stepAside(kind, row) {
  pending = { kind, id: row.id, name: row.name, since: Date.now() };
  kept.agent = row.id;
  page?.close();
  drawCard();
}
// Back by itself, but never over something else the user has opened meanwhile.
function comeBack() {
  if (!pending || page || anyDialogOpen()) return;
  openSetup();
}

// ---- the page ------------------------------------------------------------------------------

export function openSetup() {
  if (dialogShowing('setup-page')) return;
  pending = null;
  dropCard();
  const seen = { setup: null, repos: null, versions: {}, accounts: {} };
  let busy = false, asked = 0;
  const views = new Map();  // id -> the installation shown in its row
  const begun = new Set();  // what was asked for on this page: chosen once it is there

  const intro = h('header', { class: 'su-head' }, h('img', { src: 'ghost-mark.png', alt: '', width: 40, height: 40 }),
    h('div', {}, h('h1', { id: 'setup-title', text: t('su_title') }), h('p', { text: t('su_intro') })));
  const cards = h('div', { class: 'su-cards', 'aria-busy': 'true' }, h('p', { class: 'su-wait', role: 'status', text: t('su_loading') }));
  const said = h('p', { class: 'su-said', role: 'status' });
  const notes = h('ul', { class: 'su-notes' });
  const alert = h('div', { class: 'form-error folder-error', id: 'setup-alert', role: 'alert', hidden: true });
  const again = button(t('agentCheckAgain'), () => load(true), { id: 'setup-again', ic: 'refresh' });
  const skip = button(t('su_skip'), () => leave(), { id: 'setup-skip' });
  const start = h('button', { type: 'submit', class: 'btn primary', id: 'setup-start', text: t('su_start'), disabled: true });
  const form = h('form', { class: 'su-page', novalidate: true },
    h('div', { class: 'su-scroll' }, intro, cards, said),
    h('footer', { class: 'su-foot' }, notes, alert, h('div', { class: 'su-actions' }, again, h('span', { class: 'spacer' }), skip, start)));
  const dialog = createDialog('modal su-dialog', form);
  dialog.id = 'setup-page';
  dialog.dataset.sticky = '1';
  dialog.setAttribute('aria-labelledby', 'setup-title');

  // ---- cards ----

  const cardOf = (id, title, state, ...children) => h('section', { class: 'su-section', id: 'setup-' + id, 'data-state': state || null },
    h('div', { class: 'su-section-head' }, h('h2', { text: title }), state ? icon(state === 'ok' ? 'check' : 'info') : null), ...children);
  const choice = (group, value, checked, onpick, title, hint, ...extra) => {
    const input = h('input', { type: 'radio', name: 'su-' + group, value, checked, onchange: onpick });
    return h('div', { class: 'su-choice' + (checked ? ' is-on' : '') },
      h('label', {}, input, h('span', { class: 'su-choice-text' }, h('span', { class: 'su-choice-name' }, title), hint ? h('span', { class: 'su-choice-hint' }, hint) : null)), ...extra);
  };
  const getIt = (tool, name) => h('div', { class: 'su-get' },
    h('a', { class: 'btn', href: tool.page, target: '_blank', rel: 'noopener noreferrer' }, icon('link'), h('span', { text: t('su_get', { name }) })),
    tool.command ? h('div', { class: 'su-command' }, h('span', { class: 'field-hint', text: t('su_orCommand') }), h('code', { text: tool.command }), iconButton('copy', t('su_copy'), () => copyWithToast(tool.command))) : null);

  // ---- what ghostdev installs from here ----

  // The steps in the row of what is being installed; null when there is nothing to show.
  function jobOn(id, { name, manual = null } = {}) {
    const job = jobOf(software(), id);
    if (!job) { views.get(id)?.stop(); views.delete(id); return null; }
    if (!views.has(id)) {
      const agent = job.kind === 'agent';
      views.set(id, jobView(id, {
        manual,
        onSignIn: agent ? async () => { if (await signInTo(id)) stepAside('signin', { id, name }); } : null,
        onWay: agent ? async () => { if (await startSetup({ id, name }, job.action === 'install' ? 'install' : 'update')) stepAside('install', { id, name }); } : null,
      }));
    }
    return h('div', { class: 'su-job' }, views.get(id).el);
  }
  async function install(row, action = 'install') {
    const how = await installSoftware(row, action, { inline: true });
    if (how === 'terminal') stepAside('install', row);
    else if (how === 'signin') stepAside('signin', row);
    else if (how) { begun.add(row.id); draw(); }
  }
  // Install, update or nothing, for a tool of this computer; not while it is being done.
  function toolButton(item, primary) {
    const { action, newer } = rowOf(item);
    if (!action || working(jobOf(software(), item.id))) return null;
    return button(action === 'install' ? t('sw_getName', { name: item.name }) : t('sw_updateTo', { version: newer || item.latest || '' }), () => install(item, action === 'install' ? 'install' : 'update'),
      { cls: primary ? 'primary' : '', id: 'setup-get-' + item.id, label: t(action === 'install' ? 'sw_getName' : 'sw_updateName', { name: item.name, version: newer || '' }) });
  }
  const byHand = (tool, name) => () => h('details', { class: 'as-details' }, h('summary', { text: t('su_byHand') }), getIt(tool, name));

  function folderCard() {
    const { setup, repos } = seen;
    if (!repos) return cardOf('folder', t('su_folder'), null, h('p', { class: 'su-wait', role: 'status', text: t('su_searching') }));
    kept.folder = pickFolder(repos, kept.folder, setup.writable);
    const now = kept.folder;
    const pick = (next) => () => { kept.folder = next; draw(); };
    const first = repos.slice(0, REPOS);
    const chosen = repos.find((r) => now.kind === 'repo' && r.path === now.path);
    if (chosen && !first.includes(chosen)) first.push(chosen);
    const browse = button(t('su_choose'), async () => {
      browse.disabled = true;
      const found = await chooseAllowedFolder({ title: t('su_choose') }).finally(() => { browse.disabled = false; });
      if (!found?.allowed) return;
      kept.other = found.path;
      kept.folder = { kind: 'folder', path: found.path };
      draw();
    }, { id: 'setup-browse' });
    kept.name ??= t('su_newDefault');
    const name = h('input', { type: 'text', id: 'setup-name', maxlength: '60', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-label': t('su_newName'), value: kept.name });
    const where = h('span', { class: 'field-hint mono' });
    const sayWhere = () => { where.textContent = t('su_newPath', { path: joinPath(setup.folder, kept.name.trim() || '…', setup.platform) }); };
    name.addEventListener('input', () => { kept.name = name.value; alert.hidden = true; sayWhere(); });
    sayWhere();
    return cardOf('folder', t('su_folder'), 'ok', h('p', { class: 'field-hint', text: t('su_folderHint') }),
      h('div', { class: 'su-choices', role: 'radiogroup', 'aria-label': t('su_folder') },
        first.map((r) => choice('folder', r.path, now.kind === 'repo' && now.path === r.path, pick({ kind: 'repo', path: r.path }), r.name, h('bdi', { class: 'mono', text: r.path }))),
        choice('folder', '~folder', now.kind === 'folder', pick({ kind: 'folder', path: kept.other }), t('su_other'), kept.other ? h('bdi', { class: 'mono', text: kept.other }) : null, browse),
        setup.writable ? choice('folder', '~new', now.kind === 'new', pick({ kind: 'new', path: null }), t('su_new'), null, now.kind === 'new' ? h('div', { class: 'su-new' }, name, where) : null) : null),
      repos.length > first.length ? h('p', { class: 'field-hint', text: t('su_moreRepos', { n: repos.length - first.length }) }) : null);
  }

  function gitCard() {
    const { git } = seen.setup;
    const item = itemOf(software(), 'git');
    const job = jobOn('git', { name: 'Git', manual: git.page ? byHand(git, 'Git') : null });
    if (!git.ok) return cardOf('git', 'Git', 'warn', h('p', { text: t('su_gitMissing') }), item ? h('p', { class: 'field-hint', text: t('su_gitWhy') }) : getIt(git, 'Git'), item && !job ? toolButton(item, true) : null, job);
    return cardOf('git', 'Git', 'ok', h('p', { class: 'field-hint', text: [t('su_gitFound', { version: git.version }), ...ownership(item)].join('. ') }), item && toolButton(item), job);
  }

  // Who put it there and whether it is kept up to date, as sentences.
  const ownership = (item) => (!item?.available ? [] : [t('su_byWhom', { by: t('sw_b_' + (has('sw_b_' + item.by) ? item.by : 'other')) }).replace(/\.$/, ''), item.keep ? t('su_kept') : ''].filter(Boolean));

  function shellCard() {
    const { shell } = seen.setup;
    const item = itemOf(software(), 'pwsh');
    const missing = item && !item.available && !shell.shells.some((s) => s.id === 'pwsh');
    const job = jobOn('pwsh', { name: 'PowerShell 7', manual: shell.better ? byHand(shell.better, shell.better.name) : null });
    if (!shell.choosable || (shell.shells.length < 2 && !shell.better)) return null;
    const best = recommended(shell.shells);
    const pick = (id) => async () => {
      try { seen.setup = await post('setup', { shell: id }); } catch (e) { fail(e); }
      draw();
    };
    const chip = (text, cls = '') => h('span', { class: ('chip ' + cls).trim(), text });
    const hint = (s) => [has('su_sh_' + s.id) ? t('su_sh_' + s.id) : '', s.by === 'windows' ? t('sw_b_windows') : s.id === 'pwsh' ? ownership(item).join('. ') : ''].filter(Boolean).join(' ');
    return cardOf('shell', t('su_shell'), 'ok', h('p', { class: 'field-hint', text: t('su_shellHint') }),
      h('div', { class: 'su-choices', role: 'radiogroup', 'aria-label': t('su_shell') },
        missing ? h('div', { class: 'su-choice is-absent', 'data-shell': 'pwsh' }, h('div', { class: 'su-choice-text' }, h('span', { class: 'su-choice-name' }, h('span', { text: item.name }), chip(t('su_recommended'))), h('span', { class: 'su-choice-hint', text: t('su_betterShell') })), toolButton(item), job) : null,
        shellOrder(shell.shells).map((s) => choice('shell', s.id, s.id === shell.default, pick(s.id),
          [h('span', { text: s.name }), s.version ? chip(s.version) : null, s.id === best && !missing ? chip(t('su_recommended')) : null], hint(s) || null, s.id === 'pwsh' && item ? toolButton(item) : null, s.id === 'pwsh' ? job : null))),
      shell.better && !item ? h('div', { class: 'su-better' }, h('p', { class: 'field-hint', text: t('su_betterShell') }), getIt(shell.better, shell.better.name)) : null);
  }

  const rows = () => agentRows(store.data.agents, seen.versions, seen.accounts, (id) => !!itemOf(software(), id));

  function agentCard() {
    const all = rows();
    const now = kept.agent = pickAgent(all, kept.agent);
    const first = shownRows(all, kept.all);
    const shown = all.filter((r) => first.includes(r) || jobOf(software(), r.id));
    const pick = (id) => () => { kept.agent = id; draw(); };
    const get_ = (row, action) => (working(jobOf(software(), row.id)) ? null : button(t(action === 'update' ? 'su_repair' : 'su_install'), () => install(row, action), { cls: all.some(usable) ? '' : 'primary', label: t(action === 'update' ? 'as_repairName' : 'agentInstallName', { name: row.name }) }));
    const signIn = (row) => button(t('acc_signIn'), async () => {
      if (await startSignIn(seen.accounts[row.id])) stepAside('signin', row);
    }, { label: t('acc_signInTo', { name: row.name }) });
    const draws = (row) => {
      const title = [serviceMark(row.id, row.name, 'bar'), h('span', { text: row.name }), row.version ? h('span', { class: 'chip', text: row.version }) : null];
      const why = row.problem ? causeText(row.problem.code, row.problem.params, has) : null;
      const hint = why ? `${t('su_broken')}. ${t(why.key, why.vars)}` : t('su_' + row.state);
      const action = row.state === 'absent' ? get_(row, 'install') : row.state === 'broken' ? get_(row, 'update')
        : ['out', 'unknown'].includes(row.state) && seen.accounts[row.id]?.signin ? signIn(row) : null;
      const job = jobOn(row.id, row);
      if (usable(row)) return choice('agent', row.id, row.id === now, pick(row.id), title, hint, action, job);
      return h('div', { class: 'su-choice is-absent', 'data-agent': row.id }, h('div', { class: 'su-choice-text' }, h('span', { class: 'su-choice-name' }, title), h('span', { class: 'su-choice-hint', text: hint })), action, job);
    };
    return cardOf('agents', t('su_agent'), all.some(usable) ? 'ok' : 'warn', h('p', { class: 'field-hint', text: t('su_agentHint') }),
      h('div', { class: 'su-choices', role: 'radiogroup', 'aria-label': t('su_agent') }, shown.map(draws),
        choice('agent', 'shell', now === 'shell', pick('shell'), [icon('terminal'), h('span', { text: t('su_justTerminal') })], t('su_justTerminalHint'))),
      shown.length < all.length ? h('button', { type: 'button', class: 'linklike', id: 'setup-all', text: t('su_all'), onclick: () => { kept.all = true; draw(); } }) : null);
  }

  // Drawn whole each time; what had the focus gets it back.
  function draw() {
    if (!seen.setup) return;
    const at = document.activeElement;
    const back = cards.contains(at) ? (at.dataset.act ? `.sw-job[data-software="${at.closest('.sw-job').dataset.software}"] [data-act]` : at.id ? '#' + at.id : at.name ? `[name="${at.name}"]:checked` : null) : null;
    const typed = at?.id === 'setup-name' ? at.selectionStart : null;
    cards.setAttribute('aria-busy', String(!seen.repos));
    cards.replaceChildren();
    append(cards, [folderCard(), agentCard(), gitCard(), shellCard(),
      seen.setup.unsigned ? h('details', { class: 'su-unsigned' }, h('summary', { text: t('su_unsigned') }), h('p', { text: t('su_unsignedText') })) : null].filter(Boolean));
    const target = back && cards.querySelector(back);
    target?.focus({ preventScroll: true });
    if (typed !== null) target?.setSelectionRange(typed, typed);
    notes.replaceChildren(...warnings({ git: seen.setup.git, agent: kept.agent }, rows()).map((key) => h('li', {}, icon('info'), h('span', { text: t(key) }))));
    start.disabled = busy || !seen.repos;
  }

  // ---- data ----

  // Each part shows as soon as it is known; only without /setup there is nothing to show.
  async function load(refreshed = false, quiet = false) {
    const mine = ++asked;
    const fresh = refreshed ? { refresh: 1 } : undefined;
    const part = (promise, take) => promise.then((value) => { if (mine === asked && dialog.isConnected) { take(value); draw(); } });
    again.disabled = true;
    const first = part(get('setup', fresh, { timeout: 20000 }), (v) => { seen.setup = v; });
    await Promise.allSettled([
      first.catch((e) => { if (!seen.setup) cards.replaceChildren(h('p', { class: 'form-error', role: 'alert', text: t('su_failed', { error: sayError(e) }) })); else fail(e); }),
      part(get('projects/discover', null, { timeout: 30000 }), (v) => { seen.repos = v; }).catch(() => { seen.repos = seen.repos || []; draw(); }),
      part(get('agents/versions', fresh, { timeout: 30000 }), (v) => { seen.versions = Object.fromEntries(v.agents.map((a) => [a.id, a])); }).catch(() => {}),
      part(get('accounts', fresh, { timeout: 30000 }), (v) => { seen.accounts = Object.fromEntries(v.agents.map((a) => [a.id, a])); }).catch(() => {}),
      part(get('agents'), (v) => store.setAgents(v)).catch(() => {}),
      loadSoftware({ refresh: refreshed && !quiet }).then(() => draw()),
    ]);
    if (mine !== asked) return;
    again.disabled = false;
    if (refreshed && !quiet) said.textContent = t('su_checked');
  }

  // ---- leaving ----

  async function leave() {
    post('setup', { done: true }).catch(() => {}); // asked again next time, no more
    dialog.close();
    toast(t('su_later'));
  }

  const problem = (e, actions = {}) => showFolderError(alert, e, actions);
  const sayPlain = (key, field) => { alert.replaceChildren(h('p', { text: t(key) })); alert.hidden = false; field?.focus(); };

  // The project for a folder, made if need be; null for a folder without git.
  async function projectOf(path, { init = false } = {}) {
    try {
      const project = await post(init ? 'projects/init' : 'projects/add', { path }, { timeout: 30000 });
      store.upsertProject(project);
      refresh('projects');
      return project;
    } catch (e) {
      if (e.code === 'project.exists') return store.project(e.id) || { id: e.id };
      throw e;
    }
  }

  async function openIn(project, path) {
    const params = { agent: kept.agent, permission: 'manual' };
    const name = String(project?.name || path || '').split(/[\\/]/).filter(Boolean).pop() || 'ghostdev';
    const result = await createWorkspace(project ? { ...params, projectId: project.id, name, kind: 'main' } : { ...params, projectId: null, name, path });
    const open = result.ok ? result.workspace.id : result.error?.id && store.workspace(result.error.id)?.id;
    if (!open) throw result.error;
    if (project) saveSetting('lastProject', project.id);
    saveSetting('lastAgent', kept.agent);
    await post('setup', { done: true }).catch(() => {});
    dialog.addEventListener('close', () => wb.select(open), { once: true });
    dialog.close();
  }

  async function working(task, actions) {
    alert.hidden = true;
    busy = true;
    start.disabled = skip.disabled = true;
    start.textContent = t('su_starting');
    try { await task(); } catch (e) { problem(e, actions); }
    busy = false;
    start.textContent = t('su_start');
    start.disabled = skip.disabled = false;
  }

  function go() {
    const { kind, path } = kept.folder;
    const git = seen.setup.git.ok;
    if (kind === 'new') {
      const name = kept.name.trim();
      if (!name) { sayPlain('su_needName', cards.querySelector('#setup-name')); return; }
      working(async () => {
        // Made by an earlier try that failed later on: it is used, not refused.
        if (kept.made?.name !== name) kept.made = { name, path: (await post('setup/folder', { name })).path };
        await openIn(git ? await projectOf(kept.made.path, { init: true }) : null, kept.made.path);
      });
      return;
    }
    if (!path) { sayPlain('su_needFolder', cards.querySelector('#setup-browse')); return; }
    const plain = () => working(() => openIn(null, path));
    if (!git) { plain(); return; }
    const add = (at, options) => working(async () => openIn(await projectOf(at, options), at), {
      retry: () => add(at, options),
      useRoot: (root) => add(root),
      openFolder: plain,
      makeRepo: async (there) => {
        if (await askDialog({ title: t('root_initTitle'), body: t('root_initBody'), command: 'git -C ' + there + ' init --quiet', okLabel: t('root_initRun') })) add(there, { init: true });
      },
    });
    add(path);
  }

  form.addEventListener('submit', (e) => { e.preventDefault(); if (!busy && seen.repos) go(); });
  // Something was installed in another window (git, a shell): looked at again on the way back.
  const onFocus = () => { if (!busy && seen.setup && !software()?.jobs.some(working) && (!seen.setup.git.ok || seen.setup.shell.better)) load(true); };
  window.addEventListener('focus', onFocus);
  // An installation moves by itself in its row; the page is drawn again when one begins or ends,
  // and looks at the computer again for what it put there.
  let seenJobs = '';
  const ended = new Set((software()?.jobs || []).filter((j) => !working(j)).map((j) => j.key));
  const offSoftware = onSoftware(async (state) => {
    const now = JSON.stringify([state.jobs.map((j) => [j.key, working(j)]), state.items.map((i) => [i.id, i.version, i.latest, i.keep])]);
    if (now === seenJobs) return;
    seenJobs = now;
    const fresh = state.jobs.filter((j) => j.state === 'done' && !ended.has(j.key));
    for (const j of fresh) { ended.add(j.key); if (j.kind === 'agent' && begun.has(j.id)) kept.agent = j.id; }
    draw();
    if (!fresh.length) return;
    await load(true, true);
    const shell = seen.setup?.shell;
    if (fresh.some((j) => j.id === 'pwsh' && j.action === 'install' && begun.has('pwsh')) && shell?.choosable && !shell.fixed && shell.shells.some((s) => s.id === 'pwsh')) {
      try { seen.setup = await post('setup', { shell: 'pwsh' }); } catch (e) { fail(e); }
      draw();
    }
  });
  const offLang = onLang(() => { const open = dialog.open; dialog.close(); if (open) setTimeout(openSetup, 50); });
  dialog.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
  dialog.addEventListener('close', () => { window.removeEventListener('focus', onFocus); offLang(); offSoftware(); for (const view of views.values()) view.stop(); if (page === self) page = null; });
  const self = { close: () => dialog.close(), load };
  page = self;
  openDialog(dialog);
  start.focus({ preventScroll: true });
  load();
}

export async function initSetup() {
  if (!isOwner()) return;
  onSetup(({ runs }) => {
    if (pending?.kind === 'install' && runs.some((r) => r.agent === pending.id && r.state === 'ok' && r.endedAt >= pending.since - 1000)) comeBack();
  });
  subscribe('accounts', (e) => { if (pending?.kind === 'signin' && e?.agent === pending.id && e.state === 'done') comeBack(); });
  onLang(drawCard);
  if (!window.ghostdevShell) return;
  const state = await get('setup', null, { timeout: 20000 }).catch(() => null);
  if (state?.show && !anyDialogOpen()) openSetup();
}
