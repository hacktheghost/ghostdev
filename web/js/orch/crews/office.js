// The office: one mission, live. The team on one side, what happened on the other, and the
// decisions that are yours on top. Everything comes from the mission and its activity log.
import { h, setText } from '../../core/dom.js';
import { get } from '../../core/api.js';
import * as store from '../../core/store.js';
import { refresh } from '../../core/live.js';
import { t } from '../../i18n/index.js';
import { askDialog } from '../../ui/dialog.js';
import { toast } from '../../ui/toast.js';
import * as wb from '../../workbench/index.js';
import * as panels from '../../panels/host.js';
import { button, isShown, stateBlock, when } from '../ui.js';
import { errorText } from '../text.js';
import { loadTasks, on as onTasks, tasks } from '../data.js';
import { openBoard, approveTask, rejectTask } from '../board.js';
import * as data from './data.js';
import { buildFeed, isOpenMission, mergeEntries } from './model.js';
import { reasonWords, refName } from './sentences.js';
import { keptKey } from '../codes.js';
import { missionStatus, portrait, projectName, roleName } from './ui.js';
import { closeView, openCrewView, retitle } from './views.js';
import { createTeam } from './cards.js';
import { createFeed } from './feed.js';

// A mission's office belongs with the mission: it opens in the workspace of its lead, which is
// in the mission's project, and the app goes there. Opened from somewhere else it would sit
// among the tabs of another project. A mission whose lead is gone opens like any other view of
// its project (wb.placeOf).
export async function openOffice(id) {
  const key = 'office:' + id;
  const lead = () => data.missions.get(id)?.lead;
  // A mission just assigned: its lead's workspace is a moment ahead of the list of workspaces.
  for (let i = 0; i < 2 && lead() && !store.workspace(lead()); i++) await refresh('workspaces').catch(() => {});
  openCrewView({
    key,
    where: lead() && store.workspace(lead()) ? lead() : undefined,
    project: data.missions.get(id)?.project,
    title: () => data.missions.get(id)?.title || t('or_crOffice'),
    icon: 'or-crew',
    build: (root) => officeView(root, id, key),
  });
}

const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

function officeView(root, id, key) {
  root.classList.add('cr-office');
  root.dataset.pane = 'team';
  let entries = [];
  let truncated = false;
  let ready = false;
  let gone = false;
  let fetching = null;
  let soon = 0;
  let frame = 0;
  const travelled = new Set(); // message id + recipient already shown arriving

  const title = h('h2', { class: 'or-title' });
  const statusBox = h('span');
  const meta = h('p', { class: 'or-meta' });
  const actions = h('div', { class: 'or-head-tools' });
  const banners = h('div', { class: 'cr-banners' });
  const error = h('p', { class: 'or-banner is-warn', role: 'alert', hidden: true });
  const requests = h('div', { class: 'cr-requests' });
  const you = h('span', { class: 'cr-you', text: '' });
  const team = createTeam({
    terminal: (row) => {
      if (!there(row)) return;
      if (row.session && (store.session(row.session) || store.lost(row.session))) wb.openSession(row.session);
      // Without its agent's session: another terminal of that workspace, not this same tab.
      else if (!wb.showTerminal(row.ws)) toast(t('noTerminalsShort'));
    },
    diff: (row) => { if (there(row)) { wb.select(row.ws); panels.open('changes'); } },
    task: (taskId) => openBoard(data.missions.get(id)?.project, { task: taskId }),
    mission: () => data.missions.get(id),
    release: (row, el) => releaseOne(row, el),
    wake: async (row, el) => {
      el.disabled = true;
      try { await data.wakeAgent(id, row.ws); toast(t('or_crWoke', { name: row.name })); } catch (e) { fail(e); }
      el.disabled = false;
    },
  });
  // The workspace of a member can be deleted while its card stays.
  const there = (row) => {
    if (store.workspace(row.ws)) return true;
    toast(t('or_wsGone'), 'error');
    return false;
  };
  const feed = createFeed();
  const teamPane = h('div', { class: 'cr-team' }, you, requests, team.el);
  const switcher = h('div', { class: 'cr-seg cr-pane-switch', role: 'group' }, ['team', 'activity'].map((pane) => {
    const el = h('button', { type: 'button', class: 'cr-seg-btn', 'aria-pressed': String(pane === 'team'), onclick: () => {
      root.dataset.pane = pane;
      for (const other of switcher.children) other.setAttribute('aria-pressed', String(other === el));
      if (pane === 'activity') paintFeed();
    } });
    el.dataset.pane = pane;
    return el;
  }));
  const body = h('div', { class: 'cr-body' }, teamPane, feed.el);
  const head = h('div', { class: 'or-head' }, h('div', { class: 'or-head-text' }, h('div', { class: 'or-head-row' }, statusBox, title), meta), actions);
  root.append(stateBlock(t('loading'), { kind: 'loading' }));

  const fail = (e) => { setText(error, e ? errorText(e) : ''); error.hidden = !e; };

  // ---- decisions -------------------------------------------------------------

  async function act(name, button_, confirm) {
    const mission = data.missions.get(id);
    if (!mission) return;
    if (confirm && !(await askDialog(confirm))) return;
    fail(null);
    button_.disabled = true;
    try {
      await data.missionAction(name, id);
      if (name === 'remove') closeView(key);
    } catch (e) {
      fail(e);
    }
    button_.disabled = false;
  }

  // Close the session of one agent. One at work is asked about first: its task is cancelled.
  async function releaseOne(row, el) {
    fail(null);
    el.disabled = true;
    try {
      await data.releaseAgents(id, { ws: row.ws });
      toast(t('or_crReleased', { name: row.name }));
    } catch (e) {
      const forced = ['work', 'waiting', 'busy'].includes(e.params?.reason) && await askDialog({
        title: t('or_crForceTitle', { name: row.name }), body: t(keptKey(e.params.reason)) + ' ' + t('or_crForceBody'), okLabel: t('or_crRelease'), danger: true,
      });
      if (forced) await data.releaseAgents(id, { ws: row.ws }, true).then(() => toast(t('or_crReleased', { name: row.name })), fail);
      else if (!['work', 'waiting', 'busy'].includes(e.params?.reason)) fail(e);
    }
    el.disabled = false;
  }
  async function releaseMany(which, el) {
    if (which === 'all' && !(await askDialog({ title: t('or_crReleaseAllTitle'), body: t('or_crReleaseAllBody'), okLabel: t('or_crReleaseAll') }))) return;
    fail(null);
    el.disabled = true;
    try {
      const { released, kept } = await data.releaseAgents(id, { which });
      const said = released.length ? t(released.length === 1 ? 'or_crReleasedOne' : 'or_crReleasedN', { n: released.length }) : t('or_crReleasedNone');
      const left = kept.map((k) => t('or_crKept', { name: k.name, why: t(keptKey(k.reason)) }));
      toast([said, ...left].join(' '));
    } catch (e) { fail(e); }
    el.disabled = false;
  }

  function paintActions(m) {
    const make = (label, name, kind, confirm) => {
      const el = button(label, () => act(name, el, confirm), { kind, needs: 'owner' });
      el.dataset.act = name;
      return el;
    };
    const list = [];
    if (m.rootTask) list.push(button(t('or_crOpenTask'), () => openBoard(m.project, { task: m.rootTask }), { icon: 'or-board' }));
    const there = m.members.filter((r) => r.session && !r.released && !(r.lead && isOpenMission(m)));
    const spare = there.filter((r) => r.releaseAt || r.releaseHold === 'never').length;
    const many = (which, label) => {
      const el = button(label, () => releaseMany(which, el), { needs: 'owner', title: t('or_crReleaseNote') });
      el.dataset.act = 'release-' + which;
      return el;
    };
    if (spare) list.push(many('finished', t('or_crReleaseFinished', { n: spare })));
    if (there.length > spare) list.push(many('all', t('or_crReleaseAll')));
    if (isOpenMission(m)) list.push(make(t('or_crStop'), 'stop', 'danger', { title: t('or_crStopTitle', { title: m.title }), body: t('or_crStopBody'), okLabel: t('or_crStop'), danger: true }));
    if ((!isOpenMission(m) && m.status !== 'done') || (m.leadGone && isOpenMission(m))) list.push(make(t('or_crResume'), 'resume', 'primary'));
    if (!isOpenMission(m)) list.push(make(t('or_crRemove'), 'remove', 'danger', { title: t('or_crRemoveTitle', { title: m.title }), body: t('or_crRemoveBody'), okLabel: t('or_crRemove'), danger: true }));
    const sig = JSON.stringify([m.status, m.leadGone, m.rootTask, spare, there.length, t('or_crStop')]);
    if (actions.dataset.sig === sig) return;
    actions.dataset.sig = sig;
    actions.replaceChildren(...list);
  }

  function paintBanners(m) {
    const root_ = tasks.get(m.rootTask);
    const sig = JSON.stringify([m.status, m.reason, m.paused, m.pausedBy, m.leadGone, m.summary, m.sessionsClosed, !!root_, t('or_crStop')]);
    if (banners.dataset.sig === sig) return;
    banners.dataset.sig = sig;
    const out = [];
    const banner = (text, warn) => out.push(h('p', { class: 'or-banner' + (warn ? ' is-warn' : ''), role: 'status', text }));
    if (m.leadGone && isOpenMission(m)) banner(t('or_crLeadGone'), true);
    if (m.paused && isOpenMission(m)) banner(t(m.pausedBy === 'machine' ? 'or_crPausedMachine' : 'or_crPausedBanner'), true);
    if (m.status === 'stopped') banner(t('or_crStopped') + (m.reason ? ' ' + reasonWords(m.reason, { t }) : ''), true);
    if (m.status === 'failed') banner(t('or_crFailed') + (m.reason ? ' ' + reasonWords(m.reason, { t }) : ''), true);
    if (m.status === 'review') {
      out.push(h('section', { class: 'cr-result is-review' },
        h('h3', { text: t('or_crReviewHead') }),
        h('p', { class: 'cr-result-text', text: m.summary || root_?.result || t('or_crNoSummary') }),
        h('div', { class: 'cr-result-actions' },
          button(t('or_approve'), () => approveTask(tasks.get(m.rootTask)), { kind: 'primary', icon: 'check', needs: 'editor' }),
          button(t('or_sendBack'), () => rejectTask(tasks.get(m.rootTask)), { icon: 'restore', needs: 'editor' }))));
    } else if (m.summary) {
      out.push(h('section', { class: 'cr-result' }, h('h3', { text: t(m.status === 'done' ? 'or_crFinalReport' : 'or_crLastSummary') }), h('p', { class: 'cr-result-text', text: m.summary }),
        m.sessionsClosed && !isOpenMission(m) ? h('p', { class: 'muted cr-closed', text: t(m.sessionsClosed === 1 ? 'or_crClosedOne' : 'or_crClosed', { n: m.sessionsClosed }) }) : null));
    }
    banners.replaceChildren(...out);
  }

  const cards = new Map(); // request id -> element
  function requestCard(m, r) {
    const note = h('textarea', { rows: '2', maxlength: '2000', placeholder: t('or_crDenyNote'), 'aria-label': t('or_crDenyNote') });
    const said = h('p', { class: 'cr-request-error', role: 'alert', hidden: true });
    const answer = async (action) => {
      said.hidden = true;
      approve.disabled = deny.disabled = true;
      try {
        await data.answerRequest(action, id, r.id, action === 'deny' ? note.value.trim() : '');
      } catch (e) {
        setText(said, errorText(e));
        said.hidden = false;
        approve.disabled = deny.disabled = false;
      }
    };
    const approve = button(t('or_approve'), () => answer('approve'), { kind: 'primary', icon: 'check' });
    const deny = button(t('or_crDeny'), () => answer('deny'));
    const from = m.members.find((x) => x.ws === r.from);
    const vars = { from: refName(from, { t }), to: r.name };
    return h('section', { class: 'cr-request', dataset: { id: r.id } },
      portrait(from?.avatar || '', vars.from),
      h('div', { class: 'cr-request-body' },
        h('h3', { text: t(r.kind === 'spawn' ? 'or_crAsksHelper' : 'or_crAsksDelegate', vars) }),
        h('p', { class: 'muted', text: [roleName(r.role), r.title].filter(Boolean).join(' · ') }),
        h('details', null, h('summary', { text: t('or_crBrief') }), h('p', { class: 'cr-brief', text: r.brief })),
        h('div', { class: 'cr-request-answer', 'data-needs': 'owner' }, note, said,
          h('div', { class: 'cr-result-actions' }, approve, deny))));
  }
  function paintRequests(m) {
    const seen = new Set();
    for (const r of m.requests) {
      seen.add(r.id);
      if (!cards.has(r.id)) { const el = requestCard(m, r); cards.set(r.id, el); requests.append(el); }
    }
    for (const [rid, el] of cards) if (!seen.has(rid)) { el.remove(); cards.delete(rid); }
  }

  // ---- painting --------------------------------------------------------------

  let items = [];
  const latestByRecipient = () => {
    const out = new Map();
    for (const item of items) if (item.entry.type === 'message' && item.entry.to?.ws) out.set(item.entry.recipient, item);
    return out;
  };
  const paintFeed = () => { const m = data.missions.get(id); if (m) feed.update(m, items, truncated); };

  function paint() {
    if (gone || !ready) return;
    const m = data.missions.get(id);
    if (!m) {
      root.replaceChildren(stateBlock(t('or_c_mission_notFound'), { actions: [button(t('close'), () => closeView(key))] }));
      return;
    }
    if (!body.isConnected) root.replaceChildren(head, error, banners, switcher, body);
    setText(title, m.title);
    title.title = m.body || m.title;
    retitle(key, m.title);
    if (statusBox.dataset.status !== m.status + t('or_ms_' + m.status)) {
      statusBox.dataset.status = m.status + t('or_ms_' + m.status);
      statusBox.replaceChildren(missionStatus(m.status));
    }
    setText(meta, [m.crewName, projectName(m.project), m.gate === 'human' ? t('or_crGated') : '', t('or_crStartedOn', { time: when(m.createdAt) }),
      m.limits ? t('or_crAtWork', { active: m.limits.active, max: m.limits.maxActive }) : ''].filter(Boolean).join(' · '));
    paintActions(m);
    paintBanners(m);
    paintRequests(m);
    setText(you, t('or_cYou'));
    items = buildFeed(entries);
    team.update(m, latestByRecipient());
    switcher.children[0].textContent = t('or_crTeam') + (m.requests.length ? ` (${m.requests.length})` : '');
    switcher.children[1].textContent = t('or_crActivity');
    feed.update(m, items, truncated);
  }
  const later = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint(); }); };

  // A message that has just reached somebody travels from its sender to them, once.
  function travel(entry) {
    if (reduced.matches || document.hidden || !isShown(teamPane)) return;
    const from = entry.from === 'human' ? you : entry.from?.ws && team.faceOf(entry.from.ws);
    const to = entry.to === 'human' ? you : entry.to?.ws && team.faceOf(entry.to.ws);
    if (!from || !to || from === to) return;
    const base = teamPane.getBoundingClientRect();
    const at = (el) => {
      const r = el.getBoundingClientRect();
      return [r.left - base.left + r.width / 2 - 5, r.top - base.top + teamPane.scrollTop + r.height / 2 - 5];
    };
    const [x1, y1] = at(from);
    const [x2, y2] = at(to);
    const gutter = Math.max(2, Math.min(x1, x2) - 30);
    const dot = h('span', { class: 'cr-travel', 'aria-hidden': 'true', dataset: { message: entry.id, to: entry.recipient } });
    teamPane.append(dot);
    const move = (x, y, offset) => ({ transform: `translate(${x}px, ${y}px)`, offset });
    const run = dot.animate([move(x1, y1, 0), move(gutter, y1, 0.25), move(gutter, y2, 0.75), move(x2, y2, 1)], { duration: 900, easing: 'ease-in-out' });
    run.onfinish = run.oncancel = () => dot.remove();
  }

  // ---- data ------------------------------------------------------------------

  async function readActivity() {
    const last = entries.length ? entries[entries.length - 1].seq : 0;
    let res = await get('crews/missions/activity', last ? { id, since: last, limit: 1000 } : { id, limit: 1000 });
    truncated = truncated || res.truncated;
    const merge = (list) => { entries = last ? entries.concat(list.filter((e) => !entries.some((x) => x.seq === e.seq))) : list; };
    merge(res.entries);
    while (res.more && res.entries.length) {
      res = await get('crews/missions/activity', { id, since: res.entries[res.entries.length - 1].seq, limit: 1000 });
      entries = entries.concat(res.entries);
    }
    entries.sort((a, b) => a.seq - b.seq);
  }

  async function refresh() {
    if (fetching) return fetching;
    fetching = data.fetchMission(id).catch((e) => { if (e.status !== 404) fail(e); }).finally(() => { fetching = null; });
    return fetching;
  }

  async function load() {
    try {
      await data.loadCatalogue().catch(() => {});
      await Promise.all([data.fetchMission(id), readActivity(), tasks.size ? null : loadTasks()]);
    } catch (e) {
      if (gone) return;
      if (e.status !== 404) {
        root.replaceChildren(stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), () => { root.replaceChildren(stateBlock(t('loading'), { kind: 'loading' })); load(); })] }));
        return;
      }
    }
    for (const item of buildFeed(entries)) if (item.times && (item.times.delivered || item.times.read)) travelled.add(item.key);
    ready = true;
    paint();
  }

  const offs = [
    data.on('missions', (changed) => { if (!changed || changed === id) later(); }),
    data.on('crews', later),
    store.on('sessions', later), // a card names its terminal as the sidebar does
    onTasks('tasks', later),
    data.on('activity', (entry) => {
      if (entry.mission !== id) return;
      const merged = mergeEntries(entries, [entry]);
      if (merged.gap) readActivity().then(later).catch(() => {});
      // The mission itself (counts, last activity) is read again shortly after.
      clearTimeout(soon);
      soon = setTimeout(refresh, 250);
      if (entry.type === 'message' && (entry.state === 'delivered' || entry.state === 'read')) {
        const seen = 'msg:' + entry.id + ' ' + entry.recipient;
        if (!travelled.has(seen) && ready) { travelled.add(seen); travel(entry); }
      }
      later();
    }),
    data.on('resync', () => { if (ready) { readActivity().then(later).catch(() => {}); refresh(); } }),
  ];
  const second = setInterval(() => { if (!document.hidden && isShown(root)) team.tick(); }, 1000);
  const poll = setInterval(() => {
    const m = data.missions.get(id);
    if (ready && m && isOpenMission(m) && !document.hidden && isShown(root)) refresh();
  }, 5000);
  load();

  return {
    destroy() {
      gone = true;
      clearInterval(second);
      clearInterval(poll);
      clearTimeout(soon);
      cancelAnimationFrame(frame);
      for (const off of offs) off();
    },
  };
}
