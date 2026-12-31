// Agents nobody uses: members and leads whose part is over, and any other that has sat at its
// prompt for long (GET sessions/unused). Nothing is closed here without a click.
import { get, post } from '../../core/api.js';
import { h, setText } from '../../core/dom.js';
import { refresh } from '../../core/live.js';
import { readStore, writeStore } from '../../core/settings.js';
import { atLeast } from '../../core/role.js';
import * as store from '../../core/store.js';
import { t } from '../../i18n/index.js';
import { askDialog } from '../../ui/dialog.js';
import { toast } from '../../ui/toast.js';
import * as sideTools from '../../sidebar/tools.js';
import * as wb from '../../workbench/index.js';
import { button, minutesText, option, stateBlock } from '../ui.js';
import { errorText, failText } from '../text.js';
import * as data from './data.js';
import { createFirst } from './first.js';
import { openOffice } from './office.js';
import { openCrewView } from './views.js';

const KEY = 'ghost.dev.unused';
const LONG = [15, 60, 240, 1440]; // minutes
const SETTLE_MS = 4000; // several things change at once when an agent finishes
const EVERY_MS = 60000;

const saved = readStore(KEY, {}) || {};
let minutes = LONG.includes(saved.minutes) ? saved.minutes : 60;
let rows = [];
let status = 'loading';
let error = null;
let soon = 0;
let asked = 0;
const views = new Set();

export const unusedCount = () => rows.length;

async function load() {
  clearTimeout(soon);
  soon = 0;
  if (!store.data.supported || !atLeast('editor')) return;
  const mine = ++asked;
  try {
    const answer = await get('sessions/unused', { minutes });
    if (mine !== asked) return;
    rows = answer.sessions;
    status = 'ready';
  } catch (e) {
    if (mine !== asked) return;
    if (status !== 'ready') { status = 'error'; error = e; }
  }
  sideTools.render();
  for (const paint of views) paint();
}
const later = () => { if (!soon && !document.hidden) soon = setTimeout(load, SETTLE_MS); };

export function startUnused() {
  store.on('sessions', later);
  data.on('missions', later);
  document.addEventListener('visibilitychange', later);
  setInterval(() => { if (!document.hidden) load(); }, EVERY_MS);
  later();
}

export function openUnused() {
  openCrewView({ key: 'unused', title: () => t('or_unTitle'), icon: 'or-moon', build: unusedView });
}

const nameOf = (row) => row.member || row.workspace || row.session;

async function close(list, el) {
  const one = list.length === 1;
  const ok = await askDialog({
    title: one ? t('or_unCloseTitleOne') : t('or_unCloseTitle', { n: list.length }), body: t('or_unCloseBody'), okLabel: t('or_unClose'), danger: true,
  });
  if (!ok) return;
  el.disabled = true;
  try {
    const { closed, skipped } = await post('sessions/unused/close', { sessions: list.map((r) => r.session), minutes }, { timeout: 120000 });
    for (const name of closed) { wb.closeSession(name); store.dropSession(name); }
    toast([closed.length || !skipped.length ? t(closed.length === 1 ? 'or_unClosedOne' : 'or_unClosed', { n: closed.length }) : '',
      skipped.length ? t(skipped.length === 1 ? 'or_unSkippedOne' : 'or_unSkipped', { n: skipped.length }) : ''].filter(Boolean).join(' '));
    refresh('sessions');
  } catch (e) { failText(e); }
  el.disabled = false;
  await load();
}

function unusedView(root) {
  root.classList.add('cr-home', 'cr-unused');
  const threshold = h('select', { class: 'cr-filter', id: 'cr-unused-for' }, LONG.map((n) => option(String(n), minutesText(n * 60000), n === minutes)));
  threshold.addEventListener('change', () => { minutes = Number(threshold.value); writeStore(KEY, { minutes }); load(); });
  const all = button('', () => close(rows, all), { kind: 'danger' });
  all.dataset.act = 'close-all';
  const body = h('div', { class: 'cr-page' });
  const first = createFirst();
  root.append(
    h('div', { class: 'or-head' },
      h('div', { class: 'or-head-text' }, h('h2', { class: 'or-title', text: t('or_unTitle') }), h('p', { class: 'or-meta cr-unused-note', text: t('or_unNote') })),
      h('div', { class: 'or-head-tools' }, h('label', { class: 'cr-unused-for', for: 'cr-unused-for' }, h('span', { class: 'muted', text: t('or_unFor') }), threshold), all)),
    first.el, body);

  function rowFor(row) {
    const why = row.why === 'finished' ? t('or_unFinished', { title: row.missionTitle }) : row.why === 'mission-over' ? t('or_unOver', { title: row.missionTitle }) : '';
    const agent = store.data.agents.find((a) => a.id === row.agent);
    const shut = button(t('or_unClose'), () => close([row], shut), { kind: 'or-mini' });
    shut.setAttribute('aria-label', t('or_unCloseNamed', { name: nameOf(row) }));
    shut.dataset.act = 'close';
    return h('li', { class: 'cr-unused-row', dataset: { id: row.session } },
      h('div', { class: 'cr-unused-main' },
        h('div', { class: 'cr-line' },
          h('button', { type: 'button', class: 'cr-name', 'data-act': 'open', text: nameOf(row), title: t('or_crOpenTerminal', { name: nameOf(row) }), onclick: () => wb.openSession(row.session) }),
          h('span', { class: 'muted', text: [agent?.label || agent?.name || row.agent, row.workspaceId ? store.project(row.project)?.name : t('or_unLoose')].filter(Boolean).join(' · ') })),
        why ? h('div', { class: 'cr-line' }, h('button', { type: 'button', class: 'cr-link', 'data-act': 'mission', text: why, onclick: () => openOffice(row.mission) })) : null,
        h('div', { class: 'cr-line cr-meta muted' },
          h('span', { text: t('or_unIdle', { time: minutesText(Date.now() - row.idleSince) }) }),
          row.closesAt ? h('span', { text: t('or_unByItself', { time: minutesText(row.closesAt - Date.now()) }) }) : null)),
      shut);
  }

  function paint() {
    all.hidden = !rows.length;
    setText(all.querySelector('span'), t('or_unCloseAll', { n: rows.length }));
    const node = status === 'loading' ? stateBlock(t('loading'), { kind: 'loading' })
      : status === 'error' ? stateBlock(errorText(error), { kind: 'error', actions: [button(t('retry'), load)] })
        : rows.length ? h('ul', { class: 'cr-list' }, rows.map(rowFor)) : stateBlock(t('or_unEmpty'));
    // What looks the same stays: a row replaced under a finger loses the tap.
    if (body.childElementCount === 1 && body.firstElementChild.isEqualNode(node)) return;
    const active = body.contains(document.activeElement) ? document.activeElement : null;
    const held = active && [active.closest('[data-id]')?.dataset.id, active.dataset.act];
    body.replaceChildren(node);
    if (held?.[0]) body.querySelector(`[data-id="${CSS.escape(held[0])}"] [data-act="${held[1]}"]`)?.focus();
  }
  views.add(paint);
  const off = store.on('projects', paint);
  const clock = setInterval(() => { if (!document.hidden) paint(); }, 30000);
  paint();
  load();
  return { destroy() { views.delete(paint); first.destroy(); off(); clearInterval(clock); } };
}
