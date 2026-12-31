// Source control panel: branch header, uncommitted changes, comparison with the base branch,
// history, review notes, commit area and pull request, plus the diff (inline when the panel is
// wide, as a tab in the pane area otherwise, full screen on narrow devices).
//
// Uses the Panel API: ctx.workspace, ctx.project, ctx.t, ctx.api (get, post, url), ctx.events,
// ctx.ui (toast, confirm, menu), ctx.openTab, ctx.sendToAgent, ctx.settings and, when the shell
// provides it, ctx.openFile.

import { copyText, h, icon, iconButton, isShown, relativeTime, setLabel } from '../diff/dom.js';
import { createFileList } from '../diff/list.js';
import { createDiffView } from '../diff/view.js';
import { createCommitBox, failureBlock } from '../diff/commit.js';
import { createHistory } from '../diff/history.js';
import { createPrRow } from '../diff/pr.js';
import { createPrView } from '../diff/prview.js';
import { recoveryHandlers } from '../diff/recover.js';
import { errorText, existingStore, storeFor } from '../diff/store.js';
import { conflictRegions } from '../diff/model.js';
import { summarize } from '../diff/state.js';
import { baseName, compareEntries, dirKey, fileKey, groupKey, visibleRows } from '../diff/tree.js';
import { createArt } from '../fx/art.js';
import { prTabSummary } from '../forge/model.js';
import { notRepoKey } from '../diff/failures.js';
import strings from './changes.i18n.js';

let pendingView = null; // { wsId, view } requested before the panel mounted

export function requestChangesView(wsId, view) {
  pendingView = { wsId, view };
  const s = wsId ? existingStore(wsId) : null;
  if (s) {
    s.state.view = view;
    s.emit('view', view);
  }
}

const MOBILE = '(max-width: 799px), (pointer: coarse) and (max-width: 999px)';
const SPLIT_WIDTH = 720;
const lang = () => document.documentElement.lang || undefined;

const tr = (ctx, key, vars = {}) => ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
const shortRef = (ref) => String(ref || '').replace(/^refs\/(?:heads|remotes)\//, '').replace(/^origin\//, '');
const pathsOf = (entries) => [...new Set(entries.flatMap((e) => (e.origPath && e.origPath !== e.path ? [e.path, e.origPath] : [e.path])))];
const quote = (path) => (/[^\w./@+-]/.test(path) ? "'" + path.replace(/'/g, "'\\''") + "'" : path);

// Diff tabs are independent of the panel: they keep working when it is closed.
function diffTab(container, store, options) {
  const view = createDiffView(container, store, {
    ...options,
    onPopOut: options.follow ? (target) => openPinned(store, target) : null,
    isMobile: () => window.matchMedia(MOBILE).matches,
  });
  return {
    view,
    handle: {
      destroy() {
        view.destroy();
      },
    },
  };
}

function openPinned(store, target) {
  store.ctx.openTab({
    type: 'diff',
    id: 'diff:' + store.id + ':' + target.scope + ':' + target.path,
    title: baseName(target.path),
    icon: 'i-git',
    mount: (container) => diffTab(container, store, { follow: false, target }).handle,
  });
}

function emptyView(root, message) {
  root.replaceChildren(h('div', { class: 'ch ch-empty-panel' }, h('p', { class: 'muted pad', text: message })));
  return { update() {}, destroy() {} };
}

function createPanelView(root, ctx) {
  const store = storeFor(ctx);
  const t = (key, vars) => tr(store.ctx, key, vars);
  let dead = false;
  let layout = null;
  let step = 'list';
  let inline = null;
  let tabView = null;
  let focusTabView = false;
  let fileLimit = 2000;

  // ---- header ----
  const branchName = h('span', { class: 'ch-branch-name' });
  const branch = h('button', { type: 'button', class: 'ch-branch', onclick: () => branchMenu() }, icon('branch'), branchName, icon('down', 'ch-caret-icon'));
  const upstream = h('span', { class: 'ch-upstream' });
  const fetched = h('span', { class: 'ch-fetched muted' });
  const fetchButton = iconButton('refresh', t('git_fetch'), () => fetchNow(), 'ch-fetch');

  const tabs = [['changes', 'git_viewChanges'], ['compare', 'git_viewCompare'], ['history', 'git_viewHistory'], ['pr', 'git_prTab']].map(([id]) => {
    const label = h('span', { class: 'ch-tab-label' });
    const counter = h('span', { class: 'ch-count', hidden: true });
    const button = h('button', { type: 'button', role: 'tab', class: 'ch-seg-btn', id: 'ch-tab-' + store.id + '-' + id, 'data-view': id, hidden: id === 'pr', onclick: () => show(id) }, label, counter);
    return { id, button, label, counter };
  });
  const tabBar = h('div', { class: 'ch-seg ch-tabs', role: 'tablist', 'aria-label': t('git_views') }, ...tabs.map((x) => x.button));
  tabBar.addEventListener('keydown', (e) => {
    const step_ = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step_) return;
    e.preventDefault();
    const usable = tabs.filter((x) => !x.button.disabled && !x.button.hidden);
    const at = usable.findIndex((x) => x.id === store.state.view);
    const next = usable[(at + step_ + usable.length) % usable.length];
    if (!next) return;
    show(next.id);
    next.button.focus();
  });

  const head = h('header', { class: 'ch-head' },
    h('div', { class: 'ch-head-row' }, branch, upstream, h('span', { class: 'spacer' }), fetched, fetchButton),
    tabBar);
  const banner = h('div', { class: 'ch-banner', role: 'status', hidden: true });
  const notice = h('div', { class: 'ch-notice', hidden: true });

  // ---- lists ----
  const filter = h('input', { type: 'search', class: 'ch-filter', placeholder: t('git_filter'), 'aria-label': t('git_filter'), value: store.state.filter });
  filter.addEventListener('input', () => {
    store.state.filter = filter.value;
    renderLists();
  });
  filter.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (filter.value) { filter.value = ''; store.state.filter = ''; renderLists(); }
      else activeList()?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
      e.preventDefault();
      activeList()?.focus();
    }
  });
  const modeButton = iconButton('tree', t('git_asList'), () => store.prefs.set('mode', store.prefs.get('mode') === 'tree' ? 'flat' : 'tree'));
  const collapseButton = iconButton('collapse', t('git_collapseAll'), () => collapseAll());
  const toolbar = h('div', { class: 'ch-toolbar' }, filter, modeButton, collapseButton);

  const listOptions = (compare) => ({
    t: (key, vars) => store.ctx.t(key, vars),
    label: t(compare ? 'git_compareFiles' : 'git_changedFiles'),
    onSelect: (row) => {
      const target = store.targetFor(row.entry);
      store.setCurrent(target);
    },
    onOpen: (row, how) => open(store.targetFor(row.entry), how),
    onAction: (act, entries, row) => runAction(act, entries, row),
    onMenu: (row, entries, x, y) => rowMenu(row, entries, x, y),
    onToggle: (key, isOpen) => { store.setCollapsed(key, !isOpen); renderLists(); },
  });
  const changesList = createFileList(listOptions(false));
  const compareList = createFileList(listOptions(true));

  const changesState = h('div', { class: 'ch-state', hidden: true });
  const truncated = h('p', { class: 'ch-truncated muted', hidden: true });
  const changesView = h('div', { class: 'ch-view ch-view-changes', role: 'tabpanel' }, changesList.el, truncated, changesState);
  const compareSummary = h('p', { class: 'ch-summary', hidden: true });
  const compareState = h('div', { class: 'ch-state', hidden: true });
  const compareView = h('div', { class: 'ch-view ch-view-compare', role: 'tabpanel', hidden: true }, compareSummary, compareList.el, compareState);
  const history = createHistory(store, {
    lang,
    onOpenFile: (target, how) => open(target, how),
    onSelectFile: (target) => store.setCurrent(target),
  });
  const historyView = h('div', { class: 'ch-view ch-view-history', role: 'tabpanel', hidden: true }, history.el);

  // ---- notes, commit, pull request ----
  const notesBar = h('div', { class: 'ch-notes', hidden: true });
  const commitBox = createCommitBox(store);
  const prRow = createPrRow(store, { onOpenView: () => show('pr') });
  const prView = createPrView(store, {
    onCreatePr: () => prRow.openCreateDialog(),
    onOpenConflicts: () => reveal('conflicts'),
    onOpenDiffLine: async (path) => {
      show('compare');
      await store.loadCompare();
      const target = store.findTarget('base', path) || { scope: 'base', path, kind: 'modified' };
      open(target, {});
    },
  });
  const prPanelView = h('div', { class: 'ch-view ch-view-pr', role: 'tabpanel', hidden: true }, prView.el);
  const footer = h('div', { class: 'ch-footer' }, commitBox.el, prRow.el);

  const main = h('div', { class: 'ch-main' }, head, banner, notice, toolbar, changesView, compareView, historyView, prPanelView, notesBar, footer);
  const detail = h('div', { class: 'ch-detail', hidden: true });
  const panel = h('div', { class: 'ch' }, main, detail);
  root.replaceChildren(panel);

  // ---- layout ----
  const mobileQuery = window.matchMedia(MOBILE);
  function chooseLayout() {
    if (dead) return;
    const next = mobileQuery.matches ? 'mobile' : root.clientWidth >= SPLIT_WIDTH ? 'split' : 'list';
    if (next === layout) return;
    layout = next;
    panel.dataset.layout = next;
    step = 'list';
    if (next !== 'split' && inline) { inline.destroy(); inline = null; }
    if (next === 'split') mountInline();
    applyStep();
  }
  const resizeObserver = new ResizeObserver(() => chooseLayout());
  resizeObserver.observe(root);
  mobileQuery.addEventListener('change', chooseLayout);

  function mountInline() {
    if (inline) return;
    inline = createDiffView(detail, store, {
      follow: true,
      onBack: layout === 'mobile' ? () => showStep('list') : null,
      onPopOut: layout === 'split' ? (target) => openPinned(store, target) : null,
      isMobile: () => mobileQuery.matches,
    });
  }

  function applyStep() {
    const diffStep = layout === 'mobile' && step === 'diff';
    main.hidden = diffStep;
    detail.hidden = !(layout === 'split' || diffStep);
  }

  function showStep(next) {
    if (next === 'diff') {
      mountInline();
      step = 'diff';
      applyStep();
      inline.focus();
      return;
    }
    step = 'list';
    applyStep();
    if (inline) { inline.destroy(); inline = null; }
    const current = store.state.current;
    const list = activeList();
    if (current && list) {
      const key = keyFor(current);
      list.setCurrent(key, { scroll: true });
      list.focusRow(key);
    }
  }

  function open(target, how = {}) {
    if (how.pinned && layout !== 'mobile') { openPinned(store, target); return; }
    store.setCurrent(target);
    if (layout === 'mobile') {
      showStep('diff');
    } else if (layout === 'split') {
      mountInline();
      if (how.keyboard) inline.focus();
    } else {
      focusTabView = !!how.keyboard;
      store.ctx.openTab({
        type: 'diff',
        id: 'diff:' + store.id,
        title: t('git_diffTab', { name: store.workspace.name || shortRef(store.state.status?.branch) }),
        icon: 'i-git',
        mount: (container) => {
          const tab = diffTab(container, store, { follow: true });
          tabView = tab.view;
          if (focusTabView) requestAnimationFrame(() => tab.view.focus());
          return tab.handle;
        },
      });
      if (how.keyboard && tabView?.el.isConnected) requestAnimationFrame(() => tabView.focus());
    }
  }

  const keyFor = (target) => {
    const group = { staged: 'staged', unstaged: 'changes', untracked: 'untracked', conflict: 'conflicts' }[target.scope];
    return fileKey(group || 'compare', target.path);
  };
  const activeList = () => (store.state.view === 'compare' ? compareList : store.state.view === 'changes' ? changesList : null);

  // ---- views ----
  function show(view) {
    store.state.view = view;
    for (const tab of tabs) {
      const selected = tab.id === view;
      tab.button.setAttribute('aria-selected', String(selected));
      tab.button.tabIndex = selected ? 0 : -1;
    }
    changesView.hidden = view !== 'changes';
    compareView.hidden = view !== 'compare';
    historyView.hidden = view !== 'history';
    prPanelView.hidden = view !== 'pr';
    changesView.setAttribute('aria-labelledby', tabs[0].button.id);
    compareView.setAttribute('aria-labelledby', tabs[1].button.id);
    historyView.setAttribute('aria-labelledby', tabs[2].button.id);
    prPanelView.setAttribute('aria-labelledby', tabs[3].button.id);
    footer.hidden = view !== 'changes';
    if (view === 'compare') store.loadCompare();
    if (view === 'history') history.activate();
    if (view === 'pr') prView.activate();
    else prView.deactivate();
    renderLists();
    update();
  }

  // ---- rendering ----
  function updateHead() {
    const s = store.state.status;
    const name = s ? s.branch || t('git_detached') : store.workspace.branch || '';
    branchName.textContent = name;
    setLabel(branch, t('git_branchMenu', { branch: name }));
    upstream.replaceChildren();
    if (s?.upstream) {
      if (s.ahead) upstream.append(h('span', { class: 'ch-ahead', title: t(s.ahead === 1 ? 'git_upAhead1' : 'git_upAhead', { n: s.ahead }) }, icon('arrowUp'), String(s.ahead)));
      if (s.behind) upstream.append(h('span', { class: 'ch-behind', title: t(s.behind === 1 ? 'git_upBehind1' : 'git_upBehind', { n: s.behind }) }, icon('arrowDown'), String(s.behind)));
      upstream.title = s.upstream;
      upstream.setAttribute('aria-label', [s.ahead && t(s.ahead === 1 ? 'git_upAhead1' : 'git_upAhead', { n: s.ahead }), s.behind && t(s.behind === 1 ? 'git_upBehind1' : 'git_upBehind', { n: s.behind })].filter(Boolean).join(', ') || t('git_upToDate', { upstream: s.upstream }));
    } else if (s?.branch) {
      upstream.append(h('span', { class: 'chip', text: t('git_noUpstream') }));
      upstream.title = '';
    }
    const prViewActive = store.state.view === 'pr';
    const busy = store.state.busy === 'fetch' || (prViewActive && store.state.prLoading);
    fetched.textContent = store.state.busy === 'fetch' ? t('git_fetching') : store.state.fetchedAt ? relativeTime(store.state.fetchedAt, lang()) : '';
    fetched.title = store.state.fetchedAt ? t('git_fetched', { time: new Date(store.state.fetchedAt).toLocaleString(lang()) }) : t('git_neverFetched');
    fetchButton.disabled = !!store.state.busy || (prViewActive && store.state.prLoading);
    fetchButton.classList.toggle('ch-spin', busy);
    setLabel(fetchButton, prViewActive ? t('git_refresh') : t('git_fetch') + (store.state.fetchedAt ? ' · ' + t('git_fetched', { time: relativeTime(store.state.fetchedAt, lang()) }) : ''));

    const n = s?.files?.length || 0;
    const base = store.baseRef();
    const compareCount = store.state.compare?.files?.length;
    for (const tab of tabs) {
      if (tab.id === 'changes') tab.label.textContent = t('git_viewChanges');
      if (tab.id === 'compare') {
        tab.label.textContent = t('git_viewCompare', { base: shortRef(base) || '—' });
        tab.button.disabled = !base;
        tab.button.title = base ? t('git_compareHint', { base }) : t('git_noBase');
      }
      if (tab.id === 'history') tab.label.textContent = t('git_viewHistory');
      if (tab.id === 'pr') {
        const forge = store.state.forge;
        const hasForge = !!forge?.provider;
        tab.button.hidden = !hasForge;
        const pr = store.state.pr;
        if (pr) {
          const summary = prTabSummary(pr);
          const markGlyph = summary?.mark === 'fail' ? '✕ ' : summary?.mark === 'pending' ? '◌ ' : summary?.mark === 'pass' ? '✓ ' : '';
          tab.label.textContent = markGlyph + '#' + pr.number;
          tab.button.dataset.mark = summary?.mark || 'open';
          const statusWord = summary ? t(summary.key, summary.vars) : t('git_prOpen');
          tab.button.setAttribute('aria-label', t('git_prTabLabel', { n: pr.number, status: statusWord }));
        } else {
          tab.label.textContent = t('git_prTab');
          delete tab.button.dataset.mark;
          tab.button.removeAttribute('aria-label');
        }
      }
      const value = tab.id === 'changes' ? n : tab.id === 'compare' ? compareCount : 0;
      tab.counter.hidden = !value;
      tab.counter.textContent = value ? String(value) : '';
    }
    if (store.state.view === 'pr' && tabs[3].button.hidden && store.state.forge) show('changes');
  }

  // These are redrawn on every refresh, so they only touch what changed: a rebuilt button
  // loses the focus and swallows a click that straddles the refresh.
  const opTitle = h('strong');
  const opText = h('span');
  const abortButton = h('button', { type: 'button', class: 'btn', text: t('git_abort'), onclick: () => abortOperation() });
  const continueButton = h('button', { type: 'button', class: 'btn', text: t('git_continue'), onclick: () => store.actions.continue() });
  banner.append(h('p', {}, opTitle, opText), h('span', { class: 'ch-banner-actions' }, abortButton, continueButton));

  function updateBanner() {
    const s = store.state.status;
    const operation = s?.operation;
    banner.hidden = !operation;
    if (!operation) return;
    const left = summarize(s).conflicted;
    const key = { merge: 'git_opMerge', rebase: 'git_opRebase', 'cherry-pick': 'git_opCherry', revert: 'git_opRevert' }[operation];
    const busy = !!store.state.busy;
    const title = t(key);
    const text = left ? t(left === 1 ? 'git_conflictsLeft1' : 'git_conflictsLeft', { n: left }) : t('git_ready');
    // A live region: rewriting the same words would have them read out again.
    if (opTitle.textContent !== title) opTitle.textContent = title;
    if (opText.textContent !== text) opText.textContent = text;
    abortButton.disabled = busy;
    continueButton.disabled = busy || left > 0;
    continueButton.title = left > 0 ? t('git_conflictsFirst') : '';
  }

  let noticed = null;
  function updateNotice() {
    const f = store.state.failure;
    const mine = f && ['fetch', 'update', 'abort', 'continue'].includes(f.action) ? f : null;
    notice.hidden = !mine;
    if (mine === noticed) return;
    noticed = mine;
    if (!mine) { notice.replaceChildren(); return; }
    notice.replaceChildren(failureBlock(t, mine, { handlers: recoveryHandlers(store), onDismiss: () => { store.state.failure = null; updateNotice(); } }));
  }

  function stateBlock(box, message, actions = [], { error = false, art = '' } = {}) {
    const sig = JSON.stringify([message, error, art, actions.map((a) => a.textContent)]);
    box.hidden = false;
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    const illustration = art ? createArt(art, 'fx-art is-compact is-alive') : null;
    box.replaceChildren(...(illustration ? [illustration] : []),
      h('p', { class: error ? 'ch-failure-text' : 'muted', role: error ? 'alert' : 'status', text: message }), ...actions);
  }

  function renderChanges() {
    const s = store.state.status;
    const error = store.state.error;
    if (!s) {
      changesList.el.hidden = true;
      if (error) {
        const notRepo = !!error.flags.notGit;
        stateBlock(changesState, notRepo ? t(notRepoKey(error.flags), { repository: error.flags.insideRepo || '' }) : error.message,
          [h('button', { type: 'button', class: 'btn', text: t('git_retry'), onclick: () => store.refresh() })], { error: !notRepo });
      } else stateBlock(changesState, t('git_loading'));
      return;
    }
    const groups = store.groups();
    const rows = visibleRows(groups, { mode: store.prefs.get('mode'), collapsed: store.state.collapsed, filter: store.state.filter, limit: fileLimit });
    changesList.el.hidden = !rows.length;
    const current = store.state.current;
    changesList.render(rows, { current: current && ['staged', 'unstaged', 'untracked', 'conflict'].includes(current.scope) ? keyFor(current) : null });
    truncated.hidden = !s.truncated;
    truncated.textContent = s.truncated ? t('git_truncated') : '';
    if (rows.length) { changesState.hidden = true; return; }
    if (s.files?.length) { stateBlock(changesState, t('git_noMatches'), [], { art: 'search-empty' }); return; }
    const base = store.baseRef();
    const compare = base && s.branch !== shortRef(base)
      ? h('button', { type: 'button', class: 'btn', text: t('git_compareAction', { base: shortRef(base) }), onclick: () => show('compare') })
      : null;
    stateBlock(changesState, t('git_clean'), compare ? [compare] : [], { art: 'changes-empty' });
  }

  function renderCompare() {
    const data = store.state.compare;
    const base = store.baseRef();
    compareList.el.hidden = true;
    compareSummary.hidden = true;
    if (store.state.compareError) {
      if (store.state.compareError === 'nobase') { stateBlock(compareState, t('git_noBase')); return; }
      stateBlock(compareState, store.state.compareError, [h('button', { type: 'button', class: 'btn', text: t('git_retry'), onclick: () => store.loadCompare() })], { error: true });
      return;
    }
    if (!data) { stateBlock(compareState, t('git_loading')); return; }
    const entries = compareEntries(data.files);
    const needle = store.state.filter.trim().toLowerCase();
    const rows = visibleRows({ compare: entries }, { mode: store.prefs.get('mode'), collapsed: store.state.collapsed, filter: needle, order: ['compare'], headers: false, limit: fileLimit });
    if (!entries.length) { stateBlock(compareState, t('git_compareEmpty', { base: shortRef(base) }), [], { art: 'changes-empty' }); return; }
    const totals = data.totals || entries.reduce((sum, e) => ({ insertions: sum.insertions + (e.insertions || 0), deletions: sum.deletions + (e.deletions || 0) }), { insertions: 0, deletions: 0 });
    compareSummary.replaceChildren(
      h('span', { text: t('git_compareSummary', { files: t(entries.length === 1 ? 'git_files1' : 'git_files', { n: entries.length }), base: shortRef(base) }) }),
      h('span', { class: 'ch-add', text: '+' + totals.insertions }),
      h('span', { class: 'ch-del', text: '−' + totals.deletions }));
    compareSummary.hidden = false;
    compareList.el.hidden = !rows.length;
    const current = store.state.current;
    compareList.render(rows, { current: current?.scope === 'base' ? keyFor(current) : null });
    if (rows.length) compareState.hidden = true;
    else stateBlock(compareState, t('git_noMatches'));
  }

  function renderLists() {
    if (store.state.view === 'changes') renderChanges();
    else if (store.state.view === 'compare') renderCompare();
    const mode = store.prefs.get('mode');
    if (modeButton.dataset.mode !== mode) {
      modeButton.dataset.mode = mode;
      modeButton.replaceChildren(icon(mode === 'tree' ? 'list' : 'tree'));
      setLabel(modeButton, t(mode === 'tree' ? 'git_asList' : 'git_asTree'));
    }
    collapseButton.hidden = mode !== 'tree';
    const count = store.state.view === 'compare' ? store.state.compare?.files?.length : store.state.status?.files?.length;
    toolbar.hidden = store.state.view === 'history' || store.state.view === 'pr' || !count;
  }

  // A failed command offers to show the files it is about.
  function reveal(what) {
    if (layout === 'mobile' && step === 'diff') showStep('list');
    if (store.state.view !== 'changes') show('changes');
    const group = what === 'conflicts' ? 'conflicts' : null;
    const first = changesList.rows().find((r) => r.type === 'file' && (!group || r.group === group));
    if (first) { changesList.focusRow(first.key); changesList.setCurrent(first.key, { scroll: true }); }
  }

  // ---- review notes ----
  function targetForNote(note) {
    if (note.commit) return { scope: 'commit:' + note.commit, path: note.path, kind: 'modified' };
    const scopes = [note.scope, 'unstaged', 'untracked', 'staged', 'conflict'].filter(Boolean);
    for (const scope of scopes) {
      if (scope === 'base') continue;
      const found = store.findTarget(scope, note.path);
      if (found) return found;
    }
    return store.findTarget('base', note.path) || { scope: 'base', path: note.path, kind: 'modified' };
  }

  function openNote(note) {
    store.state.reveal = note.id;
    const target = targetForNote(note);
    open(target, {});
    store.emit('reveal');
  }

  let drawnNotes = null;
  function renderNotes() {
    const all = store.notes.all();
    const unsent = store.notes.unsent();
    notesBar.hidden = !all.length;
    const expanded = store.prefs.get('notesOpen');
    const sent = store.state.sendNotice;
    const sig = all.length ? JSON.stringify([expanded, sent?.text, sent?.error, all.map((n) => [n.id, n.sent, n.text, n.path, n.start, n.end, n.at?.state, n.at?.start, n.at?.end])]) : '';
    if (sig === drawnNotes) return;
    drawnNotes = sig;
    if (!all.length) { notesBar.replaceChildren(); return; }
    const toggle = h('button', {
      type: 'button', class: 'ch-notes-toggle', 'aria-expanded': String(expanded),
      onclick: () => { store.prefs.set('notesOpen', !expanded); notesBar.querySelector('.ch-notes-toggle')?.focus(); },
    }, icon(expanded ? 'down' : 'right'), h('span', { text: t(all.length === 1 ? 'rv_count1' : 'rv_count', { n: all.length }) }));
    const send = unsent.length
      ? h('button', { type: 'button', class: 'btn rv-send ch-notes-send', text: t('rv_send'), onclick: () => store.notes.send(), title: t(unsent.length === 1 ? 'rv_unsent1' : 'rv_unsent', { n: unsent.length }) })
      : store.state.sendNotice ? null : h('span', { class: 'muted', text: t('rv_allSent') });
    const notice = store.state.sendNotice;
    const confirmation = notice && (notice.error || !unsent.length) ? h('p', { class: 'ch-sent' + (notice.error ? ' ch-wrong' : ''), role: notice.error ? 'alert' : 'status', text: notice.text }) : null;
    const parts = [h('div', { class: 'ch-notes-head' }, ...[toggle, h('span', { class: 'spacer' }), send].filter(Boolean)), confirmation].filter(Boolean);
    if (expanded) {
      const items = [...all].sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start).map((note) => {
        const at = note.at && ['ok', 'moved'].includes(note.at.state) ? note.at : note;
        const where = note.path + ':' + (at.start === at.end ? at.start : at.start + '-' + at.end);
        return h('li', { class: 'ch-note' + (note.sent ? ' sent' : '') },
          h('button', { type: 'button', class: 'ch-note-main', onclick: () => openNote(note), title: where },
            h('span', { class: 'ch-note-where' }, h('bdi', { text: where }), note.sent ? h('span', { class: 'chip', text: t('rv_sent') }) : null,
              note.at?.state === 'outdated' ? h('span', { class: 'chip warn', text: t('rv_outdatedShort') }) : null),
            h('span', { class: 'ch-note-text', text: note.text })),
          iconButton('trash', t('rv_delete') + ' ' + where, () => store.notes.remove(note.id), 'ch-mini'));
      });
      parts.push(h('ul', { class: 'ch-note-list' }, ...items),
        h('div', { class: 'ch-notes-foot' },
          all.length > unsent.length ? h('button', { type: 'button', class: 'ch-link', text: t('rv_clearSent'), onclick: () => store.notes.clear((n) => !!n.sent) }) : null,
          h('button', { type: 'button', class: 'ch-link', text: t('rv_clearAll'), onclick: () => clearNotes() })));
    }
    notesBar.replaceChildren(...parts);
  }

  async function clearNotes() {
    const n = store.notes.all().length;
    if (await store.ctx.ui.confirm({ title: t(n === 1 ? 'rv_clearTitle1' : 'rv_clearTitle', { n }), okLabel: t('rv_clearAll'), danger: true })) store.notes.clear();
  }

  // ---- actions ----
  async function runAction(act, entries, row) {
    if (act === 'showMore') { fileLimit += 2000; renderLists(); return; }
    if (act === 'toggle') {
      const staged = entries.filter((e) => e.group === 'staged');
      const conflicts = entries.filter((e) => e.group === 'conflicts');
      const rest = entries.filter((e) => (e.group === 'changes' || e.group === 'untracked') && !(e.directory && !e.folder));
      if (rest.length) store.actions.stage(pathsOf(rest));
      else if (staged.length) store.actions.unstage(pathsOf(staged));
      else if (conflicts.length) resolve(conflicts);
      return;
    }
    if (act === 'stage') store.actions.stage(pathsOf(entries));
    else if (act === 'unstage') {
      const everything = row?.type === 'group' && !store.state.filter;
      if (everything) store.actions.unstageAll();
      else store.actions.unstage(pathsOf(entries));
    } else if (act === 'discard') discard(entries);
    else if (act === 'resolve') resolve(entries);
  }

  async function discard(entries) {
    const found = entries.filter((e) => e.group === 'changes' || e.group === 'untracked');
    // The server refuses directories: nested repositories and folders too big to list.
    const list = found.filter((e) => !e.directory);
    if (!list.length) {
      if (found.length) store.ctx.ui.toast(t('git_discardDirectory'), 'error');
      return;
    }
    const untracked = list.filter((e) => e.group === 'untracked').length;
    let options;
    if (list.length === 1) {
      const name = baseName(list[0].path);
      options = untracked
        ? { title: t('git_deleteOneTitle', { name }), body: t('git_deleteOneBody'), okLabel: t('git_deleteFile') }
        : { title: t('git_discardOneTitle', { name }), body: t('git_discardOneBody'), okLabel: t('git_discard') };
    } else {
      options = untracked === list.length
        ? { title: t('git_deleteManyTitle', { n: list.length }), body: t('git_deleteManyBody'), okLabel: t('git_deleteFiles', { n: list.length }) }
        : { title: t('git_discardManyTitle', { n: list.length }), body: t(untracked ? 'git_discardMixedBody' : 'git_discardManyBody'), okLabel: t('git_discard') };
    }
    if (!await store.ctx.ui.confirm({ ...options, danger: true })) return;
    const outcome = await store.actions.discard(pathsOf(list));
    const skipped = outcome.value?.skipped?.length;
    if (skipped) store.ctx.ui.toast(t(skipped === 1 ? 'git_skipped1' : 'git_skipped', { n: skipped }), 'info');
  }

  async function resolve(entries) {
    const marked = [];
    for (const e of entries.slice(0, 50)) {
      try {
        const text = await (await store.file(e.path)).text();
        if (conflictRegions(text).count) marked.push(e.path);
      } catch (err) { /* the server decides */ }
    }
    if (marked.length) {
      const ok = await store.ctx.ui.confirm({
        title: marked.length === 1 ? t('git_resolveTitle', { name: baseName(marked[0]) }) : t('git_resolveManyTitle', { n: marked.length }),
        body: t('git_resolveBody'),
        okLabel: t('git_stage'),
        danger: true,
      });
      if (!ok) return;
    }
    store.actions.stage(pathsOf(entries));
  }

  async function abortOperation() {
    const ok = await store.ctx.ui.confirm({ title: t('git_abortTitle'), body: t('git_abortBody'), okLabel: t('git_abort'), danger: true });
    if (ok) store.actions.abort();
  }

  async function fetchNow() {
    if (store.state.view === 'pr') {
      await Promise.all([store.loadForge({ fresh: true }), store.loadPr({ fresh: true })]);
      return;
    }
    await store.actions.fetch();
  }

  async function copy(text, done) {
    const ok = await copyText(text);
    store.ctx.ui.toast(ok ? done : t('git_copyFailed'), ok ? 'info' : 'error');
  }

  async function insertPaths(paths) {
    try {
      await store.ctx.sendToAgent(paths.map(quote).join(' ') + ' ', { enter: false });
    } catch (e) {
      store.ctx.ui.toast(t('git_insertFailed', { error: errorText(e) }), 'error');
    }
  }

  function rowMenu(row, entries, x, y) {
    const single = row.type === 'file' && entries.length === 1;
    const directory = entries.every((e) => e.directory);
    const compare = row.group === 'compare';
    const n = entries.length;
    const many = (key) => (n === 1 ? t(key) : t(key) + ' (' + n + ')');
    const paths = entries.map((e) => e.path);
    const target = single ? store.targetFor(row.entry) : null;
    const items = [
      single && { label: t('git_openDiff'), icon: 'eye', action: () => open(target, {}) },
      single && layout !== 'mobile' && { label: t('git_openNewTab'), icon: 'plus', action: () => openPinned(store, target) },
      single && '-',
      (row.group === 'changes' || row.group === 'untracked') && !entries.some((e) => e.directory && !e.folder) && { label: many('git_stage'), icon: 'plus', action: () => store.actions.stage(pathsOf(entries)) },
      row.group === 'staged' && { label: many('git_unstage'), icon: 'x', action: () => store.actions.unstage(pathsOf(entries)) },
      row.group === 'conflicts' && { label: many('git_resolve'), icon: 'plus', action: () => resolve(entries) },
      row.group === 'changes' && !directory && { label: many('git_discard'), icon: 'trash', danger: true, action: () => discard(entries) },
      row.group === 'untracked' && !directory && { label: n === 1 ? t('git_deleteFile') : t('git_deleteFiles', { n }), icon: 'trash', danger: true, action: () => discard(entries) },
      !compare && '-',
      { label: t(n === 1 ? 'git_copyPath' : 'git_copyPaths'), icon: 'copy', action: () => copy(paths.join('\n'), t('git_copied')) },
      { label: t('git_insertPath'), icon: 'terminal', action: () => insertPaths(paths) },
      single && typeof store.ctx.openFile === 'function' && row.entry.kind !== 'deleted' && {
        label: t('df_openEditor'), icon: 'edit', action: () => store.ctx.openFile((store.workspace.path || '').replace(/\/$/, '') + '/' + row.entry.path),
      },
    ].filter(Boolean);
    while (items[0] === '-') items.shift();
    store.ctx.ui.menu(items, x, y);
  }

  function branchMenu() {
    const s = store.state.status;
    const base = store.baseRef();
    const behindBase = base && s?.branch && s.branch !== shortRef(base) && !s.operation;
    const box = branch.getBoundingClientRect();
    store.ctx.ui.menu([
      s?.branch && { label: t('git_copyBranch'), icon: 'copy', action: () => copy(s.branch, t('git_copied')) },
      behindBase && { label: t('git_mergeBase', { base: shortRef(base) }), icon: 'down', action: () => store.actions.updateFromBase('merge') },
      behindBase && { label: t('git_rebaseBase', { base: shortRef(base) }), icon: 'up', action: () => store.actions.updateFromBase('rebase') },
      s?.upstream && s.behind > 0 && { label: t('git_pullRebase'), icon: 'down', action: () => store.actions.pull({ rebase: true }) },
      '-',
      { label: t('git_refresh'), icon: 'refresh', action: () => store.reload() },
    ].filter(Boolean), box.left, box.bottom + 2);
  }

  function collapseAll() {
    const groups = store.state.view === 'compare' ? { compare: compareEntries(store.state.compare?.files) } : store.groups();
    const rows = visibleRows(groups, { mode: 'tree', order: store.state.view === 'compare' ? ['compare'] : undefined });
    const anyOpen = rows.some((r) => r.type === 'dir' && !store.state.collapsed.has(r.key));
    for (const [group, entries] of Object.entries(groups)) {
      for (const entry of entries) {
        const parts = entry.path.split('/');
        for (let i = 1; i < parts.length; i += 1) store.setCollapsed(dirKey(group, parts.slice(0, i).join('/')), anyOpen);
      }
      if (!anyOpen) store.setCollapsed(groupKey(group), false);
    }
    renderLists();
  }

  // ---- everything ----
  function update() {
    if (dead) return;
    panel.classList.toggle('ch-palette-blue', store.prefs.get('palette') === 'blue');
    updateHead();
    updateBanner();
    updateNotice();
    commitBox.update();
    prRow.update();
    prView.update();
    renderNotes();
  }

  const visible = () => isShown(panel);
  const off = store.subscribe((kind, detailArg) => {
    if (dead) return;
    if (kind === 'status') {
      renderLists();
      update();
      if (store.state.view === 'compare') store.loadCompare();
      if (store.state.view === 'history') store.refreshLog();
    } else if (kind === 'tick') {
      updateHead();
      if (store.state.view === 'compare') store.loadCompare();
    } else if (kind === 'loading') { renderLists(); updateHead(); }
    else if (kind === 'compare') { if (store.state.view === 'compare') renderLists(); updateHead(); }
    else if (kind === 'log') { if (store.state.view === 'history') history.update(); }
    else if (kind === 'current') {
      const current = store.state.current;
      const list = activeList();
      if (list && current) list.setCurrent(keyFor(current), { scroll: detailArg?.from === 'view' });
      if (store.state.view === 'history') history.update();
    } else if (kind === 'prefs') { renderLists(); update(); }
    else if (kind === 'notes') renderNotes();
    else if (kind === 'busy') { updateHead(); updateBanner(); updateNotice(); commitBox.update(); prRow.update(); prView.update(); }
    else if (kind === 'forge') { updateHead(); prRow.update(); prView.update(); }
    else if (kind === 'pr') { updateHead(); prRow.update(); prView.update(); }
    else if (kind === 'view') { show(detailArg); }
    else if (kind === 'ai') commitBox.update();
    else if (kind === 'show') reveal(detailArg);
  }, visible);

  // Keys handled anywhere in the panel (typing in fields is left alone).
  function onKey(e) {
    if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.target.closest?.('input, textarea, select') || e.target.closest?.('.df')) return;
    if (e.key === '/' && !toolbar.hidden) {
      e.preventDefault();
      filter.focus();
      filter.select();
    }
  }
  panel.addEventListener('keydown', onKey);

  // Fetch and pulls age; keep the relative time honest.
  const clock = setInterval(() => { if (visible()) updateHead(); }, 60_000);

  if (pendingView && pendingView.wsId === store.id) {
    store.state.view = pendingView.view;
    pendingView = null;
  }
  show(store.state.view);
  chooseLayout();
  renderLists();
  update();
  store.loadForge();
  store.checkAi();

  return {
    update(next) {
      store.bind(next);
      renderLists();
      update();
    },
    // The panel was opened again or its tab selected: show the current state.
    shown() {
      chooseLayout();
      store.refresh();
    },
    destroy() {
      dead = true;
      off();
      clearInterval(clock);
      resizeObserver.disconnect();
      mobileQuery.removeEventListener('change', chooseLayout);
      inline?.destroy();
      history.destroy();
      prView.destroy();
      panel.remove();
    },
  };
}

export default {
  id: 'changes',
  title: (t) => t('git_changes'),
  icon: 'i-git',
  where: 'right',
  strings,
  badge(ctx) {
    const ws = ctx.workspace;
    if (!ws) return null;
    const files = existingStore(ws.id)?.state.status?.files;
    const n = files ? files.length : ws.git?.changed;
    return n || null;
  },
  mount(container, ctx) {
    const root = h('div', { class: 'ch-root' });
    container.append(root);
    let view = null;
    let key = null;

    function sync(next) {
      const ws = next.workspace;
      const kind = !ws ? 'none' : ws.status === 'creating' ? 'creating:' + ws.id : 'ws:' + ws.id;
      // Rebuild on language change too: labels are set when elements are created.
      const nextKey = kind + '|' + next.t('git_viewHistory') + next.t('git_changes');
      if (nextKey === key) { view.update(next); return; }
      key = nextKey;
      view?.destroy();
      try {
        if (!ws) view = emptyView(root, next.t('git_noWorkspace'));
        else if (ws.status === 'creating') view = emptyView(root, next.t('git_creating'));
        else view = createPanelView(root, next);
      } catch (e) {
        console.error(e);
        view = emptyView(root, errorText(e));
      }
    }

    sync(ctx);
    return {
      update: sync,
      shown() {
        view?.shown?.();
      },
      destroy() {
        view?.destroy();
        root.remove();
      },
    };
  },
};
