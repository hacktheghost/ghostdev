// The crews tab: the missions and their state, and the crews themselves.
import { h, iconButton } from '../../core/dom.js';
import * as store from '../../core/store.js';
import { t, lang } from '../../i18n/index.js';
import { toast } from '../../ui/toast.js';
import { button, option, stateBlock, when } from '../ui.js';
import { errorText } from '../text.js';
import * as data from './data.js';
import { isOpenMission, takes } from './model.js';
import { missionStatus, portrait, projectName, roleName } from './ui.js';
import { openCrewView } from './views.js';
import { confirmDeleteCrew, openCrewEditor, openImport } from './editor.js';
import { openAssign } from './assign.js';
import { openOffice } from './office.js';
import { createFirst } from './first.js';
import { createCards } from './proposals.js';
import { openDesign } from './design.js';

const prefs = { tab: 'missions', crew: '', project: '' };
const views = new Set();

export const assign = (preset = {}) => openAssign({ ...preset, onDone: (m) => openOffice(m.id), onNewCrew: () => openCrewEditor() });

export function openCrews(intent = {}) {
  Object.assign(prefs, intent);
  openCrewView({ key: 'crews', title: () => t('or_crTitle'), icon: 'or-crew', build: homeView });
  for (const paint of views) paint();
}

function homeView(root) {
  root.classList.add('cr-home');
  const body = h('div', { class: 'cr-page' });
  const first = createFirst();
  const cards = createCards();
  const tabs = ['missions', 'crews'].map((id) => {
    const el = h('button', { type: 'button', class: 'cr-seg-btn', text: t(id === 'missions' ? 'or_crMissions' : 'or_crTitle'), onclick: () => { prefs.tab = id; paint(); } });
    el.dataset.tab = id;
    return el;
  });
  const crewFilter = h('select', { class: 'cr-filter', 'aria-label': t('or_crCrew') });
  const projectFilter = h('select', { class: 'cr-filter', 'aria-label': t('or_crProject') });
  crewFilter.addEventListener('change', () => { prefs.crew = crewFilter.value; paint(); });
  projectFilter.addEventListener('change', () => { prefs.project = projectFilter.value; paint(); });
  root.append(
    h('div', { class: 'or-head' },
      h('div', { class: 'or-head-row' }, h('div', { class: 'cr-seg', role: 'group', 'aria-label': t('or_crTitle') }, tabs), crewFilter, projectFilter),
      h('div', { class: 'or-head-tools' },
        button(t('or_crNew'), () => openCrewEditor(), { icon: 'plus', needs: 'owner' }),
        button(t('or_crAssignMission'), () => assign({ crewId: prefs.crew || undefined, projectId: prefs.project || undefined }), { kind: 'primary', needs: 'owner' }))),
    cards.el, first.el, body);

  // Rebuilt only when something changed: a phone closes the list of a select that is.
  function fillFilter(select, all, list, value) {
    const sig = JSON.stringify([all, list]);
    if (select.dataset.sig !== sig) {
      select.dataset.sig = sig;
      select.replaceChildren(option('', all), ...list.map(([id, name]) => option(id, name)));
    }
    if (select.value !== value) select.value = value;
  }
  function paintFilters() {
    // A crew or project that is gone would go on hiding everything, with nothing chosen to undo.
    if (data.status.crews === 'ready' && !data.crews.has(prefs.crew)) prefs.crew = '';
    if (store.data.loaded.projects && !store.project(prefs.project)) prefs.project = '';
    fillFilter(crewFilter, t('or_crAllCrews'), [...data.crews.values()].map((c) => [c.id, c.name]), prefs.crew);
    fillFilter(projectFilter, t('or_crAllProjects'), store.projects().map((p) => [p.id, p.name]), prefs.project);
    crewFilter.hidden = projectFilter.hidden = prefs.tab !== 'missions';
  }

  function missionRow(m) {
    const present = m.members.filter((r) => r.ws);
    const waiting = m.requests.length;
    return h('li', { class: 'cr-mission' },
      h('button', { type: 'button', class: 'cr-mission-open', dataset: { id: m.id }, onclick: () => openOffice(m.id) },
        missionStatus(m.status),
        h('span', { class: 'cr-mission-title', text: m.title }),
        h('span', { class: 'cr-mission-meta muted', text: [m.crewName, projectName(m.project), when(m.updatedAt)].join(' · ') }),
        h('span', { class: 'cr-stack' }, present.map((r) => portrait(r.avatar, r.name, { size: 's', label: r.name }))),
        h('span', { class: 'cr-flags' },
          waiting ? h('span', { class: 'chip warn', text: t(waiting === 1 ? 'or_crWaitingOne' : 'or_crWaiting', { n: waiting }) }) : null,
          m.leadGone ? h('span', { class: 'chip warn', text: t('or_crLeadGoneChip') }) : null,
          m.paused && isOpenMission(m) ? h('span', { class: 'chip', text: t('or_crPausedChip') }) : null)));
  }

  function crewRow(crew) {
    const running = [...data.missions.values()].filter((m) => m.crew === crew.id && isOpenMission(m)).length;
    const pause = button(t(crew.paused ? 'or_crUnpause' : 'or_crPause'), async () => {
      pause.disabled = true;
      try { await data.saveCrew({ id: crew.id, paused: !crew.paused }); } catch (e) { pause.disabled = false; toast(errorText(e), 'error'); }
    }, { kind: 'or-mini' });
    const scope = crew.projects === 'all' ? t('or_crAllProjects')
      : new Intl.ListFormat(lang()).format(crew.projects.map(projectName)) || t('or_crNoProjects');
    return h('li', { class: 'cr-crew', dataset: { id: crew.id } },
      h('div', { class: 'cr-crew-main' },
        h('div', { class: 'cr-crew-name' }, h('strong', { text: crew.name }),
          crew.paused ? h('span', { class: 'chip warn', text: t('or_crPausedChip') }) : null,
          running ? h('span', { class: 'chip', text: t(running === 1 ? 'or_crRunningOne' : 'or_crRunning', { n: running }) }) : null),
        crew.description ? h('p', { class: 'muted', text: crew.description }) : null,
        h('p', { class: 'muted', text: scope })),
      h('div', { class: 'cr-crew-members' }, crew.members.map((m) => h('span', { class: 'cr-as-member' },
        portrait(m.avatar, m.name, { size: 's' }), h('span', { text: m.name }),
        h('span', { class: 'muted', text: m.lead ? t('or_crLead') : roleName(m.role) })))),
      h('div', { class: 'cr-crew-actions', 'data-needs': 'owner' },
        button(t('or_crAssignMission'), () => assign({ crewId: crew.id, projectId: takes(crew, prefs.project) ? prefs.project : undefined }), { kind: 'or-mini primary' }),
        button(t('or_crEdit'), () => openCrewEditor(crew.id), { kind: 'or-mini' }),
        pause,
        iconButton('trash', t('or_crDelete', { name: crew.name }), () => confirmDeleteCrew(crew))));
  }

  // A running mission is heard of every few seconds. What looks the same stays: a row replaced
  // under a finger loses the tap.
  function put(node) {
    if (body.childElementCount === 1 && body.firstElementChild.isEqualNode(node)) return;
    const focused = body.contains(document.activeElement) ? document.activeElement.closest('[data-id]')?.dataset.id : null;
    body.replaceChildren(node);
    if (focused) body.querySelector(`[data-id="${CSS.escape(focused)}"] button, button[data-id="${CSS.escape(focused)}"]`)?.focus();
  }

  function paint() {
    paintFilters();
    for (const el of tabs) el.setAttribute('aria-pressed', String(el.dataset.tab === prefs.tab));
    const kind = prefs.tab;
    if (data.status[kind] === 'loading') { put(stateBlock(t('loading'), { kind: 'loading' })); return; }
    if (data.status[kind] === 'error') {
      put(stateBlock(errorText(data.status.error), { kind: 'error', actions: [button(t('retry'), () => { data.loadCrews(); data.loadMissions(); })] }));
      return;
    }
    if (kind === 'crews') {
      const list = [...data.crews.values()].sort((a, b) => a.name.localeCompare(b.name));
      put(list.length ? h('ul', { class: 'cr-list' }, list.map(crewRow))
        : stateBlock(t('or_crNoCrews'), { art: 'crews-empty', actions: [button(t('or_crNew'), () => openCrewEditor(), { kind: 'primary', needs: 'owner' }),
          button(t('de_open'), () => openDesign({ projectId: prefs.project || undefined }), { needs: 'owner' }), button(t('im_open'), () => openImport(), { needs: 'owner' })] }));
    } else {
      const list = [...data.missions.values()]
        .filter((m) => (!prefs.crew || m.crew === prefs.crew) && (!prefs.project || m.project === prefs.project))
        .sort((a, b) => Number(isOpenMission(b)) - Number(isOpenMission(a)) || b.createdAt - a.createdAt);
      const empty = data.missions.size ? t('or_crNoneMatch') : t('or_crNoMissions');
      put(list.length ? h('ul', { class: 'cr-list' }, list.map(missionRow))
        : stateBlock(empty, { actions: [button(t('or_crAssignMission'), () => assign({ crewId: prefs.crew || undefined, projectId: prefs.project || undefined }), { kind: 'primary', needs: 'owner' })] }));
    }
  }

  let frame = 0;
  const later = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint(); }); };
  const offs = [data.on('crews', later), data.on('missions', later), store.on('projects', later)];
  views.add(paint);
  paint();
  return { destroy() { views.delete(paint); first.destroy(); cards.destroy(); cancelAnimationFrame(frame); for (const off of offs) off(); } };
}
