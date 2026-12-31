// Every workspace of a project (or of all of them) at a glance: last activity, turns,
// failures, files, time working, time a dialog waited for the user, time idle after finishing,
// cost. From GET /timeline/overview; what an agent does not report is said to be unknown. Only an
// open dialog or question asks for the user (core/status.js).
import { h, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { subscribe } from '../core/live.js';
import { ago, duration } from '../core/format.js';
import { stateName } from '../sessions/labels.js';
import { t } from '../i18n/index.js';
import { SCOPES, scopeOf, whereOf } from '../workspaces/scope.js';
import {
  button, count, debounce, errorText, getJson, money, stateBlock, streaming, took, unsupported, whenFull, whileShown,
} from './ui.js';

const COLUMNS = ['name', 'agent', 'last', 'turns', 'failures', 'files', 'busy', 'asked', 'idle', 'cost'];
const NUMERIC = new Set(['turns', 'failures', 'files', 'busy', 'asked', 'idle', 'cost']);

// What a workspace's terminals are at, when it is worth a line: a dialog to answer, an error, or
// a finished turn and how long ago. null while it works or nothing happened.
function standing(wsId) {
  const sessions = store.sessionsOf(wsId).slice().sort((a, b) => (a.since || 0) - (b.since || 0));
  const first = (state) => sessions.find((x) => store.sessionStatus(x) === state);
  const asking = sessions.find(store.needsYou);
  if (asking) return { kind: 'needs', text: t('in_needsYouShort') };
  const broken = first('error');
  if (broken) return { kind: 'bad', text: stateName('error', broken) };
  if (sessions.some((x) => store.sessionStatus(x) === 'busy')) return null;
  const done = first('done');
  if (!done) return null;
  const time = done.since ? ' · ' + t('in_idleSince', { time: duration(Date.now() - done.since) }) : '';
  return { kind: 'calm', text: t('in_turn_finished') + time };
}

export function overviewView(root, { project = 'all', onOpen }) {
  let scope = project;
  let rows = null;
  let dead = false;
  let seq = 0;

  const title = h('h2', { class: 'in-h', text: t('in_overview') });
  const pick = h('select', { 'aria-label': t('in_overviewOf'), onchange: () => { scope = pick.value; rows = null; render(); load(); } });
  const head = h('header', { class: 'in-head' }, h('div', { class: 'in-title' }, title), h('div', { class: 'in-actions' }, pick,
    button(t('refresh'), () => load(), { icon: 'refresh' })));
  const totals = h('p', { class: 'in-totals muted' });
  const tbody = h('tbody', {});
  const table = h('table', { class: 'in-table' },
    h('thead', {}, h('tr', {}, COLUMNS.map((c) => h('th', { scope: 'col', class: NUMERIC.has(c) ? 'in-num' : null, title: c === 'asked' ? t('in_dialogWait') : null, text: t('in_col_' + c) })))),
    tbody);
  const body = h('div', { class: 'in-body', tabindex: '0', role: 'region', 'aria-label': t('in_overview') }, totals, table);
  const state = h('div', { class: 'in-fill', hidden: true });
  root.classList.add('in-overview');
  root.append(head, state, body);
  body.hidden = true;

  function renderPick() {
    const projects = store.projects();
    if (scope !== 'all' && !store.project(scope)) scope = 'all';
    const signature = projects.map((p) => p.id + ':' + p.name).join('|');
    if (pick.dataset.signature !== signature) {
      pick.dataset.signature = signature;
      pick.replaceChildren(h('option', { value: 'all', text: t('in_allProjects') }), ...projects.map((p) => h('option', { value: p.id, text: p.name })));
    }
    pick.value = scope;
  }

  function createRow(item) {
    if (item.head) {
      const cell = h('th', { scope: 'rowgroup', colspan: String(COLUMNS.length) });
      return { el: h('tr', { class: 'in-scope' }, cell), cell };
    }
    const cells = {};
    const tr = h('tr', {}, COLUMNS.map((c) => {
      cells[c] = h('td', { class: 'in-c-' + c + (NUMERIC.has(c) ? ' in-num' : ''), 'data-label': t('in_col_' + c) });
      return cells[c];
    }));
    const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
    const open = h('button', { type: 'button', class: 'in-open', onclick: () => onOpen(node.id) });
    const sub = h('span', { class: 'muted in-sub' });
    const said = h('span', { class: 'in-sub' });
    cells.name.append(dot, h('span', { class: 'in-namecol' }, open, sub, said));
    const none = h('td', { class: 'in-none muted', colspan: String(NUMERIC.size), hidden: true, text: t('in_noActivity') });
    tr.append(none);
    const node = { el: tr, cells, dot, open, sub, said, none, id: null };
    return node;
  }

  function updateRow(node, r) {
    if (r.head) { setText(node.cell, `${t('scp_' + r.head)} · ${r.n}`); return; }
    node.id = r.ws;
    const ws = store.workspace(r.ws);
    setText(node.open, r.name);
    const projectName = store.project(r.projectId)?.name || '';
    const about = [whereOf(ws), scope === 'all' ? projectName : ''].filter(Boolean).join(' · ');
    setText(node.sub, about);
    node.sub.hidden = !about;
    setClass(node.dot, 'dot st-' + (ws ? store.workspaceState(ws) : 'unknown'));
    const now = standing(r.ws);
    node.said.hidden = !now;
    if (now) {
      setText(node.said, now.text);
      setClass(node.said, 'in-sub is-' + now.kind);
    }
    setText(node.cells.agent, store.agentName(r.agent || 'shell'));
    setText(node.cells.last, r.lastActivity ? ago(r.lastActivity) : '');
    setAttr(node.cells.last, 'title', r.lastActivity ? whenFull(r.lastActivity) : null);
    const recorded = !!r.source;
    node.none.hidden = recorded;
    for (const c of NUMERIC) node.cells[c].hidden = !recorded;
    if (!recorded) return;
    const screen = r.source === 'screen';
    const unknown = t('in_unknown');
    setText(node.cells.turns, screen ? unknown : count(r.turns));
    setText(node.cells.failures, screen ? unknown : count(r.failures));
    setClass(node.cells.failures, 'in-c-failures in-num' + (!screen && r.failures ? ' is-bad' : ''));
    setText(node.cells.files, screen ? unknown : count(r.filesTouched));
    setText(node.cells.busy, took(r.busyMs));
    setText(node.cells.asked, screen ? unknown : took(r.waitingMs?.permission || 0));
    setText(node.cells.idle, screen ? unknown : took((r.waitingMs?.reply || 0) + (r.idleMs || 0)));
    setText(node.cells.cost, r.costUsd === null || r.costUsd === undefined ? unknown : money(r.costUsd));
  }

  function render() {
    renderPick();
    if (!rows) return;
    state.hidden = rows.length > 0;
    body.hidden = !rows.length;
    if (!rows.length) { state.replaceChildren(stateBlock(t('in_noWorkspaces'))); return; }
    // The user's own first; what crews and companies made under a heading of its own.
    const by = SCOPES.map((id) => [id, rows.filter((r) => scopeOf(store.workspace(r.ws)) === id)]).filter(([, list]) => list.length);
    reconcile(tbody, by.length > 1 || by[0][0] !== 'workspaces' ? by.flatMap(([id, list]) => [{ head: id, n: list.length }, ...list]) : rows, (r) => (r.head ? 'head:' + r.head : r.ws), createRow, updateRow);
    const asking = rows.filter((r) => store.sessionsOf(r.ws).some(store.needsYou)).length;
    const priced = rows.filter((r) => r.costUsd !== null && r.costUsd !== undefined);
    const parts = [];
    if (asking) parts.push(t(asking === 1 ? 'in_oneNeeds' : 'in_nNeed', { n: count(asking) }));
    parts.push(priced.length ? t('in_costKnown', { total: money(priced.reduce((n, r) => n + r.costUsd, 0)), n: count(priced.length), of: count(rows.length) }) : t('in_costNone'));
    setText(totals, parts.join(' · '));
  }

  async function load() {
    const mine = ++seq;
    if (!rows) {
      body.hidden = true;
      state.hidden = false;
      state.replaceChildren(stateBlock(t('loading'), { kind: 'loading' }));
    }
    try {
      const next = await getJson('timeline/overview', { project: scope });
      if (dead || mine !== seq) return;
      // Latest activity first; workspaces with none keep their order at the end.
      rows = next.slice().sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
      render();
    } catch (e) {
      if (dead || mine !== seq) return;
      body.hidden = true;
      state.hidden = false;
      state.replaceChildren(unsupported(e) ? stateBlock(t('in_unsupported')) : stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), load)] }));
    }
  }

  const reload = debounce(load, 2500);
  const offTimeline = subscribe('timeline', () => reload());
  const offSessions = store.on('sessions', () => { render(); reload(); });
  const offWorkspaces = store.on('workspaces', () => { render(); reload(); });
  const offProjects = store.on('projects', () => render());
  const stopWatch = whileShown(root, () => (streaming() ? 30000 : 8000), load);
  const stopClock = whileShown(root, 5000, render); // how long a finished turn has sat
  renderPick();
  load();
  return {
    select(projectId) {
      if (projectId === scope) return;
      scope = projectId;
      rows = null;
      render();
      load();
    },
    destroy() {
      dead = true;
      offTimeline();
      offSessions();
      offWorkspaces();
      offProjects();
      stopWatch();
      stopClock();
      reload.cancel();
    },
  };
}
