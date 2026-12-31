// Command palette: workspaces, sessions, projects, panels and commands, recent first.
import { h, icon, setAttr } from '../core/dom.js';
import { agentMark } from '../agents/index.js';
import { readStore, writeStore } from '../core/settings.js';
import { t } from '../i18n/index.js';
import { closeThen, createDialog, dialogShowing, openDialog } from '../ui/dialog.js';
import { closePopovers } from '../ui/menu.js';
import { fuzzy } from './fuzzy.js';

const RECENT = 'ghost.dev.recent';
const LIMIT = 50;

export const recent = () => readStore(RECENT, []) || [];
export function remember(id) {
  const list = recent().filter((x) => x !== id);
  list.unshift(id);
  writeStore(RECENT, list.slice(0, 20));
}

let source = () => [];
// The headings of the actions, in order; an action says which with `section`.
const SECTIONS = [['create', 'grp_create'], ['open', 'grp_open'], ['here', 'grp_here'], ['agents', 'grp_agents'], ['panels', 'grp_panels'], ['windows', 'grp_windows'], ['settings', 'settings']];
// items: { id, group, section?, title, subtitle?, keywords?, dot?, icon?, hint?, urgent?, current?, run }
export const setPaletteSource = (fn) => { source = fn; };
// Optional modules add entries of their own, whoever provides the main list.
const extras = [];
export const addPaletteSource = (fn) => extras.push(fn);

export const paletteOpen = () => dialogShowing('palette');
export function closePalette() {
  document.getElementById('palette')?.close();
}

function marked(text, positions) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const hit = positions.includes(i);
    let j = i + 1;
    while (j < text.length && positions.includes(j) === hit) j++;
    out.push(hit ? h('mark', { text: text.slice(i, j) }) : document.createTextNode(text.slice(i, j)));
    i = j;
  }
  return out;
}

// With nothing typed: recent, what needs you, what failed, workspaces, sessions and actions.
function browse(items) {
  const byId = new Map(items.map((x) => [x.id, x]));
  const used = new Set();
  const out = [];
  const section = (title, list) => {
    const fresh = list.filter((x) => x && !used.has(x.id));
    if (!fresh.length) return;
    out.push({ header: title });
    for (const x of fresh) { used.add(x.id); out.push({ item: x, positions: [] }); }
  };
  section(t('paletteRecent'), recent().map((id) => byId.get(id)).filter((x) => x && !x.current).slice(0, 5));
  section(t('paletteNeedsYou'), items.filter((x) => x.urgent && !x.current));
  section(t('paletteFailed'), items.filter((x) => x.failed && !x.current));
  section(t('workspaces'), items.filter((x) => x.group === 'workspace' && !x.current).slice(0, 8));
  section(t('sessions'), items.filter((x) => x.group === 'session' && !x.current).slice(0, 8));
  // What crews and companies made comes after what the user did, and only a few of them.
  section(t('scp_missions'), items.filter((x) => x.group === 'mission' && !x.current).slice(0, 4));
  section(t('scp_companies'), items.filter((x) => x.group === 'company' && !x.current).slice(0, 4));
  const actions = items.filter((x) => x.group === 'action');
  for (const [id, title] of SECTIONS) section(t(title), actions.filter((x) => x.section === id));
  section(t('paletteActions'), actions);
  return out;
}

function search(items, query) {
  const order = recent();
  const hits = [];
  for (const item of items) {
    const title = fuzzy(query, item.title);
    const other = title ? null : fuzzy(query, [item.title, item.subtitle, item.keywords].filter(Boolean).join(' '));
    if (!title && !other) continue;
    const at = order.indexOf(item.id);
    const score = (title ? title.score + 4 : other.score * 0.5) + (at >= 0 ? Math.max(1, 5 - at) : 0) + (item.urgent ? 2 : 0) - (item.current ? 3 : 0);
    hits.push({ item, positions: title ? title.positions : [], score });
  }
  return hits.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title)).slice(0, LIMIT);
}

export function openPalette() {
  if (paletteOpen()) return;
  closePopovers();
  const items = [source(), ...extras.map((fn) => fn())].flat();
  let rows = [];
  let active = 0;

  const input = h('input', { type: 'text', id: 'palette-input', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'palette-list', 'aria-autocomplete': 'list', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: t('paletteSearch'), 'aria-label': t('paletteSearch') });
  const list = h('div', { id: 'palette-list', class: 'palette-list', role: 'listbox', 'aria-label': t('commandPalette') });
  const dialog = createDialog('modal palette', input, list);
  dialog.id = 'palette';
  dialog.setAttribute('aria-label', t('commandPalette'));

  function run(row) {
    const item = row?.item;
    if (!item) return;
    remember(item.id);
    closeThen(dialog, item.run);
  }

  function setActive(index, scroll = true) {
    const options = rows.filter((r) => r.item);
    if (!options.length) { input.removeAttribute('aria-activedescendant'); return; }
    active = (index + options.length) % options.length;
    options.forEach((r, i) => setAttr(r.el, 'aria-selected', i === active ? 'true' : 'false'));
    input.setAttribute('aria-activedescendant', options[active].el.id);
    if (scroll) options[active].el.scrollIntoView({ block: 'nearest' });
  }

  function render() {
    const query = input.value.trim();
    rows = query ? search(items, query) : browse(items);
    let n = 0;
    list.replaceChildren(...rows.map((row) => {
      if (row.header) return h('div', { class: 'palette-group', role: 'presentation', text: row.header });
      const { item } = row;
      const lead = item.dot ? h('span', { class: 'dot st-' + item.dot }) : icon(item.icon || 'command');
      const el = h('div', { class: 'palette-item', role: 'option', id: 'po-' + n++, 'aria-selected': 'false' },
        h('span', { class: 'palette-lead' }, lead),
        item.agent ? agentMark(item.agent, 'small') : null,
        h('span', { class: 'palette-title' }, marked(item.title, row.positions)),
        item.subtitle ? h('span', { class: 'palette-sub', text: item.subtitle }) : null,
        item.hint ? h('kbd', { text: item.hint }) : null);
      // Only real pointer movement moves the selection, not the list appearing under it.
      el.addEventListener('pointermove', () => { const i = rows.filter((r) => r.item).findIndex((r) => r.el === el); if (i !== active) setActive(i, false); });
      el.addEventListener('pointerdown', (e) => e.preventDefault());
      el.addEventListener('click', () => run(row));
      row.el = el;
      return el;
    }));
    if (!rows.length) list.append(h('p', { class: 'muted pad', text: t('noMatches') }));
    list.scrollTop = 0;
    setActive(0, false);
  }

  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) setActive(active + 1);
    else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) setActive(active - 1);
    else if (e.key === 'PageDown') setActive(Math.min(active + 8, rows.filter((r) => r.item).length - 1));
    else if (e.key === 'PageUp') setActive(Math.max(active - 8, 0));
    else if (e.key === 'Enter') run(rows.filter((r) => r.item)[active]);
    else return;
    e.preventDefault();
  });

  render();
  openDialog(dialog);
  input.focus();
}
