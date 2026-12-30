// The settings: a dialog with a list of sections and a search field; on a phone a full-screen
// sheet that shows the list, then one section. What is in a section belongs to its own module.
//
// To add a section, from any module, at any time (its strings must be loaded):
//   registerSection({ id: 'folders', title: 'fold_title', icon: 'folder', order: 95, build: (body) => body.append(...) });
// `title` is an i18n key. Optional: `shown()` runs each time the section comes into view (read
// the server there), `when()` says whether there is anything to show. The markup of the first
// sections is in index.html, as <section id="settings-ID">. Its rows are the children of the
// section (or of a .set-group in it): what the search shows or leaves out, by their text or, for
// a row that is mostly prose, by its data-names.
import { $, h, icon, setAttr, setText } from '../core/dom.js';
import { lang, onLang, t } from '../i18n/index.js';
import { addPaletteSource } from '../palette/index.js';
import { closeThen, openDialog, wireDialog } from '../ui/dialog.js';
import { coarsePointer, narrow } from '../terminal/keybar.js';
import { matcher } from './search.js';
import { sectionAllowed } from '../core/role.js';

const sections = [];
const scrolls = new Map(); // section -> where it was left
let current = 'general';
let page = 'list'; // phones: 'list' or 'section'
let ready = false;
let beforeOpen = () => {};
let whole = null; // while modules that add sections are loading: settles when they are done

const dialog = () => $('settings-dialog');
const search = () => $('settings-search');
const query = () => search().value.trim();
const usable = () => sections.filter((s) => sectionAllowed(s.id) && (!s.when || s.when()));
const isOpen = () => !!dialog()?.open;

export function registerSection({ id, title, icon: mark, order = 100, build, shown, when }) {
  if (sections.some((s) => s.id === id)) return null;
  let el = $('settings-' + id);
  if (!el) {
    el = h('section', { id: 'settings-' + id });
    $('settings-body').append(el);
  }
  el.className = 'set-section';
  setAttr(el, 'role', 'tabpanel');
  setAttr(el, 'aria-labelledby', 'settings-tab-' + id);
  el.prepend(h('h3', { class: 'set-title', 'data-i18n': title, text: t(title) }));
  const tab = h('button', { type: 'button', role: 'tab', class: 'set-tab', id: 'settings-tab-' + id, 'aria-controls': el.id, onclick: () => show(id) },
    icon(mark), h('span', { 'data-i18n': title, text: t(title) }), icon('chevron', 'set-tab-go'));
  sections.push({ id, title, icon: mark, order, hooks: shown ? [shown] : [], when, el, tab });
  sections.sort((a, b) => a.order - b.order);
  build?.(el);
  $('settings-nav').replaceChildren(...sections.map((s) => s.tab));
  $('settings-body').append(...sections.map((s) => s.el));
  if (ready) render();
  return el;
}

/** Puts rows in a section another module registered. */
export const addToSection = (id, ...rows) => $('settings-' + id).append(...rows);

/** Runs `fn` each time the section comes into view. */
export const onShown = (id, fn) => sections.find((s) => s.id === id).hooks.push(fn);

/** A row that leads to a dialog of its own: the settings make room for it. */
export function actionRow({ id, title, hint, label = 'set_manage', open }) {
  return h('div', { class: 'field set-action' },
    h('span', {}, h('span', { id: id + '-name', 'data-i18n': title, text: t(title) }), h('small', { 'data-i18n': hint, text: t(hint) })),
    h('button', { type: 'button', class: 'btn', id, 'aria-describedby': id + '-name', 'data-i18n': label, text: t(label), onclick: () => leaveSettings(open) }));
}

export function closeSettings() {
  if (isOpen()) dialog().close();
}
export function leaveSettings(then) {
  if (isOpen()) closeThen(dialog(), then);
  else then();
}

// ---- rows and the search ----

const rowsOf = (section) => [...section.el.children].filter((el) => !el.matches('.set-title'))
  .flatMap((el) => (el.matches('.set-group') ? [...el.children].filter((child) => child.tagName !== 'LEGEND') : [el]));
// A note says something about the row before it: they are found together.
const isNote = (el) => el.matches('.note, .field-hint');

function filter() {
  const match = matcher(query());
  let found = 0;
  for (const section of usable()) {
    const whole = match(t(section.title));
    let last = false, some = false;
    for (const row of rowsOf(section)) {
      const group = row.parentElement.matches('.set-group') ? row.parentElement.querySelector('legend')?.textContent : '';
      last = whole || (isNote(row) && last) || match(row.dataset.names || `${group || ''} ${row.textContent}`);
      row.classList.toggle('is-filtered', !last);
      if (last && !row.hidden) some = true;
    }
    for (const group of section.el.querySelectorAll('.set-group')) group.classList.toggle('is-filtered', ![...group.children].some((el) => el.tagName !== 'LEGEND' && !el.classList.contains('is-filtered')));
    section.el.hidden = !some;
    if (some) found++;
  }
  $('settings-none').hidden = found > 0;
}

function render() {
  const list = usable();
  if (!list.some((s) => s.id === current)) current = list[0]?.id;
  const searching = !!query();
  const box = dialog();
  box.classList.toggle('is-searching', searching);
  box.dataset.page = page;
  for (const s of sections) {
    const there = list.includes(s);
    const selected = s.id === current;
    s.tab.hidden = !there;
    setAttr(s.tab, 'aria-selected', selected && !searching ? 'true' : 'false');
    setAttr(s.tab, 'tabindex', selected ? '0' : '-1');
    if (searching) { if (!there) s.el.hidden = true; continue; }
    s.el.hidden = !selected;
    for (const row of s.el.querySelectorAll('.is-filtered')) row.classList.remove('is-filtered');
  }
  if (searching) filter();
  else $('settings-none').hidden = true;
  const inside = narrow.matches && page === 'section' && !searching;
  $('settings-back').hidden = !inside;
  setText($('settings-title'), t(inside ? list.find((s) => s.id === current).title : 'settings'));
}

function shownNow() {
  for (const s of usable()) if (query() ? !s.el.hidden : s.id === current) for (const fn of s.hooks) fn();
}

const keepScroll = () => { if (!query()) scrolls.set(current, $('settings-body').scrollTop); };

function show(id, { focusTab = false } = {}) {
  if (!usable().some((s) => s.id === id)) return;
  if (search().value) search().value = '';
  else keepScroll();
  const from = current;
  current = id;
  page = 'section';
  render();
  $('settings-body').scrollTop = from === id ? 0 : scrolls.get(id) || 0;
  if (focusTab) sections.find((s) => s.id === id).tab.focus();
  else if (narrow.matches) $('settings-back').focus({ preventScroll: true });
  shownNow();
}

function back() {
  keepScroll();
  page = 'list';
  render();
  sections.find((s) => s.id === current).tab.focus({ preventScroll: true });
}

// Shows a row to somebody who asked for it by name.
function point(el) {
  const row = el.closest('.field, .bg-picker, .bg-slider, .set-group > *') || el;
  row.scrollIntoView({ block: 'center' });
  row.classList.remove('is-pointed');
  void row.offsetWidth; // the animation starts again
  row.classList.add('is-pointed');
  row.addEventListener('animationend', () => row.classList.remove('is-pointed'), { once: true });
  const control = el.matches('input, select, button, textarea') ? el : row.querySelector('input, select, button, textarea');
  control?.focus({ preventScroll: true });
}

/** Opens the settings where they were left, on a section, or on one control of it (its id). */
export function openSettings(id, controlId) {
  // A list that grows while it is looked at moves under the pointer: right after the start it
  // waits for its last sections, but not for long.
  if (whole) {
    Promise.race([whole, new Promise((r) => { setTimeout(r, 1000); })]).then(() => { whole = null; openSettings(id, controlId); });
    return;
  }
  beforeOpen();
  if (id) { search().value = ''; current = id; page = 'section'; }
  else if (!isOpen() && narrow.matches) page = 'list';
  if (!isOpen()) search().value = '';
  render();
  openDialog(dialog());
  $('settings-body').scrollTop = scrolls.get(current) || 0;
  const control = controlId && $(controlId);
  if (control) point(control);
  else if (narrow.matches && page === 'section') $('settings-back').focus({ preventScroll: true });
  else sections.find((s) => s.id === current).tab.focus({ preventScroll: true });
  shownNow();
}

// ---- the palette: every section, and every single setting by its name ----

function paletteEntries() {
  return usable().flatMap((s) => {
    const name = t(s.title);
    const where = `${t('settings')} · ${name}`;
    const single = rowsOf(s).filter((row) => !row.hidden && row.matches('.field:not(.set-action), .bg-picker')).flatMap((row) => {
      const control = row.querySelector('input, select');
      const label = row.querySelector('.field-label, span span, span')?.textContent.trim();
      return control && label ? [{ id: 'set:' + (control.id || s.id + ':' + control.name), group: 'setting', title: label, subtitle: where, icon: 'settings', run: () => openSettings(s.id, control.id || undefined) }] : [];
    });
    return [{ id: 'settings:' + s.id, group: 'setting', title: `${t('settings')}: ${name}`, icon: s.icon, run: () => openSettings(s.id) }, ...single];
  });
}

export function initSurface({ onOpen, loading }) {
  beforeOpen = onOpen;
  whole = loading;
  loading.then(() => { whole = null; });
  ready = true;
  wireDialog(dialog());
  dialog().addEventListener('close', keepScroll);
  $('settings-close').addEventListener('click', closeSettings);
  $('settings-back').addEventListener('click', back);
  search().addEventListener('input', () => { render(); $('settings-body').scrollTop = 0; shownNow(); });
  $('settings-nav').addEventListener('keydown', (e) => {
    const tabs = usable().map((s) => s.id);
    const i = tabs.indexOf(document.activeElement?.id.replace('settings-tab-', ''));
    const next = { ArrowDown: tabs[(i + 1) % tabs.length], ArrowUp: tabs[(i - 1 + tabs.length) % tabs.length], Home: tabs[0], End: tabs[tabs.length - 1] }[e.key];
    if (i < 0 || !next) return;
    e.preventDefault();
    // On a phone the list is a page of its own: the arrows move in it, Enter opens.
    if (narrow.matches) { sections.find((s) => s.id === next).tab.focus(); return; }
    show(next, { focusTab: true });
  });
  dialog().addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.target === search() && search().value) {
      e.preventDefault();
      search().value = '';
      render();
    } else if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') || (e.key === '/' && !e.target.matches('input, textarea, select'))) {
      e.preventDefault();
      search().focus();
      search().select();
    }
  });
  narrow.addEventListener('change', () => { if (isOpen()) { page = 'section'; render(); } });
  onLang(() => render());
  addPaletteSource(paletteEntries);
  render();
}
