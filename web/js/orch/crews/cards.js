// The team side of a mission: one card per member, arranged by who delegated to whom.
// A card says only what its Row (and the latest message to it) says.
import { h, setText } from '../../core/dom.js';
import { t } from '../../i18n/index.js';
import { durationText, minutesText, when } from '../ui.js';
import { activityView, buildTree, flattenTree, messagePreview, sessionAction, toolView, useView } from './model.js';
import { ago, portrait, roleName, rowView, stateText } from './ui.js';
import { errorText } from '../text.js';
import { refName, releaseWhy } from './sentences.js';

export const MARKS = { queued: 'or_cd_queued', delivered: 'or_cd_delivered', read: 'or_cd_read', undeliverable: 'or_cd_undeliverable' };

/** The delivery mark of a message: its state in words, drawn beside the words. */
export const mark = (state, at) => h('span', { class: 'cr-mark is-' + state },
  h('i', { 'aria-hidden': 'true' }), h('span', { text: t(MARKS[state]) + (at ? ' ' + when(at) : '') }));

// The server's summary repeats the tool's name in front; the name already stands beside it.
const toolSummary = (tool) => (tool.summary.startsWith(tool.name + ': ') ? tool.summary.slice(tool.name.length + 2) : tool.summary);

// Whether its session is closed, or when it will be.
const useText = (kind, at) => (kind === 'released' ? t('or_crReleasedAgo', { when: ago(at) })
  : kind === 'idle' ? t('or_crIdleSince', { when: ago(at) })
    : at - Date.now() < 60000 ? t('or_crClosesSoon') : t('or_crClosesIn', { time: minutesText(at - Date.now()) }));
function useLine(row) {
  const use = useView(row);
  if (!use) return null;
  return h('div', { class: 'cr-line cr-use is-' + use.kind },
    h('span', { class: 'cr-use-at', dataset: { kind: use.kind, at: use.at }, text: useText(use.kind, use.at) }),
    use.rule ? h('span', { class: 'muted', text: releaseWhy(use.rule, { t }) }) : null,
    use.dirty ? h('span', { class: 'chip warn', text: t(use.dirty === 1 ? 'or_crDirtyOne' : 'or_crDirty', { n: use.dirty }) }) : null,
    row.merged ? h('span', { class: 'chip', title: t('or_crMergedNote'), text: t('or_crMerged') }) : null);
}

function content(node, incoming, api) {
  const { row, ghost, waiting } = node;
  if (ghost) {
    return [
      portrait('', ghost.name, { size: 'l' }),
      h('div', { class: 'cr-card-main' },
        h('div', { class: 'cr-line' }, h('strong', { text: ghost.name }), h('span', { class: 'chip', text: t('or_crHelper') })),
        h('div', { class: 'cr-line cr-waiting', text: t('or_cwd_' + ghost.state) }),
        h('div', { class: 'cr-line muted', text: ghost.title })),
    ];
  }
  const view = rowView(row);
  const tool = toolView(row);
  const last = activityView(row);
  const roleTitle = roleName(row.role) || row.roleTitle;
  const openable = !!row.ws;
  const name = openable && !row.released
    ? h('button', { type: 'button', class: 'cr-name', 'data-act': 'open', title: t('or_crOpenTerminal', { name: row.name }), text: row.name, onclick: () => api.terminal(row) })
    : h('strong', { class: 'cr-name', text: row.name });
  const main = h('div', { class: 'cr-card-main' },
    h('div', { class: 'cr-line cr-who' }, name, h('span', { class: 'muted cr-role-name', text: roleTitle }),
      row.lead ? h('span', { class: 'chip', text: t('or_crLead') }) : null,
      row.adhoc ? h('span', { class: 'chip', text: t('or_crHelper') }) : null),
    h('div', { class: 'cr-line cr-state is-' + view.tone },
      h('i', { class: 'cr-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'cr-state-text', text: stateText(row) }),
      view.state === 'background' && row.background > 0 ? h('span', { class: 'muted', text: t(row.background === 1 ? 'or_crBackgroundOne' : 'or_crBackground', { n: row.background }) }) : null,
      row.detail && !tool && view.state !== 'not-started' ? h('span', { class: 'muted cr-clip', title: row.detail, text: row.detail }) : null),
    useLine(row),
    row.wakeWaits ? h('div', { class: 'cr-line cr-waiting', 'data-waits': row.wakeWaits.code, text: t('or_crWakeWaits', { why: errorText(row.wakeWaits) }) }) : null,
    waiting ? h('div', { class: 'cr-line cr-waiting', text: t('or_cwd_' + waiting.state) + ': ' + waiting.title }) : null,
    row.task ? h('div', { class: 'cr-line cr-task' },
      h('button', { type: 'button', class: 'cr-link', 'data-act': 'task', text: row.task.title, title: row.task.title, onclick: () => api.task(row.task.id) }),
      h('span', { class: 'chip', text: t('or_st_' + row.task.status) }),
      row.tasks.length > 1 ? h('span', { class: 'muted', text: t('or_crMoreTasks', { n: row.tasks.length - 1 }) }) : null) : null,
    tool ? h('div', { class: 'cr-line cr-tool' },
      h('span', { class: 'mono', text: tool.name }),
      h('span', { class: 'cr-clip mono muted', title: tool.summary, text: toolSummary(tool) }),
      tool.subagent ? h('span', { class: 'muted', text: t('or_crSubagent') }) : null,
      h('span', { class: 'muted cr-since', dataset: { since: tool.since }, text: durationText(Math.max(0, Date.now() - tool.since)) })) : null,
    incoming ? h('div', { class: 'cr-line cr-incoming' },
      h('span', { class: 'muted', text: t('or_crFrom', { from: refName(incoming.entry.from, { t }) }) }),
      messagePreview(incoming.entry) ? h('span', { class: 'cr-clip', title: incoming.entry.text, text: messagePreview(incoming.entry) }) : null,
      mark(incoming.entry.state, incoming.times[incoming.entry.state])) : null,
    h('div', { class: 'cr-line cr-meta muted' },
      row.unread > 0 ? h('span', { text: t('or_crUnread', { n: row.unread }) }) : null,
      row.queued > 0 ? h('span', { class: 'cr-queued', text: t('or_crQueued', { n: row.queued }) }) : null,
      last ? h('span', null, h('span', { class: 'cr-ago', dataset: { at: last.at, weak: last.weak ? '1' : '' }, text: t(last.weak ? 'or_crLastOutput' : 'or_crLastActive', { when: ago(last.at) }) })) : null,
      row.branch ? h('span', { class: 'mono cr-clip', title: row.branch, text: row.branch }) : null),
    row.summary ? h('details', { class: 'cr-summary' }, h('summary', { text: t('or_crLastReport') }), h('p', { text: row.summary })) : null);
  const act = sessionAction(row, api.mission());
  const actions = openable ? h('div', { class: 'cr-card-actions' },
    act ? h('button', { type: 'button', class: 'btn or-mini', 'data-act': act, 'data-needs': 'editor', title: t(act === 'wake' ? 'or_crWakeNote' : 'or_crReleaseNote'),
      text: t(act === 'wake' ? 'or_crWake' : 'or_crRelease'), onclick: (e) => api[act](row, e.currentTarget) }) : null,
    row.released ? null : h('button', { type: 'button', class: 'btn or-mini', 'data-act': 'term', text: t('or_crTerminal'), onclick: () => api.terminal(row) }),
    h('button', { type: 'button', class: 'btn or-mini', 'data-act': 'diff', text: t('or_crDiff'), onclick: () => api.diff(row) })) : null;
  return [portrait(row.avatar, row.name, { size: 'l' }), main, actions];
}

/** The tree. `update(mission, feed)` keeps each card's element, so focus and open details stay. */
export function createTeam(api) {
  const tree = h('ul', { class: 'cr-tree' });
  const restHead = h('h3', { class: 'cr-rest-head', hidden: true });
  const rest = h('ul', { class: 'cr-rest' });
  const el = h('div', { class: 'cr-people' }, tree, restHead, rest);
  const items = new Map(); // key -> { li, card, kids, sig }

  function itemFor(key) {
    let item = items.get(key);
    if (item) return item;
    const card = h('div', { class: 'cr-card' });
    const kids = h('ul');
    const li = h('li', null, card, kids);
    card.addEventListener('click', (e) => {
      if (e.target.closest('button, summary, details, a') || window.getSelection().toString()) return;
      if (item.row?.ws && !item.row.released) api.terminal(item.row);
    });
    item = { li, card, kids, sig: '' };
    items.set(key, item);
    return item;
  }

  function fill(node, incoming) {
    const item = itemFor(node.key);
    item.row = node.row;
    const view = node.row ? rowView(node.row) : { tone: 'pending' };
    const sig = JSON.stringify([node.row && { ...node.row, observedAt: 0, lastActivityAt: Math.floor((node.row.lastActivityAt || 0) / 5000) },
      node.waiting && [node.waiting.state, node.waiting.title], node.ghost && node.ghost.name,
      incoming && [incoming.key, incoming.entry.state], roleName(node.row?.role), t('or_crTerminal'), view.state, sessionAction(node.row, api.mission())]);
    if (sig === item.sig) return item;
    item.sig = sig;
    const active = item.card.contains(document.activeElement) ? document.activeElement.dataset.act : null;
    const open = item.card.querySelector('.cr-summary')?.open;
    item.card.className = 'cr-card tone-' + view.tone + (node.row?.lead ? ' is-lead' : '') + (node.row?.ws ? ' is-open' : '');
    item.card.dataset.ws = node.row?.ws || '';
    item.card.dataset.member = node.row?.member || '';
    item.card.dataset.state = node.row ? view.state || 'unknown' : 'waiting';
    item.card.replaceChildren(...content(node, incoming, api).filter(Boolean));
    if (open) item.card.querySelector('.cr-summary')?.setAttribute('open', '');
    if (active) item.card.querySelector(`[data-act="${active}"]`)?.focus();
    return item;
  }

  // Moves only what is out of place, so a focused card is not detached for nothing.
  function arrange(parent, wanted) {
    wanted.forEach((li, i) => { if (parent.children[i] !== li) parent.insertBefore(li, parent.children[i] || null); });
    while (parent.children.length > wanted.length) parent.lastElementChild.remove();
  }

  return {
    el,
    update(mission, latest) {
      const { roots, unstarted } = buildTree(mission);
      const all = flattenTree(roots);
      const seen = new Set();
      for (const { node } of [...all, ...unstarted.map((node) => ({ node }))]) {
        seen.add(node.key);
        const item = fill(node, node.row?.ws ? latest.get(node.row.ws) : null);
        item.li.className = node.waiting ? 'is-waiting' : '';
      }
      for (const { node } of all) {
        const item = items.get(node.key);
        arrange(item.kids, node.children.map((c) => items.get(c.key).li));
        item.kids.hidden = !node.children.length;
      }
      arrange(tree, roots.map((n) => items.get(n.key).li));
      for (const n of unstarted) { const item = items.get(n.key); arrange(item.kids, []); item.kids.hidden = true; }
      arrange(rest, unstarted.map((n) => items.get(n.key).li));
      restHead.hidden = !unstarted.length;
      setText(restHead, t('or_crNotStartedHead'));
      for (const [key, item] of items) if (!seen.has(key)) { item.li.remove(); items.delete(key); }
    },
    // Elapsed and relative times move on their own: they are clocks over a real instant.
    tick() {
      for (const s of el.querySelectorAll('.cr-since')) setText(s, durationText(Math.max(0, Date.now() - Number(s.dataset.since))));
      for (const s of el.querySelectorAll('.cr-use-at')) setText(s, useText(s.dataset.kind, Number(s.dataset.at)));
      for (const s of el.querySelectorAll('.cr-ago')) setText(s, t(s.dataset.weak ? 'or_crLastOutput' : 'or_crLastActive', { when: ago(Number(s.dataset.at)) }));
    },
    faceOf: (ws) => el.querySelector(`.cr-card[data-ws="${CSS.escape(ws)}"] .cr-face`),
  };
}
