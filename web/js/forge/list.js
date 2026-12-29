// Issue and pull request browser view: project selector, Issues | Pull requests toggle,
// search with presets, keyboard-navigable list, and detail reading pane.

import { h, icon } from '../core/dom.js';
import { get } from '../core/api.js';
import * as store from '../core/store.js';
import { lang, t } from '../i18n/index.js';
import { copyWithToast } from '../ui/clipboard.js';
import { relativeTime } from '../diff/dom.js';
import * as wb from '../workbench/index.js';
import {
  findExistingWorkspace,
  hasSearchPreset,
  labelColor,
  repoListUrl,
  toggleSearchPreset,
} from './model.js';
import { createForgeDetail } from './detail.js';

const GH_INSTALL_URL = 'https://cli.github.com';
const MAX_LIMIT = 100;
const PAGE_STEP = 30;
const SEARCH_DEBOUNCE_MS = 350;

const STATE_KEYS = {
  open: 'fg_stateOpen',
  closed: 'fg_stateClosed',
  merged: 'fg_stateMerged',
  all: 'fg_stateAll',
};

// Remember filter state per project for the life of the page.
const remembered = new Map();

function stateFor(projectId) {
  if (!remembered.has(projectId)) {
    remembered.set(projectId, { kind: 'issues', q: '', state: 'open', limit: PAGE_STEP });
  }
  return remembered.get(projectId);
}

function labelChip(lb) {
  const dot = h('span', { class: 'fg-label-dot', 'aria-hidden': 'true' });
  const color = labelColor(lb.color);
  if (color) dot.style.backgroundColor = color;
  return h('span', { class: 'fg-label' }, dot, h('span', { class: 'fg-label-name', text: lb.name }));
}

export function createForgeBrowser(root, { projectId: initialProject, kind: initialKind, focusSearch = false, forgeProjects, getForge, refreshForge, onTitle }) {
  let projects = forgeProjects();
  let projectId = projects.some((p) => p.id === initialProject) ? initialProject : (projects[0]?.id || null);
  const viewState = projectId ? stateFor(projectId) : { kind: 'issues', q: '', state: 'open', limit: PAGE_STEP };
  if (initialKind === 'issues' || initialKind === 'prs') viewState.kind = initialKind;

  let items = [];
  let more = false;
  let loading = false;
  let showLoading = false;
  let loadingTimer = null;
  let error = null;
  let selectedId = null;
  let savedScrollTop = 0;
  let reqSeq = 0;
  let searchTimer = null;
  let dead = false;

  const currentForge = () => (projectId ? getForge(projectId) : null);
  const providerName = () => currentForge()?.name || 'GitHub';
  const itemId = (it, kind) => (kind === 'prs' ? 'pr:' + it.number : 'issue:' + (it.id || it.number));
  const offline = () => document.documentElement.dataset.live === 'offline';

  const projectSelect = h('select', { class: 'fg-project-select', 'aria-label': t('fg_project') });
  const kindIssuesBtn = h('button', { type: 'button', class: 'seg', 'aria-pressed': 'true', text: t('fg_issues') });
  const kindPrsBtn = h('button', { type: 'button', class: 'seg', 'aria-pressed': 'false', text: t('fg_prs') });
  const kindGroup = h('div', { class: 'segmented-buttons', role: 'group', 'aria-label': t('fg_kind') }, kindIssuesBtn, kindPrsBtn);
  const refreshBtn = h('button', { type: 'button', class: 'iconbtn', 'aria-label': t('git_refresh'), title: t('git_refresh') }, icon('refresh'));
  const openExtLink = h('a', { class: 'btn fg-open-ext', target: '_blank', rel: 'noopener noreferrer', hidden: true });
  const headTitle = h('h1', { class: 'fg-h', text: t('fg_issues') });
  const head = h('header', { class: 'fg-head' },
    h('div', { class: 'fg-head-left' }, headTitle, projectSelect, kindGroup),
    h('div', { class: 'fg-head-right' }, refreshBtn, openExtLink));

  const searchInput = h('input', {
    type: 'search',
    class: 'fg-search',
    maxlength: '256',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const searchHint = h('p', { class: 'fg-search-hint muted', hidden: true });
  const searchErr = h('p', { class: 'fg-search-err', role: 'alert', hidden: true });
  const stateSelect = h('select', { class: 'fg-state-select', 'aria-label': t('fg_state') });
  const assignedBtn = h('button', { type: 'button', class: 'btn toggle', 'aria-pressed': 'false', text: t('fg_assigned') });
  const mineBtn = h('button', { type: 'button', class: 'btn toggle', 'aria-pressed': 'false', text: t('fg_mine') });
  const bar = h('div', { class: 'fg-bar' },
    h('div', { class: 'fg-search-wrap' }, searchInput, searchHint, searchErr),
    h('div', { class: 'fg-filters' }, stateSelect, assignedBtn, mineBtn));

  const bannerHost = h('div', { class: 'fg-banner-host' });
  const listCol = h('div', { class: 'fg-list-col' });
  const listbox = h('div', { class: 'fg-listbox', role: 'listbox', tabindex: '0' });
  const listFoot = h('div', { class: 'fg-list-foot' });
  listCol.append(listbox, listFoot);

  const detail = createForgeDetail({
    onBack: () => {
      el.classList.remove('is-detail');
      listCol.scrollTop = savedScrollTop;
      const activeRow = listbox.querySelector('[aria-selected="true"]') || listbox;
      activeRow?.focus({ preventScroll: true });
    },
  });

  const split = h('div', { class: 'fg-split' }, listCol, detail.el);
  const fullState = h('div', { class: 'fg-full-state', hidden: true });
  const el = h('div', { class: 'fg-view' }, head, bar, bannerHost, fullState, split);
  root.replaceChildren(el);

  function updateTitle() {
    const proj = store.project(projectId);
    const title = proj ? t('fg_tabTitle', { project: proj.name }) : t('fg_issues');
    onTitle?.(title);
  }

  function syncControls() {
    projects = forgeProjects();
    if (projectId && !projects.some((p) => p.id === projectId)) projectId = projects[0]?.id || null;
    projectSelect.replaceChildren(...projects.map((p) => {
      const opt = h('option', { value: p.id, text: p.name });
      opt.selected = p.id === projectId;
      return opt;
    }));
    projectSelect.hidden = projects.length <= 1;

    const st = projectId ? stateFor(projectId) : viewState;
    headTitle.textContent = t(st.kind === 'prs' ? 'fg_prs' : 'fg_issues');
    kindIssuesBtn.setAttribute('aria-pressed', String(st.kind === 'issues'));
    kindPrsBtn.setAttribute('aria-pressed', String(st.kind === 'prs'));
    searchInput.placeholder = t(st.kind === 'prs' ? 'fg_searchPrs' : 'fg_searchIssues');
    searchInput.setAttribute('aria-label', searchInput.placeholder);
    if (searchInput.value !== st.q) searchInput.value = st.q;
    searchHint.textContent = t('fg_searchHint', { provider: providerName() });

    const forge = currentForge();
    const states = st.kind === 'prs'
      ? (forge?.pullRequestStates || ['open', 'closed', 'merged', 'all'])
      : (forge?.issueStates || ['open', 'closed', 'all']);
    if (!states.includes(st.state)) st.state = states[0] || 'open';
    stateSelect.replaceChildren(...states.map((s) => {
      const opt = h('option', { value: s, text: t(STATE_KEYS[s] || 'fg_stateOpen') });
      opt.selected = s === st.state;
      return opt;
    }));

    assignedBtn.setAttribute('aria-pressed', String(hasSearchPreset(st.q, 'assignee:@me')));
    mineBtn.setAttribute('aria-pressed', String(hasSearchPreset(st.q, 'author:@me')));

    const listUrl = repoListUrl(items, st.kind);
    openExtLink.hidden = !listUrl;
    if (listUrl) {
      openExtLink.href = listUrl;
      openExtLink.textContent = t('git_prOpenOn', { provider: providerName() });
    }
    const projName = store.project(projectId)?.name || '';
    listbox.setAttribute('aria-label', t(st.kind === 'prs' ? 'fg_prListLabel' : 'fg_listLabel', { project: projName }));
    detail.setKind(st.kind);
    updateTitle();
  }

  function renderFullState() {
    const forge = currentForge();
    if (!projectId) {
      split.hidden = true;
      bar.hidden = true;
      fullState.hidden = false;
      fullState.replaceChildren(h('div', { class: 'in-state' }, h('p', { text: t('fg_noForgeProjects') })));
      return true;
    }
    if ((forge && forge.provider && forge.available === false) || error?.code === 'forge.cliMissing') {
      split.hidden = true;
      bar.hidden = true;
      fullState.hidden = false;
      fullState.replaceChildren(h('div', { class: 'in-state' },
        h('p', { text: t('git_prCliMissing') }),
        h('p', { class: 'muted', text: t('git_prCliNote') }),
        h('div', { class: 'in-state-actions' },
          h('a', { class: 'btn primary', href: GH_INSTALL_URL, target: '_blank', rel: 'noopener noreferrer', text: t('fg_openGhInstall') }),
          h('button', { type: 'button', class: 'btn', text: t('git_retry'), onclick: async () => { await refreshForge(projectId); load({ fresh: true }); } }))));
      return true;
    }
    if ((forge && forge.signedIn === false) || error?.code === 'forge.auth') {
      split.hidden = true;
      bar.hidden = true;
      fullState.hidden = false;
      fullState.replaceChildren(h('div', { class: 'in-state' },
        h('p', { text: t('git_prSignedOut') }),
        h('div', { class: 'in-state-actions' },
          h('button', { type: 'button', class: 'btn primary', text: t('fg_copyGhLogin'), onclick: () => copyWithToast('gh auth login') }),
          h('button', { type: 'button', class: 'btn', text: t('fg_openTerminal'), onclick: () => wb.newTab() }),
          h('button', { type: 'button', class: 'btn', text: t('git_retry'), onclick: async () => { await refreshForge(projectId); load({ fresh: true }); } }))));
      return true;
    }
    if (error?.code === 'issues.disabled') {
      split.hidden = true;
      bar.hidden = false;
      fullState.hidden = false;
      fullState.replaceChildren(h('div', { class: 'in-state' },
        h('p', { text: t('fg_disabled') }),
        h('div', { class: 'in-state-actions' },
          h('button', { type: 'button', class: 'btn primary', text: t('fg_prs'), onclick: () => switchKind('prs') }))));
      return true;
    }
    fullState.hidden = true;
    bar.hidden = false;
    split.hidden = false;
    return false;
  }

  function selectItem(item, { openMobile = false, focusTitle = false } = {}) {
    const st = projectId ? stateFor(projectId) : viewState;
    selectedId = item ? itemId(item, st.kind) : null;
    if (openMobile) {
      savedScrollTop = listCol.scrollTop;
      el.classList.add('is-detail');
    }
    renderList();
    detail.select(item ? { projectId, kind: st.kind, item, providerName: providerName() } : null, { focusTitle });
  }

  function renderList() {
    syncControls();
    if (renderFullState()) return;

    const st = projectId ? stateFor(projectId) : viewState;
    const isBadSearch = error?.code === 'forge.badSearch';
    searchInput.setAttribute('aria-invalid', isBadSearch ? 'true' : 'false');
    searchErr.hidden = !isBadSearch;
    if (isBadSearch) searchErr.textContent = t('fg_badSearch', { provider: providerName() });

    bannerHost.replaceChildren();
    if (error && !isBadSearch) {
      if (error.code === 'forge.rateLimited') {
        bannerHost.append(h('div', { class: 'in-banner', role: 'status', text: t('git_eRateLimited', { provider: providerName() }) }));
      } else {
        bannerHost.append(h('div', { class: 'in-banner is-bad fg-err-banner', role: 'alert' },
          h('span', { text: error.error || error.message || String(error) }),
          h('button', { type: 'button', class: 'btn', text: t('git_retry'), onclick: () => load({ fresh: true }) })));
      }
    }

    listbox.setAttribute('aria-busy', String(loading));
    refreshBtn.disabled = loading || offline();

    if (!items.length) {
      listbox.removeAttribute('aria-activedescendant');
      if (loading && showLoading) {
        listbox.replaceChildren(h('p', { class: 'fg-loading muted', text: t('git_loading') }));
        listFoot.replaceChildren();
        return;
      }
      if (!loading) {
        const q = st.q.trim();
        const emptyText = q
          ? t('fg_noMatch', { q })
          : st.state === 'open'
            ? t(st.kind === 'prs' ? 'fg_noOpenPrs' : 'fg_noOpen')
            : t(st.kind === 'prs' ? 'fg_noPrItems' : 'fg_noItems');
        const listUrl = repoListUrl(items, st.kind);
        listbox.replaceChildren(h('div', { class: 'in-state' },
          h('p', { text: emptyText }),
          q ? h('button', { type: 'button', class: 'btn', text: t('fg_clear'), onclick: () => setQuery('') })
            : listUrl ? h('a', { class: 'btn', href: listUrl, target: '_blank', rel: 'noopener noreferrer', text: t('git_prOpenOn', { provider: providerName() }) }) : null));
        listFoot.replaceChildren();
        return;
      }
    }

    const workspaces = store.workspaces();
    const rows = items.map((item) => {
      const id = itemId(item, st.kind);
      const rowId = 'fg-opt-' + id.replace(/[^a-z0-9]/gi, '-');
      const selected = id === selectedId;
      const key = st.kind === 'prs' ? '#' + item.number : (item.key || '#' + item.number);
      const existing = findExistingWorkspace(item, st.kind, workspaces, projectId);
      const labels = (item.labels || []).slice(0, 3).map(labelChip);
      const extraLabels = (item.labels?.length || 0) > 3 ? h('span', { class: 'muted fg-more-labels', text: '+' + (item.labels.length - 3) }) : null;
      const updated = item.updatedAt ? relativeTime(Date.parse(item.updatedAt), lang()) : '';

      const metaBits = [
        st.kind === 'prs' && item.draft ? h('span', { class: 'chip', text: t('git_prDraftState') }) : null,
        st.kind === 'prs' && item.state === 'merged' ? h('span', { class: 'chip is-merged', text: t('git_prMerged') }) : null,
        st.kind === 'prs' && item.state === 'closed' ? h('span', { class: 'chip is-closed', text: t('git_prClosed') }) : null,
        ...labels,
        extraLabels,
        item.author ? h('span', { text: item.author }) : null,
        updated ? h('span', { text: updated }) : null,
      ].filter(Boolean);

      return h('button', {
        type: 'button',
        id: rowId,
        role: 'option',
        class: 'fg-row' + (selected ? ' is-selected' : ''),
        'aria-selected': String(selected),
        tabindex: '-1',
        onclick: () => selectItem(item, { openMobile: true }),
      },
      h('span', { class: 'fg-row-top' },
        h('span', { class: 'fg-row-key mono', text: key }),
        h('span', { class: 'fg-row-title', text: item.title || '' })),
      metaBits.length ? h('span', { class: 'fg-row-meta' }, ...metaBits) : null,
      existing ? h('span', { class: 'fg-row-ws', text: '↳ ' + t('fg_hasWorkspace', { name: existing.name }) }) : null);
    });

    listbox.replaceChildren(...rows);
    const activeRow = rows.find((r) => r.getAttribute('aria-selected') === 'true');
    if (activeRow) listbox.setAttribute('aria-activedescendant', activeRow.id);
    else listbox.removeAttribute('aria-activedescendant');

    listFoot.replaceChildren();
    if (more) {
      if (st.limit >= MAX_LIMIT) {
        listFoot.append(h('p', { class: 'fg-foot-note muted', text: t('fg_first100', { n: MAX_LIMIT }) }));
      } else {
        listFoot.append(h('button', {
          type: 'button',
          class: 'btn wide',
          disabled: loading || offline(),
          text: t('fg_loadMore'),
          onclick: () => {
            st.limit = Math.min(MAX_LIMIT, st.limit + PAGE_STEP);
            load();
          },
        }));
      }
    }
  }

  async function load({ fresh = false } = {}) {
    if (!projectId || dead) { renderList(); return; }
    const st = stateFor(projectId);
    const seq = ++reqSeq;
    loading = true;
    error = null;
    clearTimeout(loadingTimer);
    showLoading = false;
    loadingTimer = setTimeout(() => { if (loading) { showLoading = true; renderList(); } }, 300);
    renderList();

    try {
      const route = st.kind === 'prs' ? 'git/prs' : 'git/issues';
      const query = { project: projectId, state: st.state, limit: st.limit };
      if (st.q.trim()) query.q = st.q.trim();
      if (fresh) query.fresh = 1;
      const res = await get(route, query, { timeout: 20000 });
      if (dead || seq !== reqSeq) return;
      items = Array.isArray(res.items) ? res.items : [];
      more = !!res.more;
      error = null;
      // Keep selection if still present; otherwise auto-select nothing on narrow or keep detail clear.
      const keep = items.find((it) => itemId(it, st.kind) === selectedId);
      if (!keep) {
        selectedId = null;
        if (!el.classList.contains('is-detail')) detail.select(null);
      }
    } catch (e) {
      if (dead || seq !== reqSeq) return;
      error = e;
    }
    clearTimeout(loadingTimer);
    loading = false;
    showLoading = false;
    renderList();
  }

  function switchKind(nextKind) {
    if (!projectId) return;
    const st = stateFor(projectId);
    if (st.kind === nextKind) return;
    st.kind = nextKind;
    st.limit = PAGE_STEP;
    selectedId = null;
    items = [];
    more = false;
    el.classList.remove('is-detail');
    detail.select(null);
    load();
  }

  function setQuery(nextQ, { immediate = true } = {}) {
    if (!projectId) return;
    const st = stateFor(projectId);
    st.q = nextQ;
    st.limit = PAGE_STEP;
    clearTimeout(searchTimer);
    syncControls();
    if (immediate) load();
    else searchTimer = setTimeout(() => load(), SEARCH_DEBOUNCE_MS);
  }

  // ---- event listeners ----
  projectSelect.addEventListener('change', () => {
    projectId = projectSelect.value || null;
    selectedId = null;
    items = [];
    more = false;
    el.classList.remove('is-detail');
    detail.select(null);
    load();
  });
  kindIssuesBtn.addEventListener('click', () => switchKind('issues'));
  kindPrsBtn.addEventListener('click', () => switchKind('prs'));
  refreshBtn.addEventListener('click', () => load({ fresh: true }));
  stateSelect.addEventListener('change', () => {
    if (!projectId) return;
    const st = stateFor(projectId);
    st.state = stateSelect.value;
    st.limit = PAGE_STEP;
    load();
  });

  searchInput.addEventListener('focus', () => { searchHint.hidden = false; });
  searchInput.addEventListener('blur', () => { searchHint.hidden = true; });
  searchInput.addEventListener('input', () => setQuery(searchInput.value, { immediate: false }));
  searchInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); setQuery(searchInput.value, { immediate: true }); }
    else if (e.key === 'ArrowDown' && items.length) { e.preventDefault(); listbox.focus(); }
  });

  assignedBtn.addEventListener('click', () => {
    if (!projectId) return;
    const st = stateFor(projectId);
    setQuery(toggleSearchPreset(st.q, 'assignee:@me'), { immediate: true });
  });
  mineBtn.addEventListener('click', () => {
    if (!projectId) return;
    const st = stateFor(projectId);
    setQuery(toggleSearchPreset(st.q, 'author:@me'), { immediate: true });
  });

  listbox.addEventListener('keydown', (e) => {
    if (!items.length) return;
    const st = projectId ? stateFor(projectId) : viewState;
    const idx = items.findIndex((it) => itemId(it, st.kind) === selectedId);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = items[idx < 0 ? 0 : Math.min(items.length - 1, idx + 1)];
      selectItem(next);
      listbox.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = items[idx <= 0 ? 0 : idx - 1];
      selectItem(next);
      listbox.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Home') {
      e.preventDefault();
      selectItem(items[0]);
      listbox.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'End') {
      e.preventDefault();
      selectItem(items[items.length - 1]);
      listbox.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (idx >= 0) detail.triggerStart();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = idx >= 0 ? items[idx] : items[0];
      selectItem(item, { openMobile: true, focusTitle: true });
    } else if ((e.key === 'o' || e.key === 'O') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const item = idx >= 0 ? items[idx] : null;
      if (item?.url) { e.preventDefault(); window.open(item.url, '_blank', 'noopener,noreferrer'); }
    }
  });

  el.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (e.key === 'Escape' && el.classList.contains('is-detail') && !e.target.closest('input, textarea, select')) {
      e.preventDefault();
      el.classList.remove('is-detail');
      listCol.scrollTop = savedScrollTop;
      listbox.focus({ preventScroll: true });
      return;
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.closest('input, textarea, select')) {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.target.closest('input, textarea, select')) {
      if (selectedId) { e.preventDefault(); detail.triggerStart(); }
    }
  });

  const offWs = store.on('workspaces', () => {
    renderList();
    detail.refresh();
  });

  syncControls();
  load();
  if (focusSearch) requestAnimationFrame(() => searchInput.focus());

  return {
    configure({ projectId: nextProject, kind: nextKind, focusSearch: wantFocus } = {}) {
      let changed = false;
      if (nextProject && forgeProjects().some((p) => p.id === nextProject) && nextProject !== projectId) {
        projectId = nextProject;
        changed = true;
      }
      const st = projectId ? stateFor(projectId) : viewState;
      if ((nextKind === 'issues' || nextKind === 'prs') && st.kind !== nextKind) {
        st.kind = nextKind;
        changed = true;
      }
      if (changed) {
        selectedId = null;
        items = [];
        el.classList.remove('is-detail');
        detail.select(null);
        load();
      } else {
        syncControls();
      }
      if (wantFocus) requestAnimationFrame(() => searchInput.focus());
    },
    destroy() {
      dead = true;
      clearTimeout(searchTimer);
      clearTimeout(loadingTimer);
      offWs();
    },
  };
}
