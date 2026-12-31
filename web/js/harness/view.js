// The harness manager of one project: what is there on the left (warnings first), the selected
// item on the right; on a narrow tab or window, one at a time. State lives here, outside the
// DOM, so a language change or a live update never loses what was typed.
import { h, icon, iconButton } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { isMod } from '../core/platform.js';
import * as store from '../core/store.js';
import { onLang, t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { toast } from '../ui/toast.js';
import { confirmFacts, conflictDialog, createItemDialog, diffDialog } from './dialogs.js';
import { createBuffer, documentView, isDirty } from './document.js';
import { hookForm, hooksView } from './hooks.js';
import { mcpForm, mcpView } from './mcp.js';
import { permissionsView } from './permissions.js';
import { createMarkers } from './secrets.js';
import { button, camel, errorText, problemText, scopeChip, stateNote, validityMark, whenText } from './text.js';

const WARNINGS_SHOWN = 4;
const DOC_SECTIONS = [['memory', 'memory'], ['rules', 'rule'], ['skills', 'skill'], ['agents', 'agent'], ['commands', 'command']];
const PERMISSION_CODES = /^(allows-all|wildcard|rule-|allow-ignored|mode-|bypass-prompt|mcp-all)/;

export function createView(root, { projectId, tab, openOther }) {
  const state = { data: null, seen: '', error: null, sel: { type: 'overview' }, form: null, drafts: {}, allWarnings: false, starters: null };
  const buffers = new Map();
  const markers = createMarkers();
  let current = null; // the detail view: { el, update?, destroy?, check?, cancel? }
  let loading = null;
  let again = false;
  let dead = false;
  let loadedAt = 0;

  root.classList.add('hn');
  const head = h('header', { class: 'hn-bar' });
  const banner = h('div', { class: 'hn-banner', role: 'status' });
  const list = h('nav', { class: 'hn-list' });
  const detail = h('section', { class: 'hn-detail' });
  root.append(head, banner, h('div', { class: 'hn-main' }, list, detail));

  // ---- what the sub views use ----
  const api = {
    file: (path) => get('harness/file', { project: projectId, path }),
    post: (path, body) => post(path, { project: projectId, ...body }),
  };
  const data = () => state.data;
  const settingsFile = (path) => state.data?.settings.find((f) => f.path === path) || null;
  const item = (path) => {
    for (const [key] of DOC_SECTIONS) {
      const found = state.data?.[key].find((x) => x.path === path);
      if (found) return found;
    }
    return settingsFile(path);
  };
  const writableSettings = () => (state.data?.settings || []).filter((f) => f.kind === 'settings' && f.writable);

  function readOnlyReason(scope) {
    const d = state.data;
    if (d && !d.writable) return t('hn_filesReadOnly');
    if (scope === 'parent') return t('hn_parentReadOnly');
    if (scope === 'user' && d && !d.user.writable) return t('hn_userReadOnly', { reason: t('hn_reason_' + camel(d.user.reason || 'not-enabled')) });
    return t('hn_filesReadOnly');
  }

  function buffer(path) {
    let b = buffers.get(path);
    if (!b) { b = createBuffer(path); buffers.set(path, b); }
    return b;
  }

  function dirtyChanged() {
    tab()?.setDirty([...buffers.values()].some(isDirty) || !!state.form?.dirty);
    for (const node of list.querySelectorAll('[data-path]')) node.querySelector('.hn-unsaved').hidden = !isDirty(buffers.get(node.dataset.path));
  }

  // The title row of a detail view, with the way back that narrow tabs show.
  function detailHead(title, { actions = [], chips = [], mono = false } = {}) {
    return h('div', { class: 'hn-detail-head' },
      h('button', { type: 'button', class: 'iconbtn hn-back', 'aria-label': t('hn_back'), title: t('hn_back'), onclick: () => back() }, icon('left')),
      h('h2', { class: mono ? 'mono' : '', title, tabindex: '-1', text: title }),
      chips,
      h('span', { class: 'spacer' }),
      h('div', { class: 'hn-actions' }, actions));
  }

  async function chooseAfterConflict(path, before, after, title) {
    for (;;) {
      const choice = await conflictDialog({ path });
      if (choice !== 'diff') return choice;
      const next = await diffDialog({ path, before, after, title });
      if (next) return next;
    }
  }

  // A typed change to a settings file or .mcp.json: say what it allows, apply it to the version
  // shown, and after a conflict let the person choose. Returns true when it was written,
  // 'theirs' when the change on disk won (a form has nothing left to keep), false otherwise.
  async function patch({ path, hash, ops, facts = [], extra = [], okLabel, title, relocate }) {
    if (facts.length && !await confirmFacts({ path, facts: markers.showAll(facts), extra: markers.showAll(extra), okLabel, title })) return false;
    let base = null;
    try { base = await api.file(path); } catch (e) { /* only for the differences */ }
    const scope = path.startsWith('~/') ? 'user' : undefined;
    for (;;) {
      try {
        await api.post('harness/settings/patch', { path, hash, ops, scope });
        toast(t('hn_saved', { path }), 'success');
        await refresh();
        return true;
      } catch (e) {
        if (e.data?.code !== 'harness.changed') throw e;
        const theirs = e.data.current;
        const choice = await chooseAfterConflict(path, markers.show(base?.content ?? ''), markers.show(theirs.content ?? ''), t('hn_diffTheirs'));
        if (choice !== 'mine') { await refresh(); return choice === 'theirs' ? 'theirs' : false; }
        const next = relocate ? relocate(theirs.content) : ops;
        if (!next) { toast(t('hn_hookMoved'), 'error'); await refresh(); return false; }
        ops = next;
        hash = theirs.hash;
      }
    }
  }

  async function restore(entry) {
    try {
      await api.post('harness/item/restore', { id: entry.id, scope: entry.scope === 'user' ? 'user' : undefined });
      toast(t('hn_restored', { path: entry.path }), 'success');
      await refresh();
      if (state.sel.type === 'trash') go({ type: 'trash' });
      else go({ type: 'doc', path: entry.path.endsWith('/') ? entry.path + 'SKILL.md' : entry.path });
    } catch (e) {
      toast(errorText(e), 'error');
    }
  }

  const app = {
    api, data, markers, state, buffer, item, settingsFile, writableSettings, readOnlyReason,
    head: detailHead, dirtyChanged, chooseAfterConflict, patch, restore,
    go: (sel) => go(sel),
    refresh: () => refresh(),
    forget: (path) => { buffers.delete(path); dirtyChanged(); },
    closeForm: () => { state.form = null; dirtyChanged(); },
  };

  // ---- loading ----
  async function load() {
    try {
      const next = await get('harness', { project: projectId });
      if (dead) return;
      loadedAt = Date.now();
      // Nothing new: leave the page as it is, so focus and open menus survive a live refresh.
      const seen = JSON.stringify(next);
      if (seen === state.seen && !state.error) { current?.check?.(); return; }
      state.data = next;
      state.seen = seen;
      state.error = null;
    } catch (e) {
      if (dead) return;
      state.error = e.data?.code === 'harness.project' ? t('hn_gone') : errorText(e);
    }
    renderHead();
    renderList();
    if (!state.data) renderDetail();
    else if (current?.update) current.update();
    else if (!current) renderDetail();
    current?.check?.();
  }

  function refresh() {
    if (loading) { again = true; return loading; }
    loading = load().finally(() => {
      loading = null;
      if (again && !dead) { again = false; refresh(); }
    });
    return loading;
  }

  // ---- header ----
  function renderHead() {
    const d = state.data;
    const projects = store.projects();
    const picker = h('select', { 'aria-label': t('hn_project'), class: 'hn-project' }, projects.map((p) => h('option', { value: p.id, text: p.name })));
    picker.value = projectId;
    picker.addEventListener('change', () => { const id = picker.value; picker.value = projectId; openOther(id); });
    const act = (label, name, run, extra = '') => h('button', { type: 'button', class: 'btn hn-tool ' + extra, title: label, 'aria-label': label, onclick: run }, icon(name), h('span', { text: label }));
    head.replaceChildren(...[
      h('h1', { text: t('hn_title') }),
      projects.length > 1 ? picker : null,
      h('span', { class: 'spacer' }),
      d?.writable ? act(t('hn_new'), 'plus', () => create('skill')) : null,
      act(t('hn_history'), 'hn-clock', () => go({ type: 'history' })),
      act(t('hn_trash'), 'trash', () => go({ type: 'trash' })),
      iconButton('refresh', t('hn_refresh'), () => refresh()),
    ].filter(Boolean));
    const notes = [];
    if (d && !d.user.writable && d.writable) notes.push(t('hn_userReadOnly', { reason: t('hn_reason_' + camel(d.user.reason || 'not-enabled')) }));
    if (d && !d.writable) notes.push(t('hn_filesReadOnly'));
    if (d?.truncated) notes.push(t('hn_truncated'));
    if (d && state.error) notes.push(state.error); // what is shown is the last answer
    banner.replaceChildren(...notes.map((text) => h('p', { text })));
    banner.hidden = !notes.length;
  }

  // ---- list ----
  function warningTarget(w) {
    const p = w.path || '';
    if (p === '~/.claude.json' || w.code.startsWith('mcp') || (w.code === 'committed-secret' && p.endsWith('.mcp.json'))) return { type: 'mcp' };
    if (w.code.startsWith('hook')) return { type: 'hooks' };
    if (PERMISSION_CODES.test(w.code)) return { type: 'permissions' };
    if (!p || p.endsWith('/')) return { type: 'overview' };
    return { type: 'doc', path: p, goto: w.line ? { line: w.line, column: w.column } : null };
  }

  const selKey = (sel) => (sel.type === 'doc' ? 'doc:' + sel.path : sel.type === 'hook-form' ? 'hook:' + (sel.hook?.id || 'new') : sel.type === 'mcp-form' ? 'mcp:' + (sel.server?.name || 'new') : sel.type);

  function row({ key, main, sub, chips = [], mark = null, sel, path, mono = false }) {
    const selected = key === selKey(state.sel) || (state.sel.type === 'doc' && path === state.sel.path);
    return h('button', {
      type: 'button', class: 'hn-item' + (selected ? ' is-selected' : ''), 'data-nav': '', 'data-key': key, 'data-path': path,
      'aria-current': selected ? 'true' : null, onclick: () => go(sel),
    },
    h('span', { class: 'hn-item-mark' }, mark),
    h('span', { class: 'hn-item-text' }, h('span', { class: 'hn-item-main' + (mono ? ' mono' : ''), text: main }), sub ? h('span', { class: 'hn-item-sub', text: sub }) : null),
    h('span', { class: 'hn-item-chips' }, chips),
    path ? h('span', { class: 'hn-unsaved', title: t('hn_unsaved'), hidden: !isDirty(buffers.get(path)) }, h('span', { class: 'hn-sr', text: t('hn_unsaved') })) : null);
  }

  const chip = (text, cls = '') => h('span', { class: 'chip ' + cls, text });

  // `whole` is a first row that opens the section as a page (hooks, servers).
  function section(title, rows, { add = null, count = rows.length, whole = null } = {}) {
    return h('section', { class: 'hn-section', 'aria-label': title },
      h('div', { class: 'hn-section-head' },
        h('h3', { text: title }),
        h('span', { class: 'hn-count', text: count || '' }),
        h('span', { class: 'spacer' }),
        add ? iconButton('plus', `${t('hn_new')}: ${title}`, add, 'hn-add') : null),
      whole,
      rows.length ? rows : whole ? null : h('p', { class: 'hn-empty muted', text: t('hn_none') }));
  }

  const shortName = (x, key) => {
    if (key === 'skills' || key === 'agents') return x.name || x.path.split('/').pop().replace(/\.md$/, '');
    if (key === 'commands') return '/' + x.command;
    if (key === 'rules') return x.path.replace(/^(~\/)?\.claude\/rules\//, '');
    return x.path;
  };

  function docRow(x, key) {
    const chips = [];
    if (x.scope !== 'project') chips.push(scopeChip(x.scope));
    if (x.load && x.load !== 'launch') chips.push(chip(t('hn_load_' + x.load.replace('-', ''))));
    if (x.shadowedBy) chips.push(chip(t('hn_shadowed'), 'warn'));
    if (x.override?.value === 'off') chips.push(chip(t('hn_off'), 'warn'));
    else if (x.modelInvocable === false) chips.push(chip(t('hn_manualOnly')));
    const sub = key === 'memory' ? x.title : key === 'rules' ? (x.paths?.join(', ') || x.title) : x.description || x.title;
    return row({ key: 'doc:' + x.path, path: x.path, main: shortName(x, key), sub, chips, mark: validityMark(x.problems), sel: { type: 'doc', path: x.path }, mono: key === 'memory' || key === 'rules' });
  }

  function newMemory() {
    const has = (p) => state.data.memory.some((m) => m.path === p);
    const path = !has('CLAUDE.md') ? 'CLAUDE.md' : !has('CLAUDE.local.md') ? 'CLAUDE.local.md' : '.claude/CLAUDE.md';
    go({ type: 'doc', path });
  }

  function renderList() {
    const d = state.data;
    list.setAttribute('aria-label', t('hn_title'));
    if (!d) { list.replaceChildren(); return; }
    const scroll = list.scrollTop;
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const out = [];
    if (d.warnings.length) {
      const sorted = [...d.warnings].sort((a, b) => (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1));
      const shown = state.allWarnings ? sorted : sorted.slice(0, WARNINGS_SHOWN);
      const rows = shown.map((w, i) => h('button', { type: 'button', class: 'hn-item hn-warning', 'data-nav': '', 'data-key': 'w:' + i, onclick: () => go(warningTarget(w)) },
        h('span', { class: 'hn-item-mark' }, validityMark([w]) || h('span', { class: 'hn-mark', 'aria-hidden': 'true' })),
        h('span', { class: 'hn-item-text' }, h('span', { class: 'hn-item-main', text: problemText(w) }),
          h('span', { class: 'hn-item-sub mono', text: (w.path || '') + (w.line ? `:${w.line}` : '') }))));
      if (sorted.length > WARNINGS_SHOWN) {
        rows.push(h('button', { type: 'button', class: 'hn-link hn-more-warnings', 'data-nav': '', 'data-key': 'w:more', text: state.allWarnings ? t('hn_showLess') : t('hn_showAll', { n: sorted.length }), onclick: () => { state.allWarnings = !state.allWarnings; renderList(); } }));
      }
      out.push(h('section', { class: 'hn-section hn-warnings', 'aria-label': t('hn_warnings') },
        h('div', { class: 'hn-section-head' }, h('h3', { text: t('hn_warnings') }), h('span', { class: 'hn-count', text: sorted.length })), rows));
    }
    for (const [key, kind] of DOC_SECTIONS) {
      const add = !d.writable ? null : key === 'memory' ? newMemory : () => create(kind);
      out.push(section(t('hn_s_' + key), d[key].map((x) => docRow(x, key)), { add }));
    }
    const allOff = d.hooks.length > 0 && d.hooks.every((x) => x.disabled);
    out.push(section(t('hn_s_hooks'), d.hooks.map((x) => row({
      key: 'hook:' + x.id, main: x.event + (x.matcher ? ` (${x.matcher})` : ''), sub: markers.show(x.summary || ''),
      chips: [x.scope !== 'project' ? scopeChip(x.scope) : null, x.disabled ? chip(t('hn_off'), 'warn') : null], mark: validityMark(x.problems),
      sel: x.writable ? { type: 'hook-form', hook: x, key: 'hook:' + x.id } : { type: 'hooks' },
    })), {
      add: writableSettings().length ? () => go({ type: 'hook-form', hook: null, key: 'hook:new' }) : null,
      whole: row({ key: 'hooks', main: t('hn_allHooks'), sub: allOff ? t('hn_hooksAllOff') : null, sel: { type: 'hooks' } }),
    }));
    out.push(section(t('hn_s_mcp'), d.mcp.map((x) => row({
      key: 'mcp:' + x.name, main: x.name, sub: markers.show(x.url || [x.command, ...(x.args || [])].join(' ')),
      chips: [scopeChip(x.scope), x.disabled || !x.effective ? chip(t('hn_off'), 'warn') : null], mark: validityMark(x.problems),
      sel: x.editable ? { type: 'mcp-form', server: x, key: 'mcp:' + x.name } : { type: 'mcp' }, mono: true,
    })), {
      add: settingsFile('.mcp.json')?.writable ? () => go({ type: 'mcp-form', server: null, key: 'mcp:new' }) : null,
      whole: row({ key: 'mcp', main: t('hn_allServers'), sub: d.mcp.length ? t('hn_activeOf', { n: d.mcp.filter((x) => x.effective).length, total: d.mcp.length }) : null, sel: { type: 'mcp' } }),
    }));
    const eff = d.permissions.effective;
    out.push(section(t('hn_s_permissions'), [row({
      key: 'permissions', main: t('hn_effective'), sub: t('hn_ruleCounts', { a: eff.allow.length, k: eff.ask.length, d: eff.deny.length }),
      chips: eff.defaultMode ? [chip(eff.defaultMode.value, eff.defaultMode.value === 'bypassPermissions' ? 'warn' : '')] : [], sel: { type: 'permissions' },
    })], { count: 0 }));
    out.push(section(t('hn_s_settings'), d.settings.filter((f) => f.exists || f.writable).map((f) => row({
      key: 'doc:' + f.path, path: f.path, main: f.path, mono: true, sub: f.exists ? null : t('hn_newFile'),
      chips: [f.scope !== 'project' ? scopeChip(f.scope) : null], mark: validityMark(f.problems), sel: { type: 'doc', path: f.path },
    }))));
    if (d.plugins.length) {
      out.push(h('section', { class: 'hn-section', 'aria-label': t('hn_s_plugins') },
        h('div', { class: 'hn-section-head' }, h('h3', { text: t('hn_s_plugins') }), h('span', { class: 'hn-count', text: d.plugins.length })),
        h('ul', { class: 'hn-plugins' }, d.plugins.map((p) => h('li', {}, h('span', { class: 'mono', text: p.name }), p.enabled === false ? chip(t('hn_off'), 'warn') : null)))));
    }
    list.replaceChildren(...out);
    list.scrollTop = scroll;
    roving(focused && list.querySelector(`[data-key="${CSS.escape(focused)}"]`));
    if (focused) list.querySelector('[data-nav][tabindex="0"]')?.focus();
  }

  // One tab stop for the whole list; arrows move inside it.
  function roving(target) {
    const items = [...list.querySelectorAll('[data-nav]')];
    const chosen = target || items.find((x) => x.classList.contains('is-selected')) || items[0];
    for (const x of items) x.tabIndex = x === chosen ? 0 : -1;
  }

  list.addEventListener('keydown', (e) => {
    const items = [...list.querySelectorAll('[data-nav]')];
    const i = items.indexOf(document.activeElement);
    const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
    if (i < 0 || next === undefined) return;
    e.preventDefault();
    const target = items[Math.max(0, Math.min(items.length - 1, next))];
    roving(target);
    target.focus();
  });

  // ---- detail ----
  function overview() {
    const el = h('div', { class: 'hn-view' });
    const paint = () => {
      const d = state.data;
      const eff = d.permissions.effective;
      const off = d.hooks.length && d.hooks.every((x) => x.disabled);
      const active = d.mcp.filter((x) => x.effective).length;
      const rows = [
        [t('hn_defaultMode'), eff.defaultMode ? `${eff.defaultMode.value} (${eff.defaultMode.source})` : t('hn_modeNone'), 'permissions'],
        [t('hn_effective'), t('hn_ruleCounts', { a: eff.allow.length, k: eff.ask.length, d: eff.deny.length }), 'permissions'],
        [t('hn_ov_hooks'), `${d.hooks.length}${off ? ` · ${t('hn_hooksAllOff')}` : ''}`, 'hooks'],
        [t('hn_ov_servers'), t('hn_activeOf', { n: active, total: d.mcp.length }), 'mcp'],
      ];
      el.replaceChildren(detailHead(t('hn_overview'), {}), h('div', { class: 'hn-body' },
        h('dl', { class: 'hn-facts-table' }, rows.map(([label, value, to]) => [h('dt', { text: label }), h('dd', {}, h('button', { type: 'button', class: 'hn-link', text: value, onclick: () => go({ type: to }) }))])),
        d.warnings.length ? null : h('p', { class: 'muted', text: t('hn_allGood') })));
    };
    paint();
    return { el, update: paint };
  }

  function trashView() {
    const el = h('div', { class: 'hn-view' });
    const paint = async () => {
      let items = [];
      let error = null;
      try { ({ items } = await get('harness/trash', { project: projectId })); } catch (e) { error = errorText(e); }
      el.replaceChildren(detailHead(t('hn_trash'), {}), h('div', { class: 'hn-body' },
        error ? stateNote(error) : !items.length ? stateNote(t('hn_trashEmpty')) : h('ul', { class: 'hn-log' }, items.map((x) => h('li', {},
          h('span', { class: 'hn-log-main' }, h('code', { text: x.path }), h('span', { class: 'muted', text: [whenText(x.at), x.directory ? t('hn_folder') : null].filter(Boolean).join(' · ') })),
          scopeChip(x.scope),
          button(t('hn_restore'), () => restore(x), { icon: 'restore', kind: 'hn-mini' }))))));
    };
    paint();
    return { el, update: paint };
  }

  function historyView() {
    const el = h('div', { class: 'hn-view' });
    const paint = async () => {
      let entries = [];
      let error = null;
      try { ({ entries } = await get('harness/audit', { project: projectId })); } catch (e) { error = errorText(e); }
      el.replaceChildren(detailHead(t('hn_history'), {}), h('div', { class: 'hn-body' },
        error ? stateNote(error) : !entries.length ? stateNote(t('hn_historyEmpty')) : h('ul', { class: 'hn-log' }, entries.map((x) => h('li', {},
          h('span', { class: 'hn-log-main' }, h('span', {}, h('strong', { text: t('hn_a_' + x.action) }), ' ', h('code', { text: x.path })),
            h('span', { class: 'muted', text: [whenText(x.at), x.ops ? [].concat(x.ops).join(', ') : null, x.user || x.address].filter(Boolean).join(' · ') })),
          scopeChip(x.scope))))));
    };
    paint();
    return { el, update: paint };
  }

  const VIEWS = {
    overview: () => overview(),
    doc: (sel) => documentView(app, sel.path),
    hooks: () => hooksView(app),
    'hook-form': (sel) => hookForm(app, sel),
    mcp: () => mcpView(app),
    'mcp-form': (sel) => mcpForm(app, sel),
    permissions: () => permissionsView(app),
    trash: () => trashView(),
    history: () => historyView(),
  };

  function renderDetail() {
    current?.destroy?.();
    current = null;
    if (!state.data) {
      detail.replaceChildren(state.error ? stateNote(state.error, button(t('hn_retry'), () => refresh())) : stateNote(t('hn_loading')));
      root.classList.add('is-detail');
      return;
    }
    root.classList.toggle('is-detail', state.sel.type !== 'overview');
    current = VIEWS[state.sel.type](state.sel);
    detail.replaceChildren(current.el);
  }

  const narrow = () => list.offsetParent === null || detail.offsetParent === null;

  async function go(sel) {
    if (state.form && selKey(sel) !== state.form.key) {
      if (state.form.dirty && !await askDialog({ title: t('hn_discardTitle'), okLabel: t('hn_discard'), danger: true })) return;
      state.form = null;
      dirtyChanged();
    }
    state.sel = sel;
    if (sel.type === 'doc' && sel.goto) buffer(sel.path).goto = sel.goto;
    renderDetail();
    renderList();
    if (narrow() && sel.type !== 'overview' && !detail.contains(document.activeElement)) detail.querySelector('h2')?.focus({ preventScroll: true });
  }

  async function back() {
    const from = selKey(state.sel);
    if (state.sel.type === 'hook-form') { await current.cancel?.(); return; }
    if (state.sel.type === 'mcp-form') { await current.cancel?.(); return; }
    await go({ type: 'overview' });
    const target = list.querySelector(`[data-key="${CSS.escape(from)}"]`);
    roving(target);
    target?.focus();
  }

  detail.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && narrow() && !e.target.closest('input, textarea, select')) { e.preventDefault(); back(); }
  });

  // Save from anywhere in the view; the editor handles its own keys first.
  root.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || !isMod(e) || e.key.toLowerCase() !== 's') return;
    e.preventDefault();
    if (current?.save) current.save();
    else detail.querySelector('form')?.requestSubmit();
  });

  // ---- create ----
  async function create(kind) {
    try {
      state.starters ||= (await get('harness/starters')).starters;
    } catch (e) {
      toast(errorText(e), 'error');
      return;
    }
    createItemDialog({
      starters: state.starters, kind, userWritable: !!state.data?.user.writable, errorText,
      submit: async ({ kind: k, starter, name, description, scope }) => {
        const res = await api.post('harness/item/create', { kind: k, starter, name, description: description || undefined, scope: scope === 'user' ? 'user' : undefined });
        toast(t('hn_created', { path: res.path }), 'success');
        await refresh();
        go({ type: 'doc', path: res.path });
      },
    });
  }

  // ---- live ----
  const offLive = subscribe('harness', (e) => { if (!e || e.project === projectId || e.scope === 'user') refresh(); });
  const visible = () => root.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true }) ?? true;
  const onFocus = () => { if (document.visibilityState === 'visible' && Date.now() - loadedAt > 2000 && visible()) refresh(); };
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onFocus);
  // Coming back to this tab: files may have been edited in a terminal meanwhile. The workbench
  // shows a tab by changing the class of its container.
  let wasShown = true;
  const shown = new MutationObserver(() => {
    const now = visible();
    if (now && !wasShown) onFocus();
    wasShown = now;
  });
  const container = root.closest('.content');
  if (container) shown.observe(container, { attributes: true, attributeFilter: ['class'] });
  const offProjects = store.on('projects', renderHead);
  const offLang = onLang(() => {
    const inside = root.contains(document.activeElement);
    current?.destroy?.();
    current = null;
    renderHead();
    renderList();
    renderDetail();
    if (inside) root.querySelector('button, [tabindex="0"]')?.focus({ preventScroll: true });
  });

  renderHead();
  renderDetail();
  refresh();

  return {
    canClose() {
      const unsaved = [...buffers.values()].filter(isDirty).map((b) => b.path);
      if (!unsaved.length && !state.form?.dirty) return true;
      return askDialog({ title: t('hn_discardTitle'), body: unsaved.length ? unsaved.join(', ') : undefined, okLabel: t('hn_discard'), danger: true }).then((yes) => !!yes);
    },
    go,
    destroy() {
      dead = true;
      offLive();
      offProjects?.();
      offLang();
      shown.disconnect();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      current?.destroy?.();
      root.replaceChildren();
    },
  };
}
