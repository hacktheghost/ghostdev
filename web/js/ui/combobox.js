// Text field with a filtered suggestion list (ARIA combobox). Free text stays allowed.
// Options: { value, group?, text?, hint?, detail?, out? }; `text` is shown instead of the value,
// `hint` after it, `detail` on a line below, `out` marks one that can be chosen but will not work now.
import { h, setText } from '../core/dom.js';
import { fold } from '../core/format.js';

let uid = 0;

// `suggest`: nothing is chosen until an arrow key or a click does, so Enter keeps what was typed,
// and with nothing to suggest there is no list.
export function combobox(input, { label, getOptions, onPick, suggest = false }) {
  const id = 'cb-' + (++uid);
  // In the top layer: a dialog around the field would clip it, and move what is fixed in it.
  const list = h('div', { class: 'combo-list', role: 'listbox', id, 'aria-label': label, hidden: true, popover: 'manual' });
  const wrap = h('div', { class: 'combo' });
  input.replaceWith(wrap);
  wrap.append(input, list);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', id);
  input.setAttribute('aria-expanded', 'false');
  input.autocomplete = 'off';
  let shown = [];
  const none = suggest ? -1 : 0; // the option that is active before anybody moves
  let active = -1;
  let typed = false;

  function render() {
    const query = typed ? fold(input.value.trim()) : '';
    shown = getOptions().filter((o) => fold(o.text ? o.value + ' ' + o.text : o.value).includes(query)).slice(0, 80);
    active = Math.max(none, Math.min(active, shown.length - 1));
    let group = null;
    const nodes = [];
    shown.forEach((option, i) => {
      if (option.group && option.group !== group) {
        group = option.group;
        nodes.push(h('div', { class: 'combo-group', role: 'presentation', text: group }));
      }
      const item = h('div', { class: 'combo-item' + (i === active ? ' active' : '') + (option.out ? ' is-out' : ''), role: 'option', id: id + '-' + i, 'aria-selected': String(option.value === input.value) });
      if (option.text || option.hint) item.append(h('span', { class: 'combo-text', text: option.text || option.value }), h('span', { class: 'combo-hint', text: option.hint || '' }));
      else setText(item, option.value);
      if (option.detail) item.append(h('span', { class: 'combo-detail', text: option.detail }));
      // Keeps focus in the field while picking with the pointer.
      item.addEventListener('pointerdown', (e) => e.preventDefault());
      item.addEventListener('click', () => pick(i));
      nodes.push(item);
    });
    list.replaceChildren(...nodes);
    list.classList.toggle('is-empty', suggest && !shown.length);
    if (active >= 0 && shown.length) input.setAttribute('aria-activedescendant', id + '-' + active);
    else input.removeAttribute('aria-activedescendant');
    reveal();
  }
  const reveal = () => list.querySelector('.combo-item.active')?.scrollIntoView({ block: 'nearest' });
  function place() {
    const box = input.getBoundingClientRect();
    const below = window.innerHeight - box.bottom - 8;
    const above = box.top - 8;
    const up = below < 180 && above > below;
    // Hints need room that a narrow field does not have.
    const width = shown.some((o) => o.hint) ? Math.max(box.width, Math.min(360, window.innerWidth - 16)) : box.width;
    list.style.left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8)) + 'px';
    list.style.width = width + 'px';
    list.style.maxHeight = Math.min(260, up ? above : below) + 'px';
    list.style.top = up ? 'auto' : box.bottom + 2 + 'px';
    list.style.bottom = up ? window.innerHeight - box.top + 2 + 'px' : 'auto';
  }
  function open() {
    if (list.hidden) {
      typed = false;
      list.hidden = false;
      if (list.isConnected) list.showPopover();
      input.setAttribute('aria-expanded', 'true');
      active = Math.max(none, getOptions().findIndex((o) => o.value === input.value));
    }
    render();
    place();
    reveal(); // the list has its height only now
  }
  function close() {
    if (list.matches(':popover-open')) list.hidePopover();
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
  function pick(i) {
    const option = shown[i];
    if (!option) return;
    input.value = option.value;
    close();
    onPick?.(option.value);
  }
  input.addEventListener('click', open);
  input.addEventListener('input', () => { if (list.hidden) open(); typed = true; active = none; render(); onPick?.(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) { open(); return; }
      active = active < 0 ? (e.key === 'ArrowDown' ? 0 : shown.length - 1) : (active + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % Math.max(1, shown.length);
      render();
    } else if (e.key === 'Enter' && !list.hidden && shown[active] && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      pick(active);
    } else if (e.key === 'Escape' && !list.hidden && (shown.length || !suggest)) {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') close();
  });
  input.addEventListener('blur', close);
  return { close, refresh: () => { if (!list.hidden) { render(); place(); } } };
}
