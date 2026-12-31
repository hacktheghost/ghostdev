// The tab strip of one pane group: keyed elements, keyboard support, drag start.
import { h, icon, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { contextTrigger } from '../ui/longpress.js';
import { agentMark, setMark } from '../agents/index.js';

function createTab(id, api) {
  const lead = h('span', { class: 'tab-lead' }, h('span', { class: 'dot' }));
  const mark = agentMark(null, 'small');
  const name = h('span', { class: 'tab-name' });
  const main = h('button', { type: 'button', class: 'tab-main', role: 'tab', id: 'tab-' + id, 'aria-controls': 'content-' + id }, lead, mark, name);
  const more = h('button', { type: 'button', class: 'tab-btn tab-more', tabindex: '-1' }, icon('dots'));
  const close = h('button', { type: 'button', class: 'tab-btn tab-close', tabindex: '-1' }, icon('x'));
  const el = h('div', { class: 'tab', role: 'presentation', dataset: { tab: id } }, main, more, close);
  const node = { el, lead, mark, name, main, close, more, dot: lead.firstChild, kind: null };

  main.addEventListener('click', () => api.activate(id));
  main.addEventListener('dblclick', () => (api.dblclick || api.rename)(id));
  close.addEventListener('click', () => api.close(id));
  more.addEventListener('click', () => api.menu(id, more));
  el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); api.close(id); } });
  el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  el.addEventListener('pointerdown', (e) => api.drag(e, id));
  contextTrigger(el, (x, y) => api.menu(id, x, y));
  return node;
}

function updateTab(node, id, active, api) {
  const info = api.info(id);
  if (!info) return;
  setClass(node.el, 'tab st-' + info.state + (active ? ' active' : '') + (info.kind === 'panel' ? ' panel' : '') + (info.dirty ? ' dirty' : ''));
  if (node.kind !== info.kind + ':' + (info.icon || '')) {
    node.kind = info.kind + ':' + (info.icon || '');
    node.lead.replaceChildren(info.kind === 'panel' ? icon(info.icon || 'file') : node.dot);
  }
  node.mark.hidden = !info.agent;
  if (info.agent) setMark(node.mark, info.agent);
  setClass(node.dot, 'dot st-' + info.state);
  setText(node.name, info.title);
  setAttr(node.main, 'title', info.tooltip);
  setAttr(node.main, 'aria-label', info.label || info.tooltip);
  setAttr(node.main, 'aria-selected', active ? 'true' : 'false');
  setAttr(node.main, 'tabindex', active ? '0' : '-1');
  setAttr(node.close, 'title', t(info.kind === 'panel' ? 'closeTabShort' : 'closeTab'));
  setAttr(node.close, 'aria-label', t('closeTabNamed', { name: info.title }));
  setAttr(node.more, 'aria-label', t('tabMenuNamed', { name: info.title }));
}

export function renderTabs(tablist, ids, activeId, api) {
  const nodes = reconcile(tablist, ids, (id) => id, (id) => createTab(id, api), (node, id) => updateTab(node, id, id === activeId, api));
  // Keep the active tab in view when it changes.
  if (tablist.dataset.active !== String(activeId)) {
    tablist.dataset.active = String(activeId);
    nodes.get(activeId)?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

export function wireTablist(tablist, api) {
  tablist.addEventListener('keydown', (e) => {
    const tabs = [...tablist.querySelectorAll('.tab-main')];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const id = tabs[i].closest('.tab').dataset.tab;
    let next = null;
    if (e.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
    else if (e.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
    else if (e.key === 'Home') next = tabs[0];
    else if (e.key === 'End') next = tabs[tabs.length - 1];
    else if (e.key === 'Delete') api.close(id);
    else if (e.key === 'F2') api.rename(id);
    else return;
    e.preventDefault();
    next?.focus();
  });
  // A mouse wheel scrolls an overflowing strip sideways.
  tablist.addEventListener('wheel', (e) => {
    if (tablist.scrollWidth <= tablist.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    tablist.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });
}
