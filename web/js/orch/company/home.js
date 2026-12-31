// The company home: what waits for the user on top, then the departments, the objectives and what
// each cycle did; the budget with its brakes on the side.
import { h, icon, iconButton, setText } from '../../core/dom.js';
import { isOwner } from '../../core/role.js';
import { t } from '../../i18n/index.js';
import { askDialog } from '../../ui/dialog.js';
import { toast } from '../../ui/toast.js';
import { openMenu } from '../../ui/menu.js';
import { button, option, stateBlock, when, whenFull } from '../ui.js';
import { errorText } from '../text.js';
import * as crews from '../crews/data.js';
import { missionStatus, portrait, projectName } from '../crews/ui.js';
import { openOffice } from '../crews/office.js';
import { openCrewEditor } from '../crews/editor.js';
import { openCrewView } from '../crews/views.js';
import * as data from './data.js';
import { decision, holding, isLive, meterTone, moved, proposed, pulse, rebase, sortObjectives } from './model.js';
import { bar, brakeText, chip, limitName, money, people, percent, rhythmText } from './ui.js';
import { openCompanyForm } from './form.js';
import { openObjective } from './objective.js';

const prefs = { id: null };
const views = new Set();
const ORDER = ['banner', 'plan', 'needs', 'chart', 'objectives', 'cycles', 'clock', 'budget', 'digest'];

export function openCompanies(id) {
  if (id) prefs.id = id;
  openCrewView({ key: 'companies', title: () => t('or_coTitle'), icon: 'or-company', build: homeView });
  for (const paint of views) paint();
}
export const newCompany = () => openCompanyForm(null, { onSaved: (c) => openCompanies(c.id) });

const missionLink = (id, title) => h('button', { type: 'button', class: 'cr-link co-mission', dataset: { id: 'm' + id }, text: title, onclick: () => { if (crews.missions.has(id)) openOffice(id); else toast(t('or_coMissionGone'), 'info'); } });
const section = (id, title, tools, ...children) => h('section', { class: 'co-section', dataset: { part: id }, 'aria-label': title },
  h('div', { class: 'co-section-head' }, h('h3', { text: title }), tools), ...children);
const brakeList = (list) => h('ul', { class: 'co-brakes' }, list.map((b) => h('li', {}, icon('blocked'), h('span', { text: brakeText(b) }))));

function homeView(root) {
  root.classList.add('co-home');
  const pick = h('select', { class: 'cr-filter co-pick', 'aria-label': t('or_coCompany') });
  const state = h('span', { class: 'co-state', role: 'status' });
  const tools = h('div', { class: 'or-head-tools' });
  const top = h('div', { class: 'co-top' });
  const main = h('div', { class: 'co-main' });
  const side = h('div', { class: 'co-side' });
  const page = h('div', { class: 'co-page' }, top, h('div', { class: 'co-cols' }, main, side));
  const instead = h('div', { class: 'co-instead' });
  root.append(h('div', { class: 'or-head' }, h('div', { class: 'or-head-row' }, pick, state), tools), instead, page);
  pick.addEventListener('change', () => { prefs.id = pick.value; paint(); });

  const slots = new Map(); // part -> its node, replaced only when it changed
  const open = new Set();  // what the user unfolded
  let draft = null;        // the user's answer to the plan, before it is sent
  let cycles = null;       // { id, list, digests }
  let asked = 0;
  let busy = false;
  let shown = null;       // the company the page was painted for
  const company = () => data.companies.get(prefs.id) || null;

  async function run(work, done) {
    if (busy) return undefined;
    busy = true;
    paint();
    let result;
    try {
      result = await work();
      if (done) toast(typeof done === 'function' ? done(result) : done, 'success');
    } catch (e) { toast(errorText(e), 'error'); }
    busy = false;
    paint();
    return result;
  }
  const act = (path, body, done) => run(() => data.act('companies/' + path, body), done);

  // A row replaced under a finger loses the tap: what looks the same stays.
  function put(parent, part, node) {
    const old = slots.get(part);
    if (!node) { old?.remove(); slots.delete(part); return; }
    if (old && old.parentNode === parent) {
      if (old.isEqualNode(node)) return;
      const focus = old.contains(document.activeElement) ? document.activeElement.closest('[data-id]')?.dataset.id : null;
      old.replaceWith(node);
      if (focus) node.querySelector(`[data-id="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
    } else {
      // In the order of the page, whatever came first.
      const later = ORDER.slice(ORDER.indexOf(part) + 1).map((p) => slots.get(p)).find((el) => el?.parentNode === parent);
      parent.insertBefore(node, later || null);
    }
    slots.set(part, node);
  }
  const fold = (id, summary, ...children) => {
    const el = h('details', { class: 'co-fold', open: open.has(id), dataset: { fold: id } }, h('summary', { dataset: { id: 'f' + id } }, summary), ...children);
    el.addEventListener('toggle', () => { if (el.open) open.add(id); else open.delete(id); });
    return el;
  };

  // ---- the head -----------------------------------------------------------------

  const starting = (c) => c.killedAt || !c.cycle;
  async function resume(c) {
    if (c.killedAt && !await askDialog({ title: t('or_coResumeTitle', { name: c.name }), body: t('or_coResumeKilled'), okLabel: t('or_coStart') })) return;
    act('resume', { id: c.id }, t('or_coStarted', { name: c.name }));
  }
  async function kill(c) {
    const n = c.departments.reduce((sum, d) => sum + d.open.length, 0);
    if (!await askDialog({ title: t('or_coKillTitle', { name: c.name }), body: t(n === 1 ? 'or_coKillBodyOne' : 'or_coKillBody', { n }), okLabel: t('or_coKill'), danger: true })) return;
    act('kill', { id: c.id }, t('or_coKilled', { name: c.name }));
  }
  async function drop(c) {
    if (!await askDialog({ title: t('or_coDeleteTitle', { name: c.name }), body: t('or_coDeleteBody'), okLabel: t('or_coDelete'), danger: true })) return;
    run(() => data.remove(c.id), t('or_coDeleted', { name: c.name }));
  }
  function paintHead(c, all) {
    const sig = JSON.stringify(all.map((x) => [x.id, x.name]));
    if (pick.dataset.sig !== sig) {
      pick.dataset.sig = sig;
      pick.replaceChildren(...all.map((x) => option(x.id, x.name)));
    }
    pick.value = c.id;
    pick.disabled = all.length < 2;
    const word = pulse(c);
    if (state.dataset.word !== word) { state.dataset.word = word; state.replaceChildren(chip(word, t('or_coPulse_' + word))); }
    const running = c.state === 'running';
    const free = !c.cycle || !isLive(c.cycle) || c.cycle.status === 'running' || c.cycle.status === 'held';
    const next = !isOwner() ? h('div', { class: 'co-tools' }) : h('div', { class: 'co-tools' },
      running ? button(t('or_coCycleNow'), () => act('cycle', { id: c.id }), { icon: 'or-play' }) : null,
      running ? button(t('or_coPause'), () => act('pause', { id: c.id }, t('or_coPaused', { name: c.name })), { icon: 'or-pause' })
        : button(t(starting(c) ? 'or_coStart' : 'or_coResume'), () => resume(c), { kind: 'primary', icon: 'or-play' }),
      running || c.departments.some((d) => d.open.length) || c.budget.active ? button(t('or_coKill'), () => kill(c), { kind: 'danger', icon: 'or-stop' }) : null,
      iconButton('dots', t('or_coMore'), (e) => openMenu([
        { label: t('or_coSettings'), icon: 'settings', action: () => openCompanyForm(c.id) },
        { label: t('or_coDigestNow'), icon: 'info', disabled: !c.reports.digest, action: () => { open.add('digest'); slots.get('digest')?.querySelector('details')?.setAttribute('open', ''); slots.get('digest')?.scrollIntoView({ block: 'center' }); } },
        { label: t('or_coNew'), icon: 'plus', action: newCompany },
        '-',
        { label: t('or_coDelete'), icon: 'trash', danger: true, action: () => drop(c) },
      ], e.currentTarget)));
    const buttons = next.querySelectorAll('button');
    for (const b of buttons) b.disabled = busy;
    if (running && buttons[0]) buttons[0].disabled = busy || !free || c.cycle?.status === 'held';
    if (!tools.firstElementChild?.isEqualNode(next)) tools.replaceChildren(next);
  }

  // ---- what matters now ------------------------------------------------------------

  function banner(c) {
    const held = holding(c);
    if (c.state !== 'running') {
      const text = c.killedAt ? t('or_coKilledNote', { at: when(c.killedAt) }) : c.cycle ? t('or_coPausedNote') : t('or_coNewNote');
      return h('div', { class: 'co-banner is-' + (c.killedAt ? 'killed' : 'paused') }, h('div', {}, h('strong', { text: t('or_coPulse_' + pulse(c)) }), h('p', { text })));
    }
    if (!held.length) return null;
    return h('div', { class: 'co-banner is-held' }, h('div', {}, h('strong', { text: t(c.cycle.status === 'held' ? 'or_coHeldCycle' : 'or_coHeldWork') }), brakeList(held), h('p', { class: 'muted', text: t('or_coHeldNote') })));
  }

  function planCard(c) {
    const items = proposed(c);
    if (!items.length) { draft = null; return null; }
    draft = rebase(draft, c);
    const change = () => paint();
    const keep = draft.order.length - draft.dropped.size;
    const rows = draft.order.map((id, n) => {
      const i = items.find((x) => x.id === id);
      const off = draft.dropped.has(id);
      const o = c.objectives.find((x) => x.id === i.objective);
      const d = c.departments.find((x) => x.id === i.department);
      const box = h('input', { type: 'checkbox', checked: !off, dataset: { id: 'c' + id }, 'aria-label': t('or_coApproveItem', { title: i.title }), onchange: () => { if (box.checked) draft.dropped.delete(id); else draft.dropped.add(id); change(); } });
      box.checked = !off;
      const note = off ? h('input', { type: 'text', class: 'co-note', maxlength: '500', placeholder: t('or_coWhyNot'), 'aria-label': t('or_coWhyNot'), dataset: { id: 'n' + id }, oninput: () => { draft.notes[id] = note.value; } }) : null;
      if (note) note.value = draft.notes[id] || '';
      const move = (step, name, label) => {
        const b = iconButton(name, t(label, { title: i.title }), () => { draft.order = moved(draft.order, id, step); change(); });
        b.dataset.id = name + id;
        b.disabled = n + step < 0 || n + step >= draft.order.length;
        return b;
      };
      return h('li', { class: 'co-item' + (off ? ' is-off' : '') },
        isOwner() ? h('label', { class: 'co-item-check' }, box) : null,
        h('div', { class: 'co-item-main' },
          h('strong', { text: i.title }),
          h('span', { class: 'muted', text: [d?.name, projectName(i.project), o && t('or_coFor', { title: o.title })].filter(Boolean).join(' · ') }),
          i.despite ? h('p', { class: 'co-despite', text: t('or_coDespite', { why: i.despite }) }) : null,
          fold('brief' + id, t('or_coBrief'), h('p', { class: 'co-text', text: i.brief })), note),
        isOwner() ? h('div', { class: 'co-item-move' }, move(-1, 'up', 'or_coUp'), move(1, 'down', 'or_coDown')) : null);
    });
    const send = async () => {
      const body = decision(c, draft);
      const sent = await act('plan/decide', body, body.approve.length ? t('or_coApproved') : t('or_coVetoed'));
      if (sent) draft = null;
    };
    const go = button(t(keep === 0 ? 'or_coDropAll' : keep === 1 ? 'or_coApproveOne' : 'or_coApprove', { n: keep }), send, { kind: keep ? 'primary' : 'danger' });
    go.disabled = busy;
    go.dataset.id = 'go';
    return h('section', { class: 'co-plan', 'aria-label': t('or_coPlan') },
      h('div', { class: 'co-plan-head' }, portrait(c.chief.avatar, c.chief.name || '?', { size: '' }),
        h('div', {}, h('h3', { text: t('or_coPlanTitle', { n: c.cycle.n }) }), h('p', { class: 'muted', text: t('or_coPlanNote') }))),
      c.cycle.summary ? h('blockquote', { class: 'co-text co-words', text: c.cycle.summary }) : null,
      h('ol', { class: 'co-items' }, rows),
      isOwner() ? h('div', { class: 'co-plan-foot' }, go) : null);
  }

  // Everything else that waits for the user.
  function needs(c) {
    const rows = [
      ...c.departments.flatMap((d) => d.open.filter((m) => m.status === 'review').map((m) => [t('or_coNeedReview'), missionLink(m.id, m.title)])),
      ...c.departments.flatMap((d) => d.open.filter((m) => m.leadGone).map((m) => [t('or_coNeedLead'), missionLink(m.id, m.title)])),
      ...c.departments.flatMap((d) => d.open.filter((m) => crews.missions.get(m.id)?.requests?.length).map((m) => [t('or_coNeedApproval'), missionLink(m.id, m.title)])),
      ...c.objectives.filter((o) => o.claimed && o.status === 'open').map((o) => [t('or_coNeedConfirm'), h('span', { text: o.title }), h('span', { class: 'co-need-say muted', text: o.claimed.text }),
        isOwner() ? h('span', { class: 'co-need-do' },
          button(t('or_coConfirm'), () => act('objectives/save', { company: c.id, id: o.id, status: 'achieved', progress: 100 }), { kind: 'or-mini primary' }),
          button(t('or_coNotYet'), () => act('objectives/save', { company: c.id, id: o.id, claimed: null }), { kind: 'or-mini' })) : null]),
    ];
    return rows.length ? section('needs', t('or_coNeeds'), null, h('ul', { class: 'co-needs' }, rows.map(([what, ...rest]) => h('li', {}, h('span', { class: 'chip warn', text: what }), ...rest)))) : null;
  }

  // ---- the departments --------------------------------------------------------------

  function chart(c) {
    const chiefState = c.cycle?.status === 'thinking' || c.cycle?.status === 'starting' ? 'thinking' : c.cycle?.status === 'held' ? 'held' : 'idle';
    const crewButton = (id, name) => (isOwner() && crews.crews.has(id) ? h('button', { type: 'button', class: 'cr-link', dataset: { id: 'crew' + id }, title: t('or_coOpenCrew', { name }), text: name, onclick: () => openCrewEditor(id) }) : h('span', { text: name || t('or_coCrewGone') }));
    const boxes = c.departments.map((d) => h('li', { class: 'co-dept is-' + d.state },
      h('div', { class: 'co-dept-head' }, h('strong', { text: d.name }), chip(d.state, t('or_coDept_' + d.state))),
      h('p', { class: 'co-remit', text: d.remit }),
      d.open.length ? h('ul', { class: 'co-open' }, d.open.map((m) => h('li', {}, missionStatus(m.status), missionLink(m.id, m.title)))) : null,
      h('div', { class: 'co-dept-foot' }, people(d.people), h('span', { class: 'muted co-crew' }, crewButton(d.crew, d.crewName)))));
    return section('chart', t('or_coDepartments'), null,
      h('div', { class: 'co-chart' },
        h('div', { class: 'co-chief is-' + chiefState }, portrait(c.chief.avatar, c.chief.name || '?', { size: 'l' }),
          h('div', {}, h('strong', { text: c.chief.name || t('or_coCrewGone') }), h('span', { class: 'muted', text: t('or_coChief') }), h('span', { class: 'muted co-crew' }, crewButton(c.chief.crew, c.chief.crewName))),
          chip(chiefState, t('or_coChief_' + chiefState))),
        h('ul', { class: 'co-depts' }, boxes)));
  }

  // ---- the objectives ------------------------------------------------------------------

  function objectives(c) {
    const add = isOwner() ? button(t('or_coAddObjective'), () => openObjective(c), { icon: 'plus', kind: 'or-mini' }) : null;
    if (add) add.dataset.id = 'add-objective';
    if (!c.objectives.length) return section('objectives', t('or_coObjectives'), add, h('p', { class: 'muted co-none', text: t('or_coNoObjectives') }));
    return section('objectives', t('or_coObjectives'), add, h('ul', { class: 'co-objectives' }, sortObjectives(c.objectives).map((o) => {
      const last = o.notes[o.notes.length - 1];
      return h('li', { class: 'co-objective is-' + o.status },
        h('div', { class: 'co-objective-head' },
          h('span', { class: 'co-priority is-' + o.priority, text: t('or_coPriority_' + o.priority) }),
          isOwner() ? h('button', { type: 'button', class: 'cr-name', dataset: { id: 'o' + o.id }, text: o.title, onclick: () => openObjective(c, o.id) }) : h('strong', { text: o.title }),
          o.status === 'open' ? null : chip(o.status, t('or_coStatus_' + o.status))),
        h('p', { class: 'muted', text: o.result }),
        h('div', { class: 'co-progress' }, bar(o.progress || 0, null, o.status === 'achieved' ? 'done' : 'plain', t('or_coProgressOf', { title: o.title })), h('span', { text: o.progress === null ? t('or_coNoFigure') : percent(o.progress) })),
        h('p', { class: 'co-objective-meta muted', text: [c.departments.find((d) => d.id === o.department)?.name, t(o.missions.length === 1 ? 'or_coMissionOne' : 'or_coMissions', { n: o.missions.length }), o.autonomy ? t('or_coAutonomy_' + o.autonomy) : ''].filter(Boolean).join(' · ') }),
        last ? h('p', { class: 'co-evidence' }, h('span', { class: 'muted', text: t('or_coCycleN', { n: last.n }) + ' ' }), last.text) : null);
    })));
  }

  // ---- the cycles -----------------------------------------------------------------------

  const linkLines = (title, list, each) => (list.length ? h('div', { class: 'co-block' }, h('h4', { text: title }), h('ul', {}, list.map(each))) : null);
  const reportLines = (r) => [
    linkLines(t('or_coRepDone'), r.moved, (m) => h('li', {}, missionLink(m.mission, m.title), m.summary ? h('span', { class: 'muted', text: ' ' + m.summary }) : null)),
    linkLines(t('or_coRepBlocked'), r.blocked, (m) => h('li', {}, missionStatus(m.status), missionLink(m.mission, m.title))),
  ];
  const spent = (r) => [t(r.spend.missions === 1 ? 'or_coMissionOne' : 'or_coMissions', { n: r.spend.missions }), t(r.spend.agents === 1 ? 'or_coAgentOne' : 'or_coAgents', { n: r.spend.agents }), r.spend.costUsd === null ? '' : money(r.spend.costUsd),
    ...r.spend.usage.map((u) => `${u.name} ${limitName(u)} ${percent(u.pct)}`)].filter(Boolean).join(' · ');

  function cycleRow(c, e, latest) {
    const dept = (id) => c.departments.find((d) => d.id === id)?.name || t('or_coDeptGone');
    const counts = [e.items.filter((i) => i.state === 'started').length, e.items.filter((i) => i.state === 'waiting').length];
    const brief = e.reason ? brakeText({ code: e.reason.code, params: e.reason.params, message: e.reason.message })
      : [counts[0] ? t(counts[0] === 1 ? 'or_coStartedOne' : 'or_coStartedN', { n: counts[0] }) : '', counts[1] ? t('or_coWaitingN', { n: counts[1] }) : '', !counts[0] && !counts[1] && e.status === 'closed' ? t('or_coNothingStarted') : ''].filter(Boolean).join(' · ');
    const key = 'cycle' + e.id;
    if (latest && !open.has('seen' + key)) { open.add('seen' + key); open.add(key); }
    const seen = e.saw && [
      t('or_coSawMissions', { open: e.saw.departments.reduce((n, d) => n + d.open.length, 0), done: e.saw.departments.reduce((n, d) => n + d.done.length, 0), failed: e.saw.departments.reduce((n, d) => n + d.failed.length, 0) }),
      t('or_coSawBudget', { left: e.saw.leftToday }), ...e.saw.usage.map((u) => `${u.name} ${limitName(u)} ${percent(u.pct)}`)].join(' · ');
    return h('li', { class: 'co-cycle is-' + e.status },
      fold(key, h('span', { class: 'co-cycle-head' },
        h('strong', { text: t('or_coCycleN', { n: e.n }) }), chip(e.status, t('or_coCycle_' + e.status)), h('span', { class: 'muted', text: when(e.at) }), h('span', { class: 'co-cycle-brief', text: brief })),
      h('div', { class: 'co-cycle-body' },
        e.summary ? h('blockquote', { class: 'co-text co-words' }, h('cite', { text: t('or_coChiefSays') }), e.summary) : null,
        linkLines(t('or_coAssigned'), e.items, (i) => h('li', { class: 'co-line' },
          i.mission && crews.missions.has(i.mission) ? missionStatus(crews.missions.get(i.mission).status) : h('span', { class: 'co-line-state is-' + i.state, text: t('or_coItem_' + i.state) }), h('span', { class: 'co-line-dept', text: dept(i.department) }), i.mission ? missionLink(i.mission, i.title) : h('span', { text: i.title }),
          i.despite ? h('span', { class: 'muted', text: t('or_coDespite', { why: i.despite }) }) : null,
          i.state === 'waiting' && i.hold?.length ? h('span', { class: 'co-hold', text: i.hold.map(brakeText).join(' ') }) : null,
          i.note && i.state !== 'started' ? h('span', { class: 'muted', text: i.state === 'vetoed' ? i.note : '' }) : null)),
        linkLines(t('or_coLeft'), e.left, (l) => h('li', {}, h('span', { class: 'co-line-dept', text: dept(l.department) }), h('span', { class: 'muted', text: l.why || t('or_coNoReason') }))),
        ...(e.report ? reportLines(e.report) : []),
        linkLines(t('or_coHeldBy'), e.heldBy || [], (b) => h('li', {}, h('span', { text: brakeText(b) }), h('span', { class: 'muted', text: ` ${when(b.at)} – ${b.until ? when(b.until) : t('or_coNow')}` }))),
        seen ? h('p', { class: 'muted co-saw', text: t('or_coSaw', { what: seen }) }) : null,
        e.report ? h('p', { class: 'muted co-saw', text: t('or_coSpent', { what: spent(e.report) }) }) : null,
        e.skipped ? h('p', { class: 'muted', text: t(e.skipped === 1 ? 'or_coSkippedOne' : 'or_coSkipped', { n: e.skipped }) }) : null)));
  }
  function timeline(c) {
    const list = cycles?.id === c.id ? cycles.list.filter((e) => e.id !== c.cycle?.id) : [];
    const all = (c.cycle ? [c.cycle] : []).concat(list);
    return section('cycles', t('or_coCycles'), null, all.length ? h('ol', { class: 'co-cycles' }, all.map((e, n) => cycleRow(c, e, n === 0)))
      : h('p', { class: 'muted co-none', text: t('or_coNoCycles') }));
  }

  // ---- the side ---------------------------------------------------------------------------

  function clock(c) {
    const rows = [
      [t('or_coRhythm'), rhythmText(c.rhythm.trigger)],
      [t('or_coNext'), c.rhythm.nextRun ? whenFull(c.rhythm.nextRun) : t(c.state === 'running' ? 'or_coNextManual' : 'or_coNextPaused')],
      [t('or_coDecides'), t('or_coAutonomy_' + c.autonomy)],
      [t('or_coQuiet'), c.quiet ? `${c.quiet.from} – ${c.quiet.to}` : t('or_coQuietNone')],
      [t('or_coProjects'), c.projects.map(projectName).join(', ')],
    ];
    return section('clock', t('or_coHow'), isOwner() ? iconButton('settings', t('or_coSettings'), () => openCompanyForm(c.id)) : null,
      c.purpose ? h('p', { class: 'co-purpose', text: c.purpose }) : null,
      h('dl', { class: 'co-facts' }, rows.map(([k, v]) => h('div', {}, h('dt', { text: k }), h('dd', { text: v })))));
  }

  function budget(c) {
    const count = (label, n, max) => h('div', { class: 'co-meter' }, h('div', { class: 'co-meter-head' }, h('span', { text: label }), h('span', { text: t('or_coOf', { n, max }) })), bar((n / max) * 100, null, n >= max ? 'over' : 'plain', label));
    return section('budget', t('or_coBudget'), null,
      count(t('or_coMissionsToday'), c.budget.startedToday, c.limits.missionsPerDay), count(t('or_coAgentsNow'), c.budget.active, c.limits.maxAgents),
      ...c.budget.meters.map((m) => h('div', { class: 'co-service' },
        h('h4', {}, h('span', { text: m.name }), m.ceiling === null ? h('span', { class: 'chip', text: t('or_coWaived') }) : null),
        ...m.rows.filter((r) => r.pct !== null).map((r) => h('div', { class: 'co-meter' },
          h('div', { class: 'co-meter-head' }, h('span', { text: limitName(r) }), h('span', { text: r.cap === undefined ? percent(r.pct) : `${money(r.spent)} / ${money(r.cap)}` })),
          bar(r.pct, r.max, meterTone(r), `${m.name}, ${limitName(r)}`),
          r.max !== null ? h('p', { class: 'muted co-meter-note', text: t('or_coStopsAbove', { pct: percent(r.max) }) }) : null)),
        m.brakes.length ? brakeList(m.brakes) : !m.rows.length && m.ceiling === null ? h('p', { class: 'muted co-meter-note', text: t('or_coWaivedNote') }) : m.free ? h('p', { class: 'muted co-meter-note', text: t('or_coFree') }) : null)),
      isOwner() ? null : h('p', { class: 'muted co-meter-note', text: t('or_coOwnerMeters') }));
  }

  // Kept as it is while the user writes.
  const words = h('textarea', { rows: '3', maxlength: '2000', placeholder: t('or_coTellPlaceholder'), 'aria-label': t('or_coTell') });
  const tellNote = h('p', { class: 'muted co-meter-note' });
  const waiting = h('ul', { class: 'co-notes' });
  const tellBox = section('tell', t('or_coTell'), null, words, h('div', { class: 'co-tell-foot' }, tellNote, button(t('or_coSend'), async () => {
    const text = words.value.trim();
    if (!text) { words.focus(); return; }
    const sent = await act('message', { id: prefs.id, text }, (r) => t(r.delivered === 'now' ? 'or_coToldNow' : 'or_coToldNext'));
    if (sent) words.value = '';
  }, { kind: 'or-mini primary' })), waiting);
  function paintTell(c) {
    if (!isOwner()) { tellBox.remove(); return; }
    if (tellBox.parentNode !== side) side.append(tellBox);
    setText(tellNote, t(['thinking', 'proposed'].includes(c.cycle?.status) ? 'or_coTellNow' : 'or_coTellNext'));
    const next = h('ul', { class: 'co-notes' }, c.notes.map((n) => h('li', { text: n.text })));
    if (!waiting.isEqualNode(next)) waiting.replaceChildren(...next.childNodes);
    waiting.hidden = !c.notes.length;
  }

  function digest(c) {
    const r = c.reports.digest;
    if (!r) return null;
    return section('digest', t('or_coDigest'), null, fold('digest', h('span', { text: `${when(r.since)} – ${when(r.at)}` }),
      h('p', { text: t('or_coDigestCycles', { total: r.cycles.total, held: r.cycles.held, failed: r.cycles.failed }) }), ...reportLines(r), h('p', { class: 'muted co-saw', text: t('or_coSpent', { what: spent(r) }) })));
  }

  // ---- together -------------------------------------------------------------------------------

  async function loadCycles(id) {
    const mine = ++asked;
    try {
      const got = await data.cyclesOf(id);
      if (mine === asked && prefs.id === id) { cycles = { id, list: got.cycles }; later(); }
    } catch { /* the current cycle is still shown */ }
  }
  let heard = '';
  function paint() {
    const all = data.sorted();
    // Before the list is here, the one that was asked for is not forgotten.
    if (!data.companies.has(prefs.id) && data.status.state === 'ready') prefs.id = all[0]?.id || null;
    const c = company();
    page.hidden = !c;
    root.querySelector('.or-head').hidden = !c;
    instead.hidden = !!c;
    if (!c) {
      const next = data.status.state === 'loading' ? stateBlock(t('loading'), { kind: 'loading' })
        : data.status.state === 'error' ? stateBlock(errorText(data.status.error), { kind: 'error', actions: [button(t('retry'), () => data.load())] })
          : stateBlock(t(isOwner() ? 'or_coEmpty' : 'or_coEmptyShared'), { art: 'crews-empty', detail: isOwner() ? t('or_coEmptyMore') : '', actions: isOwner() ? [button(t('or_coNew'), newCompany, { kind: 'primary' })] : [] });
      if (!instead.firstElementChild?.isEqualNode(next)) instead.replaceChildren(next);
      return;
    }
    // What looks the same is kept (put), and its buttons act on the company they were made for:
    // another company starts from nothing, or "Run a cycle" would run the one shown before.
    if (shown !== c.id) {
      shown = c.id;
      for (const node of slots.values()) node.remove();
      slots.clear();
      tools.replaceChildren();
      tellBox.remove();
      draft = null;
    }
    const now = c.id + (c.cycle ? c.cycle.id : '');
    if (heard !== now) { heard = now; loadCycles(c.id); }
    paintHead(c, all);
    put(top, 'banner', banner(c));
    put(top, 'plan', planCard(c));
    put(top, 'needs', needs(c));
    put(main, 'chart', chart(c));
    put(main, 'objectives', objectives(c));
    put(main, 'cycles', timeline(c));
    put(side, 'clock', clock(c));
    put(side, 'budget', budget(c));
    paintTell(c);
    put(side, 'digest', digest(c));
  }

  let frame = 0;
  function later() { if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint(); }); }
  const offs = [data.on('companies', later), crews.on('crews', later), crews.on('missions', later)];
  views.add(paint);
  paint();
  return { destroy() { views.delete(paint); cancelAnimationFrame(frame); for (const off of offs) off(); } };
}
