// The folder browser: walks the folders of the machine ghostdev runs on and answers with one.
// It only reads names (GET roots/browse). Whether ghostdev may use the folder is asked after it,
// where it always is: settings/roots.js, by way of folder-help.js.
import { h, icon, iconButton, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { get } from '../core/api.js';
import { keyLabel } from '../core/platform.js';
import { t } from '../i18n/index.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { sayError } from '../ui/toast.js';
import { baseName } from '../panels/files/paths.js';
import { machineOf } from '../machines/index.js';
import { coarsePointer } from '../terminal/keybar.js';
import { crumbsOf, crumbsWithin, isAbsolute, matching, moved, parentOf, sameFolder } from './browse-model.js';

const ICONS = { home: 'home', main: 'folder', allowed: 'folder', drive: 'drive', system: 'drive' };
const SAY_READING_MS = 300, SAY_SLOW_MS = 4000;
const TIMEOUT_MS = 20000; // the server gives up before
let showHidden = false; // as it was left

const placeName = ({ kind, path }) => (kind === 'allowed' ? baseName(path) : kind === 'drive' ? path.slice(0, 2) : t('br_' + kind));

/**
 * Lets the user choose a folder. start: a path to begin at. Resolves { path, allowed }, the real
 * path and whether ghostdev may use it already, or null.
 */
export function browseFolders({ start = '', title = t('br_title') } = {}) {
  if (dialogShowing('browse-folder')) return Promise.resolve(null);
  return new Promise((resolve) => {
    let at = null;       // the listing shown
    let failed = null;   // or { path, error }: the folder that could not be read
    let places = [], limited = null, rows = [], active = -1;
    let asked = 0, busy = null, timers = [], searching = null, chosen = null;

    const nav = h('nav', { class: 'br-places', 'aria-label': t('br_places') });
    const up = iconButton('up', t('br_up'), () => goUp());
    up.id = 'br-up';
    const crumbs = h('nav', { class: 'br-crumbs', 'aria-label': t('br_where') });
    const path = h('input', { type: 'text', id: 'br-path', class: 'mono', 'aria-label': t('br_path'), title: t('br_path'), spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', enterkeyhint: 'go' });
    const filter = h('input', { type: 'search', id: 'br-filter', placeholder: t('br_filter'), 'aria-label': t('br_filter'), spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off',
      role: 'combobox', 'aria-expanded': 'true', 'aria-autocomplete': 'list', 'aria-controls': 'br-list' });
    const hidden = h('input', { type: 'checkbox', id: 'br-hidden' });
    hidden.checked = showHidden;
    const list = h('div', { class: 'br-list', id: 'br-list', role: 'listbox', 'aria-label': t('br_list') });
    const state = h('div', { class: 'br-state', hidden: true });
    const count = h('p', { class: 'br-count', role: 'status' });
    const keys = h('p', { class: 'br-keys keys-hint', text: t('br_keys', { key: keyLabel('Mod+Enter') }) });
    const note = h('p', { class: 'note br-note', hidden: true });
    const target = h('p', { class: 'br-target mono' });
    const meaning = h('p', { class: 'field-hint', id: 'br-meaning' });
    const choose = h('button', { type: 'submit', class: 'btn primary', id: 'br-choose', text: t('br_choose'), 'aria-describedby': 'br-meaning' });
    const form = h('form', { class: 'form', novalidate: true },
      h('div', { class: 'br-body' }, nav,
        h('div', { class: 'br-main' },
          h('div', { class: 'br-bar' }, up, crumbs),
          h('div', { class: 'br-bar' }, path),
          h('div', { class: 'br-bar' }, filter, h('label', { class: 'br-switch' }, hidden, h('span', { text: t('br_hidden') }))),
          note, h('div', { class: 'br-view' }, list, state), h('div', { class: 'br-foot' }, count, keys))),
      h('div', { class: 'form-actions br-actions' },
        h('div', { class: 'br-choice' }, target, meaning),
        h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }), choose));
    const dialog = createDialog('modal form-dialog browse-dialog', form);
    dialog.id = 'browse-folder';
    dialog.dataset.sticky = '1';
    dialog.prepend(dialogHead(title, dialog, 'br-title'));
    dialog.setAttribute('aria-labelledby', 'br-title');
    dialog.addEventListener('close', () => { stop(); clearTimeout(searching); resolve(chosen); });

    const here = () => at?.path || failed?.path || '';
    const above = () => (at ? at.parent : limited || !failed ? null : parentOf(failed.path));
    const typedElsewhere = () => !!path.value.trim() && path.value.trim() !== here();

    function stop() {
      busy?.abort();
      busy = null;
      timers.forEach(clearTimeout);
      timers = [];
      dialog.classList.remove('is-reading');
    }

    // from: the folder to point at in the new listing, when coming back out of it.
    // find: only the folders with this in their name, for a listing too long to have them all.
    async function load(wanted, { from = null, find = '' } = {}) {
      stop();
      const mine = ++asked;
      busy = new AbortController();
      const { signal } = busy;
      const say = (key, ms) => setTimeout(() => { dialog.classList.add('is-reading'); count.classList.remove('is-cut'); setText(count, t(key)); }, ms);
      timers = [say('br_reading', SAY_READING_MS), say('br_slow', SAY_SLOW_MS), setTimeout(() => busy?.abort(), TIMEOUT_MS)];
      let answer = null, error = null;
      try {
        answer = await get('roots/browse', { path: wanted || undefined, hidden: hidden.checked, find: find || undefined, places: !places.length }, { signal });
      } catch (e) { error = e; }
      if (mine !== asked || !dialog.isConnected) return false;
      stop();
      if (error) {
        if (error.name === 'AbortError') error = { code: 'browse.slow', params: { path: wanted }, message: t('br_slow') };
        failed = { path: error.params?.path || wanted, error };
        at = null;
      } else {
        at = answer;
        failed = null;
        if (answer.places) places = answer.places;
        limited = answer.limited;
        if (!find) filter.value = '';
      }
      path.value = here();
      render(from);
      return !!at;
    }

    function goUp() {
      const to = above();
      if (to) load(to, { from: here() });
    }

    function render(from) {
      nav.replaceChildren(...places.map((place) => h('button', { type: 'button', class: 'br-place', title: place.path, 'data-kind': place.kind,
        'aria-current': sameFolder(place.path, here()) ? 'location' : null, onclick: () => load(place.path) },
      icon(ICONS[place.kind] || 'folder'), h('span', { text: placeName(place) }))));
      const way = limited ? crumbsWithin(here(), places) : crumbsOf(here());
      crumbs.replaceChildren(...way.flatMap((c, i) => {
        const last = i === way.length - 1;
        const button = h('button', { type: 'button', class: 'crumb', text: c.name, title: c.path, 'aria-current': last ? 'location' : null, onclick: () => load(c.path, { from: way[i + 1]?.path }) });
        return i && way[i - 1].name !== '/' ? [h('span', { class: 'sep', 'aria-hidden': 'true', text: here().startsWith('/') ? '/' : '\\' }), button] : [button];
      }));
      crumbs.scrollLeft = crumbs.scrollWidth;
      up.disabled = !above();
      note.hidden = !limited;
      setText(note, limited ? `${t('br_limited')} ${sayError({ ...limited, message: '' })}` : '');
      renderRows(from);
      renderChoice();
    }

    function renderRows(from = null) {
      const query = filter.value.trim();
      rows = at ? matching(at.folders, query) : [];
      active = from ? rows.findIndex((f) => sameFolder(f.path, from)) : query && rows.length ? 0 : -1;
      const projects = store.allProjects().filter((p) => !machineOf(p.id)).map((p) => p.path);
      list.replaceChildren(...rows.map((folder, i) => {
        const marks = [folder.link && t('br_link'), !folder.readable && t('br_denied')].filter(Boolean);
        const mark = projects.some((p) => sameFolder(p, folder.path)) ? t('br_project') : folder.repo ? t('root_isRepo') : '';
        const row = h('div', { class: 'br-row' + (folder.readable ? '' : ' is-denied') + (folder.hidden ? ' is-hidden' : ''), role: 'option', id: 'br-row-' + i, 'aria-selected': 'false', title: folder.path, 'data-name': folder.name },
          icon(folder.readable ? 'folder' : 'lock'), h('span', { class: 'br-name', text: folder.name }),
          marks.length ? h('span', { class: 'br-mark', text: marks.join(' · ') }) : null,
          mark ? h('span', { class: 'chip', text: mark }) : null, icon('chevron', 'br-enter'));
        // The filter keeps the keyboard while folders are opened with the pointer.
        row.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') e.preventDefault(); });
        row.addEventListener('click', () => load(folder.path));
        return row;
      }));
      if (!from) list.scrollTop = 0;
      point(active);
      renderState(query);
    }

    function point(i) {
      list.children[active]?.setAttribute('aria-selected', 'false');
      active = i;
      const row = list.children[i];
      if (row) {
        row.setAttribute('aria-selected', 'true');
        row.scrollIntoView({ block: 'nearest' });
        filter.setAttribute('aria-activedescendant', row.id);
      } else filter.removeAttribute('aria-activedescendant');
    }

    // Why there is nothing to see, and how many there are.
    function renderState(query) {
      list.hidden = !rows.length;
      state.hidden = !!rows.length;
      const say = (name, title, lines = [], buttons = []) => state.replaceChildren(icon(name), h('p', { class: 'br-state-title', text: title }), ...lines.filter(Boolean).map((text) => h('p', { text })),
        ...(buttons.length ? [h('div', { class: 'folder-actions' }, buttons.map(([label, run]) => h('button', { type: 'button', class: 'btn', text: label, onclick: run })))] : []));
      const n = (one, many, count) => t(count === 1 ? one : many, { n: count });
      if (failed) {
        say(['folder.denied', 'fs.private', 'browse.limited'].includes(failed.error.code) ? 'lock' : 'info', sayError(failed.error), [],
          [above() && [t('br_up'), goUp], [t('br_retry'), () => load(failed.path)]].filter(Boolean));
      } else if (query) say('search', t('noMatches'));
      else {
        say('folder', t('br_empty'), [at.files ? n('br_onlyFilesOne', 'br_onlyFiles', at.files) : '', at.refused ? '' : t('br_emptyHint')],
          at.hidden ? [[n('br_someHiddenOne', 'br_someHidden', at.hidden), () => hidden.click()]] : []);
      }
      setText(count, !at || !rows.length ? '' : at.cut ? t('br_cut', { n: at.folders.length, total: at.total }) : n('br_countOne', 'br_count', rows.length));
      count.classList.toggle('is-cut', !!at?.cut);
    }

    function renderChoice() {
      setText(target, here());
      target.title = here();
      const refused = at?.refused;
      setText(meaning, !at ? '' : refused ? sayError({ ...refused, message: refused.error }) : t(at.allowed ? 'br_allowed' : 'br_willAsk'));
      meaning.classList.toggle('warn', !!refused);
      choose.disabled = !typedElsewhere() && (!at || !!refused);
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      // A path was written and not opened: that is the one meant.
      if (typedElsewhere() && !await load(path.value.trim())) return;
      if (!at || at.refused) return;
      chosen = { path: at.path, allowed: at.allowed };
      dialog.close();
    });
    path.addEventListener('input', renderChoice);
    path.addEventListener('focus', () => path.select());
    path.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      load(path.value.trim()).then((ok) => { if (ok && !coarsePointer.matches) filter.focus(); });
    });
    filter.addEventListener('input', () => {
      if (!at) return;
      clearTimeout(searching);
      renderRows();
      // The rest of a cut listing is on the server; so is all of it, once this is empty again.
      if (at.cut || at.found) searching = setTimeout(async () => { if (at && await load(at.path, { find: filter.value.trim() })) at.found = !!filter.value.trim(); }, 180);
    });
    filter.addEventListener('keydown', (e) => {
      if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      const to = moved(e.key, active, rows.length);
      if (to !== null) point(to);
      else if (e.key === 'Enter') { if (rows[active]) load(rows[active].path); }
      else if (e.key === 'ArrowRight' && rows[active] && filter.selectionStart === filter.value.length) load(rows[active].path);
      else if ((e.key === 'Backspace' || e.key === 'ArrowLeft') && !filter.value) { if (!e.repeat) goUp(); }
      else if (e.key === 'Escape' && filter.value) { filter.value = ''; filter.dispatchEvent(new Event('input')); }
      else return;
      e.preventDefault();
    });
    dialog.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!choose.disabled) form.requestSubmit(); }
    });
    hidden.addEventListener('change', () => { showHidden = hidden.checked; load(here()); });

    openDialog(dialog);
    if (!coarsePointer.matches) filter.focus();
    // A path that was being written may not be one yet: then from the home folder.
    const first = start.trim();
    load(first).then((ok) => { if (!ok && first && dialog.open && (!isAbsolute(first) || failed?.error.code !== 'folder.denied')) load(''); });
  });
}
