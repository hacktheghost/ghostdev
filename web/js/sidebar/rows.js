// DOM for sidebar rows: created once per key, updated in place.
import { h, icon, iconButton, setAttr, setClass, setText } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { contextTrigger } from '../ui/longpress.js';
import { stepText } from '../workbench/states.js';
import * as store from '../core/store.js';
import { agentMark, setMark } from '../agents/index.js';
import { initialOf } from '../machines/model.js';
import { stoppedNote } from '../sessions/stopped.js';

// Other modules add to a row after it is painted: decorate(node, row).
export const rowDecorators = [];

const chevron = () => {
  const el = h('span', { class: 'twisty', 'aria-hidden': 'true' }, icon('chevron'));
  return el;
};

const KIND = { mission: 'flag', company: 'or-company', cycle: 'refresh' };
const MENUS = ['workspace', 'session', 'project', 'machine', 'mission', 'company'];

export function createRow(row, api) {
  const twisty = chevron();
  const dot = h('span', { class: 'dot' });
  const name = h('span', { class: 'item-name' });
  const stats = h('span', { class: 'item-stats' });
  // Which agent works there; only on workspaces and sessions that have one.
  const mark = agentMark(null, 'small');
  mark.hidden = true;
  const line = h('span', { class: 'item-line' }, mark, name, stats);
  const sub = h('span', { class: 'item-sub' });
  const main = h('span', { class: 'item-main' }, line, sub);
  const actions = h('span', { class: 'item-actions' });
  const el = h('div', { class: 'item', role: 'treeitem', tabindex: '-1', 'data-key': row.key }, twisty, dot, main, actions);
  const node = { el, twisty, dot, mark, name, stats, sub, actions, row };
  // What a mission, a company or one of its cycles is, told at a glance; and how much of it waits.
  if (KIND[row.type]) {
    twisty.after(h('span', { class: 'item-kind' }, icon(KIND[row.type])));
    node.asks = h('span', { class: 'item-asks' });
    line.insertBefore(node.asks, stats);
  }

  el.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    api.activate(node.row, { toggle: !!e.target.closest('.twisty') });
  });
  el.addEventListener('dblclick', (e) => {
    if (!e.target.closest('button') && node.row.type === 'workspace') api.rename(node.row);
  });
  contextTrigger(el, (x, y) => api.menu(node.row, { x, y }));

  const button = (ic, key, run, extra = '') => {
    const b = iconButton(ic, t(key), (e) => { e.stopPropagation(); run(node.row, b); }, extra);
    b.tabIndex = -1;
    return b;
  };
  if (row.type === 'project') actions.append(button('plus', 'newWorkspaceHere', (r) => api.newWorkspace(r.id), 'item-add'));
  if (row.type === 'mission' || row.type === 'company') actions.append(button(row.type === 'mission' ? 'or-crew' : 'or-company', row.type === 'mission' ? 'scp_openMission' : 'scp_openCompany', (r) => api.openPage(r), 'item-open'));
  if (row.type === 'machine') { node.badge = h('span', { class: 'mc-mark', 'aria-hidden': 'true' }); twisty.after(node.badge); }
  if (MENUS.includes(row.type)) actions.append(button('dots', 'options', (r, b) => api.menu(r, b), 'item-menu'));
  return node;
}

// Files are all that is waited for: no dialog to answer.
const asksFiles = (sessions) => { const asking = sessions.filter((s) => s.attention === 'needs-you'); return asking.length > 0 && asking.every((s) => s.waitingFor === 'files'); };
const atNotice = (sessions) => { const asking = sessions.filter((s) => s.attention === 'needs-you'); return asking.length > 0 && asking.every((s) => s.notice); };
const noteFor = (row) => {
  const ws = row.ws;
  if (ws.status === 'creating') return { text: stepText(ws.step), cls: 'creating' };
  if (ws.status === 'error') return { text: t('failed'), cls: 'error' };
  const busy = row.sessions.find((s) => s.state === 'busy');
  switch (row.state) {
    case 'perms': return { text: t(asksFiles(row.sessions) ? 'drop_waitingShort' : atNotice(row.sessions) ? 'atNotice' : 'needsPermission'), cls: 'perms' };
    case 'input': return { text: t('agentIdle'), cls: 'input' };
    case 'error': return { text: t('stoppedError'), cls: 'error' };
    case 'done': return { text: t('finished'), cls: 'done' };
    case 'busy': return { text: busy?.detail || '', cls: 'busy' };
    default: return { text: stoppedNote(row.stopped || []), cls: '' };
  }
};

const stat = (cls, text) => h('span', { class: cls, text });

// Somebody of a crew: its name there and what it is for; what the mission is about is one line up.
function updateAgent(node, row) {
  setText(node.name, row.agent.name);
  const note = row.rest ? { text: t('scp_released'), cls: 'rest' } : noteFor(row);
  const key = JSON.stringify(['agent', row.agent.role, note, document.documentElement.lang]);
  if (node.subKey === key) return;
  node.subKey = key;
  node.statsKey = undefined;
  node.stats.replaceChildren();
  node.sub.replaceChildren(stat('item-role', row.agent.role), ...(note.text ? [h('span', { class: 'item-note ' + note.cls, text: note.text })] : []));
}

function updateWorkspace(node, row, api) {
  const { ws } = row;
  if (row.agent && ws.status !== 'error') { updateAgent(node, row); return; }
  // Inside a fan-out group the shared name is the group's; members differ by agent and suffix.
  // The server ends member names with the agent's id, which the agent name already says.
  const suffix = row.fanSuffix === undefined || !ws.agent || !row.fanSuffix.endsWith(ws.agent) ? row.fanSuffix : row.fanSuffix.slice(0, -ws.agent.length).trim();
  const own = row.fanSuffix === undefined ? '' : [store.agentName(ws.agent), suffix].filter(Boolean).join(' · ');
  setText(node.name, own || ws.name);
  const git = ws.git;
  const statsKey = git && git.changed > 0 ? git.insertions + ' ' + git.deletions : '';
  if (node.statsKey !== statsKey) {
    node.statsKey = statsKey;
    node.stats.replaceChildren(...(statsKey ? [stat('add', '+' + (git.insertions || 0)), stat('del', '−' + (git.deletions || 0))] : []));
  }
  const note = noteFor(row);
  const branch = ws.kind === 'dir' ? '' : ws.branch || '';
  const arrows = git ? [git.ahead && '↑' + git.ahead, git.behind && '↓' + git.behind].filter(Boolean).join(' ') : '';
  const where = row.project !== undefined ? row.project : '';
  const subKey = JSON.stringify([branch, note, arrows, ws.status, where, document.documentElement.lang]);
  if (node.subKey === subKey) return;
  node.subKey = subKey;
  const parts = [];
  if (where) parts.push(stat('item-project', where));
  // A failed creation has no checkout worth naming; the room goes to Retry and Delete.
  if (ws.status !== 'error') {
    if (branch) parts.push(h('span', { class: 'item-branch', text: branch }));
    // The end of a path says which folder it is; the tooltip has all of it.
    else if (ws.path) parts.push(h('span', { class: 'item-branch', text: ws.loose ? ws.path.split(/[\\/]/).filter(Boolean).pop() || ws.path : ws.path }));
  }
  if (note.text) parts.push(h('span', { class: 'item-note ' + note.cls, text: note.text }));
  if (ws.status === 'error') {
    parts.push(
      h('button', { type: 'button', class: 'item-link', tabindex: '-1', text: t('retry'), onclick: (e) => { e.stopPropagation(); api.retry(node.row); } }),
      h('button', { type: 'button', class: 'item-link', tabindex: '-1', text: t('del'), onclick: (e) => { e.stopPropagation(); api.remove(node.row); } }));
  }
  // When something waits for you, that note matters more than the commit counters.
  if (arrows && !['perms', 'error'].includes(note.cls)) parts.push(h('span', { class: 'item-arrows', text: arrows, title: t('aheadBehind', { ahead: git.ahead, behind: git.behind }) }));
  node.sub.replaceChildren(...parts);
}

export function updateRow(node, row, api) {
  node.row = row;
  const { el } = node;
  // Prefixed: a bare "group" or "session" would pick up styles meant for other things.
  let cls = 'item is-' + row.type + ' l' + Math.min(row.level, 5);
  if (row.state) cls += ' st-' + row.state;
  if (row.selected) cls += ' selected';
  // An expanded project leaves the marking to its own rows.
  if (row.ws ? row.ws.unread : row.unread && row.expanded === false) cls += ' unread';
  if (row.ws?.status === 'error') cls += ' failed';
  if (row.agent) cls += ' is-agent';
  if (row.rest || row.over || row.type === 'history') cls += ' is-rest';
  setClass(el, cls);
  setAttr(el, 'aria-level', row.level);
  setAttr(el, 'aria-selected', row.type === 'workspace' || row.type === 'session' ? String(!!row.selected) : null);
  setAttr(el, 'aria-expanded', row.expanded === undefined ? null : String(row.expanded));
  node.twisty.classList.toggle('none', row.expanded === undefined);
  node.dot.hidden = ['archived', 'history', 'mission', 'company', 'cycle'].includes(row.type) || ((row.type === 'project' || row.type === 'machine') && row.expanded) || (row.type === 'machine' && !!row.note);
  setClass(node.dot, 'dot st-' + (row.state || store.sessionStatus(row.info)));

  const agent = row.type === 'workspace' ? store.agentAtWork(row.ws, row.sessions) : row.type === 'session' ? row.info?.agent : null;
  node.mark.hidden = !agent || agent === 'shell';
  if (!node.mark.hidden) setMark(node.mark, agent);
  if (row.type === 'workspace') {
    updateWorkspace(node, row, api);
    const background = row.sessions.reduce((n, s) => n + (s.background || 0), 0);
    setAttr(el, 'title', [row.ws.name, row.agent && [row.agent.name, row.agent.role].join(' · '), row.ws.branch, row.ws.path, row.rest ? t('scp_released') : api.stateLabel(row), background && t('inBackground', { n: background })].filter(Boolean).join('\n'));
  } else if (row.type === 'project') {
    setText(node.name, row.name || t('folders'));
    setText(node.stats, row.expanded ? '' : String(row.count));
    node.actions.querySelector('.item-add').hidden = node.actions.querySelector('.item-menu').hidden = /^folders(@|$)/.test(row.id);
  } else if (row.type === 'machine') {
    setText(node.name, row.name);
    setText(node.stats, row.expanded ? '' : String(row.count));
    setText(node.badge, initialOf(row.name));
    node.badge.style.setProperty('--mc-hue', row.hue);
    const note = row.note ? t(row.note, { version: row.version || '?', name: row.name }) : '';
    setText(node.sub, note);
    setAttr(el, 'title', [row.name, note].filter(Boolean).join('\n'));
    el.classList.toggle('is-off', !!row.note);
  } else if (row.type === 'group') {
    setText(node.name, row.label);
    setText(node.stats, '×' + row.count);
    setAttr(el, 'title', t('fanOutGroup', { n: row.count }));
  } else if (row.type === 'archived') {
    setText(node.name, t('archived'));
    setText(node.stats, String(row.count));
  } else if (row.type === 'history') {
    setText(node.name, t('scp_' + row.what));
    setText(node.stats, String(row.count));
  } else if (KIND[row.type]) {
    const { name, sub, title } = api.describe(row);
    setText(node.name, name);
    setText(node.sub, sub);
    setAttr(el, 'title', title);
    setText(node.stats, row.expanded === false && row.count ? String(row.count) : '');
    const page = node.actions.querySelector('.item-open');
    if (page) page.hidden = !row.live;
    const more = node.actions.querySelector('.item-menu');
    if (more) more.hidden = !row.live && !row.tidy?.length;
    node.asks.hidden = !row.asks || row.expanded === true;
    setText(node.asks, row.asks > 99 ? '99+' : row.asks || '');
    setAttr(node.asks, 'title', t('scp_waiting', { n: row.asks }));
    setAttr(el, 'aria-label', [name, sub, row.asks ? t('scp_waiting', { n: row.asks }) : ''].filter(Boolean).join(', '));
  } else if (row.type === 'session') {
    setText(node.name, row.label);
    el.classList.toggle('open', !!row.open);
    setText(node.stats, row.note || '');
    setClass(node.stats, 'item-stats tone-' + (row.state || store.sessionStatus(row.info)));
    setAttr(el, 'title', api.sessionTitle(row));
  }
  const menu = node.actions.querySelector('.item-menu');
  if (menu) {
    const label = t('optionsFor', { name: row.ws?.name || row.label || row.name || row.title || t('folders') });
    setAttr(menu, 'aria-label', label);
    setAttr(menu, 'title', t('options'));
  }
  for (const decorate of rowDecorators) decorate(node, row);
}
