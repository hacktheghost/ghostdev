// The Machine panel: how much is left, who uses it, what waits and why, what is frozen, and what
// happened before. A tab next to the terminals.
import { h, icon, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { post } from '../core/api.js';
import { clock, duration } from '../core/format.js';
import { has, t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';
import { agentMark, setMark } from '../agents/index.js';
import { askDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { fail } from '../ui/toast.js';
import { openSettings } from '../settings/surface.js';
import { stateBlock, whenFull, whileShown, button } from '../insight/ui.js';
import * as data from './data.js';
import { actionText, actionsOf, doingKey, gb, line, reasonText, reasonsText, size } from './model.js';

const x = { t, has };
const GB = 1073741824;
const SHOWN = 12;

const run = async (fn) => { try { await fn(); } catch (e) { fail(e); } };
const sessionName = (s) => s.name || s.session;

async function closeSession(s) {
  if (await askDialog({ title: t('ma_close'), body: t('ma_closeBody', { name: sessionName(s) }), okLabel: t('ma_close'), danger: true })) await run(() => data.act('machine/close', { session: s.session }));
}
function sessionMenu(s, anchor) {
  const can = actionsOf(s);
  openMenu([
    store.session(s.session) && { label: t('ma_openSession'), icon: 'terminal', action: () => wb.openSession(s.session) },
    can.expendable && { label: t(s.expendable ? 'ma_unmark' : 'ma_mark'), icon: 'agent', action: () => run(() => data.configure({ session: s.session, expendable: !s.expendable })) },
    can.pause && { label: t(s.crewPaused ? 'ma_unpauseCrew' : 'ma_pauseCrew', { name: s.crew }), icon: 'blocked', action: () => run(async () => { await post('crews/update', { id: s.crewId, paused: !s.crewPaused }); await data.readView(); }) },
    can.close && '-',
    can.close && { label: t('ma_close'), icon: 'x', danger: true, action: () => closeSession(s) },
  ].filter(Boolean), anchor);
}

const SVG = 'http://www.w3.org/2000/svg';
// One measure over time. What it says in words is next to it: the drawing is not read out.
function chart(points, max, cls) {
  const w = 260, box = 44;
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${box}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ma-chart ' + cls);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', line(points, { w, h: box, max }));
  path.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(path);
  return svg;
}

function incidentDetail(i) {
  const points = i.timeline || [];
  const total = data.data.view?.reading?.memTotal || Math.max(...points.map((p) => p.mem || 0), 1);
  const mem = points.map((p) => ({ at: p.at, v: p.mem })), load = points.map((p) => ({ at: p.at, v: p.load }));
  const low = Math.min(...mem.filter((p) => p.v !== null && p.v !== undefined).map((p) => p.v)), high = Math.max(...load.map((p) => p.v || 0));
  const cores = data.data.view?.reading?.cores || 1;
  const done = (i.actions || []).map((a) => [a, actionText(a, x)]).filter(([, text]) => text);
  const figure = (title, note, drawing) => h('figure', { class: 'ma-figure' }, h('figcaption', {}, h('span', { text: title }), h('span', { class: 'muted', text: note })), drawing);
  return h('div', { class: 'ma-inc-detail' },
    i.unclean ? h('p', { text: t('ma_incLast', { at: whenFull(i.lastSeenAt), back: whenFull(i.backAt) }) }) : null,
    points.length > 1 ? h('div', { class: 'ma-figures' },
      Number.isFinite(low) ? figure(t('ma_memory'), t('ma_lowest', { n: gb(low) }), chart(mem, total, 'is-mem')) : null,
      high ? figure(t('ma_load'), t('ma_highest', { n: high }), chart(load, Math.max(high, cores), 'is-load')) : null) : null,
    points.length > 1 ? h('p', { class: 'ma-axis muted' }, h('span', { text: clock(points[0].at) }), h('span', { text: clock(points[points.length - 1].at) })) : null,
    i.top?.length ? h('div', {}, h('h4', { text: t('ma_incTop') }), h('ul', { class: 'ma-plain' }, i.top.slice(0, 5).map((s) => h('li', {},
      h('span', { class: 'ma-grow', text: [s.name || s.session, s.crew && `${s.crew} · ${s.member}`, (s.jobs || []).map((j) => j.command).filter(Boolean)[0]].filter(Boolean).join('  ·  ') }),
      h('span', { class: 'ma-num', text: s.rss ? size(s.rss, x) : '' }))))) : null,
    h('div', {}, h('h4', { text: t('ma_incDid') }), done.length
      ? h('ol', { class: 'ma-plain' }, done.map(([a, text]) => h('li', {}, h('span', { class: 'ma-time', text: clock(a.at) }), h('span', { class: 'ma-grow', text }))))
      : h('p', { class: 'muted', text: t('ma_incNothing') })));
}

export function machineView(root) {
  let dead = false, all = false;
  const openIncidents = new Set();
  root.classList.add('ma-view');

  const pill = h('span', { class: 'ma-pill' });
  const since = h('span', { class: 'muted' });
  const head = h('header', { class: 'in-head' },
    h('div', { class: 'in-title' }, h('h2', { class: 'in-h', text: t('ma_title') }), pill, since),
    h('div', { class: 'in-actions' }, button(t('settings'), () => openSettings('machine'), { icon: 'settings' })));
  const say = h('div', { class: 'ma-say', role: 'status' });
  const stats = h('dl', { class: 'in-stats' });
  const section = (key, ...rest) => h('section', { class: 'ma-section' }, h('h3', { text: t(key) }), ...rest);
  const list = h('ul', { class: 'ma-list' });
  const more = h('button', { type: 'button', class: 'btn', onclick: () => { all = !all; render(); } });
  const none = h('p', { class: 'muted', text: t('ma_noSessions') });
  const queue = h('div', {}), heavy = h('div', {}), incidents = h('div', {});
  const body = h('div', { class: 'in-body', tabindex: '0', role: 'region', 'aria-label': t('ma_title'), hidden: true },
    say, stats, section('ma_sessions', none, list, more), section('ma_queue', queue), section('ma_heavy', heavy), section('ma_incidents', incidents));
  const state = h('div', { class: 'in-fill' }, stateBlock(t('loading'), { kind: 'loading' }));
  root.append(head, state, body);

  function stat(key, value, note, level) {
    return h('div', { class: 'in-stat' + (level ? ' is-' + level : '') }, h('dt', { text: t(key) }), h('dd', { text: value }), note ? h('dd', { class: 'in-detail', text: note }) : null);
  }
  function renderStats(m) {
    const r = m.reading;
    if (!r) { stats.replaceChildren(); return; }
    const bad = (...codes) => m.reasons.find((x2) => codes.includes(x2.code))?.level;
    const disk = r.disks?.length ? r.disks.reduce((a, b) => (b.free < a.free ? b : a)) : null;
    stats.replaceChildren(...[
      stat('ma_memory', t('ma_unitGb', { n: gb(r.memAvailable) }), t('ma_ofGb', { n: gb(r.memTotal) }), bad('memory')),
      stat('ma_processor', r.cpu === null || r.cpu === undefined ? '…' : Math.round(r.cpu) + '%', t('ma_onCores', { n: r.cores }), bad('cpu')),
      r.load1 !== null && r.load1 !== undefined ? stat('ma_load', String(Math.round(r.load1 * 10) / 10), t('ma_onCores', { n: r.cores }), bad('load')) : null,
      r.swapTotal ? stat('ma_swap', t('ma_unitGb', { n: gb(r.swapUsed) }), t('ma_ofGb', { n: gb(r.swapTotal) }), bad('swap', 'swapping')) : null,
      r.psi?.memory ? stat('ma_stall', Math.round(r.psi.memory.some) + '%', t('ma_ofTime'), bad('stall')) : null,
      disk ? stat('ma_disk', t('ma_unitGb', { n: gb(disk.free) }), t('ma_ofGb', { n: gb(disk.total) }), bad('disk', 'io')) : null,
    ].filter(Boolean));
  }

  function createRow() {
    const mark = agentMark(null, 'small');
    const name = h('button', { type: 'button', class: 'in-open', onclick: () => { if (store.session(node.s.session)) wb.openSession(node.s.session); } });
    const who = h('span', { class: 'muted' }), job = h('span', { class: 'ma-job' }), chips = h('span', { class: 'ma-chips' });
    const mem = h('span', { class: 'ma-num' }), cpu = h('span', { class: 'ma-num' }), fill = h('span', {});
    const toggle = h('button', { type: 'button', class: 'btn in-small', onclick: () => run(() => data.act(node.s.frozen ? 'machine/thaw' : 'machine/freeze', { session: node.s.session })) });
    const menu = h('button', { type: 'button', class: 'iconbtn', 'aria-haspopup': 'menu', onclick: () => sessionMenu(node.s, menu) }, icon('dots'));
    const el = h('li', { class: 'ma-row' }, h('div', { class: 'ma-main' }, h('div', { class: 'ma-line' }, mark, name, chips), h('div', { class: 'ma-line ma-sub' }, who, job)),
      h('div', { class: 'ma-use' }, mem, cpu, h('span', { class: 'ma-bar' }, fill)), h('div', { class: 'ma-acts' }, toggle, menu));
    const node = { el, s: null, mark, name, who, job, chips, mem, cpu, fill, toggle, menu };
    return node;
  }
  function updateRow(node, s) {
    const total = data.data.view.reading?.memTotal || 1;
    node.s = s;
    setText(node.name, sessionName(s));
    node.mark.hidden = !s.agent;
    if (s.agent) setMark(node.mark, s.agent);
    setText(node.who, [s.crew && `${s.crew} · ${s.member}${s.lead ? ' (' + t('ma_lead') + ')' : ''}`, !s.agent && t('ma_terminal'), t('ma_procs', { n: s.processes })].filter(Boolean).join('  ·  '));
    setText(node.job, s.jobs.length ? s.jobs[0].command + (s.jobs.length > 1 ? ' +' + (s.jobs.length - 1) : '') : '');
    node.job.hidden = !s.jobs.length;
    node.chips.replaceChildren(...[
      s.frozen ? h('span', { class: 'chip ma-ice', title: t(s.frozen.by === 'guard' ? 'ma_frozenWhole' : 'ma_frozenUser'), text: t('ma_frozen') + ' · ' + duration(Date.now() - s.frozen.at) }) : null,
      s.expendable ? h('span', { class: 'chip', text: t('ma_expendable') }) : null].filter(Boolean));
    setText(node.mem, s.rss === null ? '' : size(s.rss, x));
    setText(node.cpu, s.cpu === null || s.cpu === undefined ? '' : Math.round(s.cpu) + '%');
    node.fill.style.width = Math.min(100, (s.rss || 0) / total * 100) + '%';
    const can = actionsOf(s);
    node.toggle.hidden = !can.freeze && !can.thaw;
    setText(node.toggle, t(s.frozen ? 'ma_thaw' : 'ma_freeze'));
    setAttr(node.toggle, 'aria-label', t(s.frozen ? 'ma_thaw' : 'ma_freeze') + ': ' + sessionName(s));
    setAttr(node.menu, 'aria-label', t('ma_actions', { name: sessionName(s) }));
    setClass(node.el, 'ma-row' + (s.frozen ? ' is-frozen' : ''));
  }

  // What waits for the machine says so in the server's codes; the rest waits for its crew.
  const waitText = (w) => {
    if (!w.why) return t('ma_queueCrew');
    return reasonsText(data.data.view.reasons, x) || (w.why.params?.needs ? t('ma_e_memory', { ...w.why.params, what: t('ma_k_delegation') }) : w.why.message);
  };
  function renderQueue(m) {
    queue.replaceChildren(m.waiting.length ? h('ul', { class: 'ma-list' }, m.waiting.map((w) => h('li', { class: 'ma-row' },
      h('div', { class: 'ma-main' }, h('div', { class: 'ma-line' }, h('b', { text: w.name }), h('span', { class: 'ma-ellipsis', text: w.title })),
        h('div', { class: 'ma-line ma-sub' }, h('span', { class: 'muted', text: [w.crew, waitText(w)].filter(Boolean).join('  ·  ') }))),
      w.why && m.level !== 'emergency' && w.kind === 'delegation' ? h('div', { class: 'ma-acts' }, h('button', { type: 'button', class: 'btn in-small', 'aria-label': t('ma_anyway') + ': ' + w.name, text: t('ma_anyway'),
        onclick: async () => { if (await askDialog({ title: t('ma_anywayTitle'), body: waitText(w) + '. ' + t('ma_anywayNote'), okLabel: t('ma_anyway') })) await run(() => data.act('crews/delegations/start', { mission: w.mission, id: w.id })); } })) : null)))
      : h('p', { class: 'muted', text: t('ma_queueNone') }));
  }
  function renderHeavy(m) {
    const row = (chip, command, note) => h('li', { class: 'ma-row' }, h('div', { class: 'ma-main' }, h('div', { class: 'ma-line' }, h('span', { class: 'chip', text: chip }), h('code', { class: 'ma-ellipsis', title: command, text: command })),
      note ? h('div', { class: 'ma-line ma-sub' }, h('span', { class: 'muted', text: note })) : null));
    const where = (j) => (j.workspaceId && store.workspace(j.workspaceId)?.name) || '';
    const rows = [
      ...m.jobs.running.map((j) => row(t('ma_running') + (j.startedAt ? ' · ' + duration(Date.now() - j.startedAt) : ''), j.command, where(j))),
      ...m.jobs.waiting.map((j) => row(t('ma_place', { n: j.place }), j.command, where(j))),
      ...m.outside.map((j) => row(t('ma_outside'), j.command, j.rss ? size(j.rss, x) : '')),
    ];
    heavy.replaceChildren(h('p', { class: 'muted', text: t('ma_heavyHint', { n: m.jobs.slots }) }), rows.length ? h('ul', { class: 'ma-list' }, rows) : h('p', { class: 'muted', text: t('ma_heavyNone') }));
  }
  let drawn = '';
  function renderIncidents() {
    const all2 = data.data.incidents;
    if (!all2) return;
    const signature = JSON.stringify([all2.map((i) => [i.id, i.endedAt, i.timeline.length, i.actions.length]), [...openIncidents]]);
    if (signature === drawn) return; // keeps what is being read, and the focus
    drawn = signature;
    incidents.replaceChildren(...(all2.length ? all2.slice(0, 20).map((i) => {
      const details = h('details', { class: 'ma-inc' }, h('summary', {},
        h('span', { class: 'ma-pill is-' + (i.unclean ? 'emergency' : i.level), text: i.unclean ? t(i.unclean === 'machine' ? 'ma_incCrash' : 'ma_incStop') : t('ma_l_' + i.level) }),
        h('span', { class: 'ma-grow', text: (i.reasons || []).slice(0, 1).map((r) => reasonText(r, x)).join('') }),
        h('span', { class: 'muted', text: clock(i.startedAt) + ' · ' + (i.endedAt ? duration(Math.max(1000, i.endedAt - i.startedAt)) : t('ma_incOpen')) })));
      if (openIncidents.has(i.id)) { details.open = true; details.append(incidentDetail(i)); }
      details.addEventListener('toggle', () => {
        if (details.open === openIncidents.has(i.id)) return;
        if (details.open) { openIncidents.add(i.id); details.append(incidentDetail(i)); } else { openIncidents.delete(i.id); details.lastElementChild.remove(); }
      });
      return details;
    }) : [h('p', { class: 'muted', text: t('ma_incNone') })]));
  }

  function render() {
    const m = data.data.view;
    if (dead || !m) return;
    state.hidden = true;
    body.hidden = false;
    setText(pill, t('ma_l_' + m.level) + (m.mode === 'watch' ? ' · ' + t('ma_watching') : ''));
    setClass(pill, 'ma-pill is-' + m.level);
    pill.hidden = m.mode === 'off';
    setText(since, m.level !== 'normal' && m.since ? t('ma_since', { time: clock(m.since) }) : '');
    setClass(say, 'ma-say is-' + (m.mode === 'off' ? 'normal' : m.level));
    say.replaceChildren(...[m.reasons.length ? h('strong', { text: reasonsText(m.reasons, x) }) : null, h('span', { text: t(doingKey(m)) })].filter(Boolean));
    renderStats(m);
    const shown = all ? m.sessions : m.sessions.filter((s, i) => i < SHOWN || s.frozen);
    reconcile(list, shown, (s) => s.session, createRow, updateRow);
    none.hidden = m.sessions.length > 0;
    more.hidden = m.sessions.length <= SHOWN;
    setText(more, all ? t('ma_less') : t('ma_more', { n: m.sessions.length - shown.length }));
    renderQueue(m);
    renderHeavy(m);
    renderIncidents();
  }

  let level = null;
  async function load() {
    try {
      await data.readView();
      const now = data.data.view;
      if (!data.data.incidents || level !== now.level || now.incident) { level = now.level; await data.readIncidents(); }
    } catch (e) {
      if (!dead && !data.data.view) state.replaceChildren(stateBlock(e.message, { kind: 'error', actions: [button(t('retry'), load)] }));
    }
  }
  const off = data.on('view', render);
  // What is pressed or read in the list is not taken away under the finger: only its text changes.
  const stop = whileShown(root, () => (data.data.summary?.level === 'normal' ? 5000 : 2500), load);
  let told = '';
  const offSummary = data.on('summary', () => { const s = data.data.summary; const next = s && s.level + s.frozen; if (next !== told) { told = next; if (data.data.view && s !== data.data.view) load(); } });
  render();
  load();
  return { destroy() { dead = true; off(); offSummary(); stop(); } };
}
