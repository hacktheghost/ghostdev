// Text field with a filtered suggestion list (ARIA combobox). Free text stays allowed.
// Options: { value, group?, text?, hint? }; `text` is shown instead of the value, `hint` after it.
import { h, setText } from '../core/dom.js';
import { fold } from '../core/format.js';

let uid = 0;

export function combobox(input, { label, getOptions, onPick }) {
  const id = 'cb-' + (++uid);
  const list = h('div', { class: 'combo-list', role: 'listbox', id, 'aria-label': label, hidden: true });
  const wrap = h('div', { class: 'combo' });
  input.replaceWith(wrap);
  wrap.append(input, list);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', id);
  input.setAttribute('aria-expanded', 'false');
  input.autocomplete = 'off';
  let shown = [];
  let active = -1;
  let typed = false;

  function render() {
    const query = typed ? fold(input.value.trim()) : '';
    shown = getOptions().filter((o) => fold(o.text ? o.value + ' ' + o.text : o.value).includes(query)).slice(0, 80);
    active = Math.max(0, Math.min(active, shown.length - 1));
    let group = null;
    const nodes = [];
    shown.forEach((option, i) => {
      if (option.group && option.group !== group) {
        group = option.group;
        nodes.push(h('div', { class: 'combo-group', role: 'presentation', text: group }));
      }
      const item = h('div', { class: 'combo-item' + (i === active ? ' active' : ''), role: 'option', id: id + '-' + i, 'aria-selected': String(option.value === input.value) });
      if (option.text || option.hint) item.append(h('span', { class: 'combo-text', text: option.text || option.value }), h('span', { class: 'combo-hint', text: option.hint || '' }));
      else setText(item, option.value);
      // Keeps focus in the field while picking with the pointer.
      item.addEventListener('pointerdown', (e) => e.preventDefault());
      item.addEventListener('click', () => pick(i));
      nodes.push(item);
    });
    list.replaceChildren(...nodes);
    if (active >= 0 && shown.length) input.setAttribute('aria-activedescendant', id + '-' + active);
    else input.removeAttribute('aria-activedescendant');
    list.querySelector('.combo-item.active')?.scrollIntoView({ block: 'nearest' });
  }
  function place() {
    const box = input.getBoundingClientRect();
    const below = window.innerHeight - box.bottom - 8;
    const above = box.top - 8;
    const up = below < 180 && above > below;
    list.style.left = box.left + 'px';
    list.style.width = box.width + 'px';
    list.style.maxHeight = Math.min(260, up ? above : below) + 'px';
    list.style.top = up ? '' : box.bottom + 2 + 'px';
    list.style.bottom = up ? window.innerHeight - box.top + 2 + 'px' : '';
  }
  function open() {
    if (list.hidden) {
      typed = false;
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      active = Math.max(0, getOptions().findIndex((o) => o.value === input.value));
    }
    render();
    place();
  }
  function close() {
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
  input.addEventListener('input', () => { if (list.hidden) open(); typed = true; active = 0; render(); onPick?.(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) { open(); return; }
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % Math.max(1, shown.length);
      render();
    } else if (e.key === 'Enter' && !list.hidden && shown[active] && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      pick(active);
    } else if (e.key === 'Escape' && !list.hidden) {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') close();
  });
  input.addEventListener('blur', close);
  return { close, refresh: () => { if (!list.hidden) { render(); place(); } } };
}
