// A fan-out group as a tab: one card per member with its live state, elapsed time, change
// counters and the end of its terminal; the differences between them; and picking one.
import { h, icon, iconButton, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { get, post } from '../core/api.js';
import { subscribe, refresh } from '../core/live.js';
import { ago } from '../core/format.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { fail, toast } from '../ui/toast.js';
import * as wb from '../workbench/index.js';
import * as panels from '../panels/host.js';
import { openPeek } from '../sessions/peek.js';
import { sendToAgent } from '../sessions/send.js';
import * as actions from '../workspaces/actions.js';
import { stepText } from '../workbench/states.js';
import { groups, loadGroups, on, status } from './data.js';
import { elapsedMs, lastLines, totalsOf } from './model.js';
import { createDiffSection } from './comparediff.js';
import { agentMark, modelName, onModels, setMark } from '../agents/index.js';
import { agentSessionOf, button, durationText, isShown, isSubmitKey, openView, stateBlock, wsState, wsStateText } from './ui.js';

const PEEK_MS = 2500;
const SUMMARY_MS = 12000;

export function openCompare(groupId) {
  const group = groups.get(groupId);
  // Not in the view of a member: picking another one would archive the tab with it.
  const here = wb.currentKey();
  // Nor among the tabs of another project.
  const where = group?.members.some((m) => m.ws === here) || wb.placeOf(group?.project, 'orch:compare:' + groupId) !== here ? wb.SESSIONS : undefined;
  return openView({
    key: 'compare:' + groupId,
    title: () => t('or_compareTitle', { name: groups.get(groupId)?.name || group?.name || '' }),
    icon: 'or-compare',
    build: (root) => compareView(root, groupId),
    where,
  });
}

const numberOf = (ws, index) => Number(/\s(\d+)\s\S+$/.exec(ws?.name || '')?.[1]) || index + 1;

/*
 * Mark `winner` as the result: the others are archived. Says exactly that first, detaches
 * their terminals so nothing reattaches to a session being killed, and reports each refusal.
 */
export async function pickWinner(groupId, winner) {
  const group = groups.get(groupId);
  const chosen = store.workspace(winner);
  if (!group || !chosen) return false;
  const others = group.members.map((m) => store.workspace(m.ws)).filter((ws) => ws && ws.id !== winner && ws.status !== 'archived');
  const running = others.reduce((n, ws) => n + store.sessionsOf(ws.id).length, 0);
  const ok = await askDialog({
    title: t('or_pickTitle', { name: chosen.name }),
    body: others.length
      ? [t(others.length === 1 ? 'or_pickBodyOne' : 'or_pickBody', { n: others.length, names: others.map((w) => w.name).join(', ') }),
        running ? t(running === 1 ? 'or_pickTerminalsOne' : 'or_pickTerminals', { n: running }) : '',
        t('or_pickKeeps')].filter(Boolean).join(' ')
      : t('or_pickAlone'),
    okLabel: others.length ? t(others.length === 1 ? 'or_pickOkOne' : 'or_pickOk', { n: others.length }) : t('or_pickShort'),
  });
  if (!ok) return false;
  for (const ws of others) wb.suspendWorkspace(ws.id);
  const resume = (ids) => ids.forEach((id) => wb.resumeWorkspace(id));
  try {
    const result = await post('fanout/pick', { id: groupId, ws: winner }, { timeout: 60000 });
    const failed = result.failed || [];
    resume(failed.map((f) => f.ws));
    for (const id of result.archived || []) for (const s of store.sessionsOf(id)) store.dropSession(s.name);
    groups.set(groupId, { ...group, winner: result.winner, pickedAt: result.pickedAt });
    if (failed.length) toast(t('or_pickFailed', { names: failed.map((f) => (store.workspace(f.ws)?.name || f.ws) + ' (' + f.error + ')').join(', ') }), 'error');
    else toast(t('or_picked', { name: chosen.name }));
    return true;
  } catch (e) {
    resume(others.map((w) => w.id));
    if (e.picked) toast(t('or_alreadyPicked', { name: store.workspace(e.winner)?.name || e.winner }), 'error');
    else if (e.archived) toast(t('or_chosenArchived', { name: chosen.name }), 'error', { action: t('restore'), onAction: () => actions.restore(winner) });
    else if (e.creating) toast(t('or_stillCreating'), 'error');
    else if (e.member === false) toast(t('or_notMember', { name: chosen.name }), 'error');
    else fail(e);
    return false;
  } finally {
    refresh('workspaces');
    refresh('sessions');
    loadGroups();
  }
}

export async function dissolve(groupId) {
  const ok = await askDialog({ title: t('or_ungroupTitle'), body: t('or_ungroupBody'), okLabel: t('or_ungroup'), danger: true });
  if (!ok) return;
  try {
    await post('fanout/remove', { id: groupId });
    groups.delete(groupId);
    refresh('workspaces');
    loadGroups();
  } catch (e) {
    if (e.creating) toast(t('or_stillCreating'), 'error');
    else fail(e);
  }
}

function createCard(groupId, ctx) {
  const stateDot = h('span', { class: 'dot' });
  const mark = agentMark(null);
  const title = h('h3', { class: 'or-card-title' });
  const winner = h('span', { class: 'chip or-winner', hidden: true, text: t('or_pickedChip') });
  const chips = h('span', { class: 'or-card-chips' });
  const state = h('span', { class: 'or-card-state' });
  const elapsed = h('span', { class: 'or-card-time' });
  const detail = h('p', { class: 'or-card-detail' });
  const add = h('span', { class: 'add' });
  const del = h('span', { class: 'del' });
  const countText = h('span', {});
  const counts = h('p', { class: 'or-card-counts' }, countText, add, del);
  const peekText = h('pre', { class: 'or-peek-text' });
  const peek = h('div', { class: 'or-peek', role: 'group', tabindex: '0', 'aria-label': t('peek') }, peekText);
  const terminal = button(t('or_terminal'), () => { wb.select(node.ws); }, { icon: 'terminal', kind: 'or-mini' });
  const changes = button(t('changes'), () => { wb.select(node.ws); panels.open('changes'); }, { icon: 'git', kind: 'or-mini' });
  const answer = button(t('peek'), () => { const s = node.session; if (s) openPeek(s, { onOpen: (name) => wb.openSession(name) }); }, { icon: 'eye', kind: 'or-mini' });
  const retry = button(t('retry'), () => actions.retry(node.ws), { icon: 'refresh', kind: 'or-mini' });
  const restore = button(t('restore'), () => actions.restore(node.ws), { icon: 'restore', kind: 'or-mini' });
  const pick = button(t('or_pick'), () => ctx.pick(node.ws), { icon: 'check', kind: 'or-mini or-pick' });
  const follow = h('textarea', { class: 'or-follow-input', rows: '1', spellcheck: 'true' });
  const send = h('button', { type: 'submit', class: 'btn or-mini', text: t('send') });
  const followStatus = h('p', { class: 'or-follow-status', role: 'status' });
  const form = h('form', { class: 'or-follow' }, follow, send);
  const el = h('li', { class: 'or-card' },
    h('header', { class: 'or-card-head' }, stateDot, mark, title, winner),
    chips,
    h('p', { class: 'or-card-line' }, state, elapsed),
    detail, counts, peek,
    h('div', { class: 'or-card-actions' }, terminal, changes, answer, retry, restore, pick),
    form, followStatus);
  const node = {
    el, stateDot, mark, title, winner, chips, state, elapsed, detail, counts, countText, add, del, peek, peekText,
    terminal, changes, answer, retry, restore, pick, follow, send, followStatus, form, ws: null, session: null,
  };
  let timer = null;
  const say = (text, error) => {
    clearTimeout(timer);
    setText(followStatus, text);
    followStatus.classList.toggle('is-error', !!error);
    if (text && !error) timer = setTimeout(() => setText(followStatus, ''), 4000);
  };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = follow.value.trim();
    if (!text || send.disabled) return;
    send.disabled = true;
    say(t('or_sending'), false);
    sendToAgent(node.ws, text, { enter: true }).then(() => {
      follow.value = '';
      say(t('or_sent'), false);
    }, (error) => say(error.message, true)).finally(() => { send.disabled = false; });
  });
  follow.addEventListener('keydown', (e) => {
    if (isSubmitKey(e) || (e.key === 'Enter' && !e.shiftKey && !e.isComposing)) { e.preventDefault(); form.requestSubmit(); }
  });
  peek.addEventListener('click', () => { if (node.session && !window.getSelection().toString()) openPeek(node.session, { onOpen: (name) => wb.openSession(name) }); });
  peek.addEventListener('keydown', (e) => { if (e.key === 'Enter' && node.session) openPeek(node.session, { onOpen: (name) => wb.openSession(name) }); });
  return node;
}

function compareView(root, groupId) {
  root.classList.add('or-compare');
  const summaries = new Map(); // ws -> { files, error, at, stamp }
  const peeks = new Map(); // ws -> text
  const fetching = new Set();
  let tab = 'agents';
  let dead = false;
  let lastGroup = groups.get(groupId) || null;

  const title = h('h2', { class: 'or-title' });
  const meta = h('p', { class: 'or-meta' });
  const picked = h('span', { class: 'chip or-winner', hidden: true });
  const tabs = [['agents', t('or_tabAgents')], ['diff', t('or_tabDiff')]].map(([id, label]) => h('button', {
    type: 'button', class: 'seg', 'aria-pressed': String(id === tab), dataset: { tab: id }, text: label, onclick: () => show(id),
  }));
  const more = iconButton('dots', t('options'), () => openMenu([
    { label: t('or_copyPrompt'), icon: 'copy', action: () => navigator.clipboard?.writeText(lastGroup?.prompt || '').then(() => toast(t('copied'))) },
    '-',
    { label: t('or_ungroup'), icon: 'x', action: () => dissolve(groupId) },
  ], more));
  const head = h('header', { class: 'or-head' },
    h('div', { class: 'or-head-text' }, h('div', { class: 'or-head-row' }, title, picked), meta),
    h('div', { class: 'or-head-tools' }, h('div', { class: 'segmented-buttons', role: 'group', 'aria-label': t('or_views') }, tabs), more));
  const promptText = h('pre', { class: 'or-prompt-text' });
  const prompt = h('details', { class: 'or-prompt' }, h('summary', {}, h('span', { class: 'field-label', text: t('or_prompt') }), h('span', { class: 'or-prompt-first muted' })), promptText);
  const cards = h('ul', { class: 'or-cards', 'aria-label': t('or_tabAgents') });
  const diffBox = h('div', { class: 'or-diffbox', hidden: true });
  const empty = h('div', { class: 'or-fill', hidden: true });

  // Narrower than two cards, they sit side by side out of view: this says so and moves there.
  let at = 0;
  const prev = iconButton('left', t('or_pagerPrev'), () => go(at - 1));
  const next = iconButton('right', t('or_pagerNext'), () => go(at + 1));
  const steps = h('ol', { class: 'or-pager-list' });
  const pager = h('nav', { class: 'or-pager', 'aria-label': t('or_pager') }, prev, steps, next);
  const stride = () => {
    const [first, second] = cards.children;
    return (second ? second.offsetLeft - first.offsetLeft : first?.offsetWidth) || 1;
  };
  function go(index, behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth') {
    at = Math.max(0, Math.min(cards.children.length - 1, index));
    cards.scrollTo({ left: at * stride(), behavior });
    syncPager();
  }
  function syncPager() {
    [...steps.children].forEach((li, i) => setAttr(li.firstChild, 'aria-current', i === at ? 'true' : null));
    prev.disabled = at <= 0;
    next.disabled = at >= cards.children.length - 1;
  }
  cards.addEventListener('scroll', () => {
    if (!cards.clientWidth) return;
    at = Math.round(cards.scrollLeft / stride());
    syncPager();
  }, { passive: true });
  const resized = new ResizeObserver(() => { if (cards.clientWidth && cards.scrollWidth > cards.clientWidth) go(at, 'auto'); });
  resized.observe(cards);
  root.append(head, prompt, pager, cards, diffBox, empty);

  const ctx = { pick: (ws) => pickWinner(groupId, ws) };
  const canPick = (ws) => {
    const g = lastGroup;
    const w = store.workspace(ws);
    return !!g && !g.winner && !!w && w.status === 'ready';
  };

  const members = () => (lastGroup?.members || []).map((m, i) => {
    const ws = store.workspace(m.ws);
    const number = numberOf(ws, i);
    const label = number + ' · ' + store.agentName(m.agent) + (m.model ? ' · ' + modelName(m.agent, m.model) : '');
    return { id: m.ws, number, label, ws, member: m, summary: summaries.get(m.ws) };
  });

  let diff = null;
  function show(next) {
    tab = next;
    for (const b of tabs) setAttr(b, 'aria-pressed', String(b.dataset.tab === tab));
    cards.hidden = pager.hidden = tab !== 'agents';
    diffBox.hidden = tab !== 'diff';
    if (tab === 'diff' && !diff) diff = createDiffSection(diffBox, { group: () => lastGroup, members, base: () => lastGroup?.base, pick: ctx.pick, canPick });
    render();
    if (tab === 'agents') pollPeeks();
  }

  async function summarize(ws, force) {
    const old = summaries.get(ws);
    if (fetching.has(ws)) return;
    if (!force && old && Date.now() - old.at < 1500) return;
    const workspace = store.workspace(ws);
    if (!workspace || workspace.status === 'creating' || workspace.status === 'error' || !lastGroup?.base) return;
    fetching.add(ws);
    try {
      const data = await get('git/diff', { ws, base: lastGroup.base }, { timeout: 20000 });
      summaries.set(ws, { files: data.files || [], error: null, at: Date.now(), stamp: JSON.stringify([data.totals, data.ahead]), ahead: data.ahead });
    } catch (e) {
      summaries.set(ws, { files: old?.files || null, error: old?.files ? null : e.message, at: Date.now(), stamp: old?.stamp });
    } finally {
      fetching.delete(ws);
    }
    if (!dead) render();
  }

  let peekTimer = null;
  async function pollPeeks() {
    clearTimeout(peekTimer);
    if (dead) return;
    if (isShown(cards) && !document.hidden) {
      await Promise.all(members().map(async (m) => {
        const session = m.ws && m.ws.status === 'ready' ? agentSessionOf(m.ws) : null;
        if (!session) return;
        try {
          const data = await get('sessions/peek', { s: session.name, lines: 120 }, { timeout: 8000 });
          peeks.set(m.id, lastLines(data.text, 80));
        } catch (e) { /* the next round tries again */ }
      }));
      if (dead) return;
      render();
    }
    clearTimeout(peekTimer);
    peekTimer = setTimeout(pollPeeks, PEEK_MS);
  }

  function updateCard(node, m) {
    const { ws, member } = m;
    node.ws = m.id;
    const session = ws && ws.status === 'ready' ? agentSessionOf(ws) : null;
    node.session = session?.name || null;
    const state = wsState(ws);
    setClass(node.stateDot, 'dot st-' + state);
    setMark(node.mark, member.agent);
    setText(node.title, m.number + ' · ' + store.agentName(member.agent));
    setAttr(node.title, 'title', ws ? ws.name + (ws.branch ? '\n' + ws.branch : '') : null);
    setAttr(node.el, 'aria-label', m.label);
    const won = lastGroup.winner === m.id;
    node.winner.hidden = !won;
    setClass(node.el, 'or-card st-' + state + (won ? ' is-winner' : '') + (ws?.status === 'archived' ? ' is-archived' : ''));
    const chipList = [modelName(member.agent, member.model), member.permission ? t('perm_' + member.permission) : null].filter(Boolean);
    const chipSig = chipList.join('|') + '|' + (ws?.branch || '');
    if (node.chipSig !== chipSig) {
      node.chipSig = chipSig;
      node.chips.replaceChildren(...chipList.map((text) => h('span', { class: 'chip', text })),
        ws?.branch ? h('span', { class: 'or-card-branch', title: ws.branch, text: ws.branch }) : '');
    }
    setText(node.state, ws?.status === 'creating' ? t('ws_creating') + ' · ' + stepText(ws.step) : wsStateText(ws));
    updateElapsed(node, ws, session);
    const why = ws?.status === 'error' ? ws.error : session && (session.state === 'perms' || session.state === 'error') ? session.detail : '';
    node.detail.hidden = !why;
    setText(node.detail, why || '');
    setClass(node.detail, 'or-card-detail' + (session?.state === 'perms' ? ' code' : ''));

    const s = m.summary;
    const totals = s?.files ? totalsOf(s.files) : null;
    setText(node.countText, !ws || ws.status === 'error' ? '' : s?.error ? s.error : !totals ? (ws.status === 'creating' ? '' : t('or_counting'))
      : !totals.files ? t('noChanges') : t(totals.files === 1 ? 'oneFileChanged' : 'filesChanged', { n: totals.files }));
    setText(node.add, totals?.files ? '+' + totals.insertions : '');
    setText(node.del, totals?.files ? '−' + totals.deletions : '');

    const text = peeks.get(m.id);
    const shown = !session ? (ws?.status === 'archived' ? t('or_archivedPeek') : t('or_noTerminal')) : text === undefined ? t('loading') : text || t('or_blankPeek');
    node.peek.classList.toggle('is-empty', !session || !text);
    if (node.peekText.textContent !== shown && !(window.getSelection().toString() && node.peek.contains(window.getSelection().anchorNode))) {
      node.peekText.textContent = shown;
      node.peek.scrollTop = node.peek.scrollHeight;
    }

    node.terminal.hidden = !ws || ws.status === 'archived';
    node.changes.hidden = !ws || ws.status !== 'ready';
    node.answer.hidden = !session;
    setText(node.answer.querySelector('span'), session?.state === 'perms' ? t('or_answer') : t('peek'));
    node.answer.classList.toggle('warn', session?.state === 'perms');
    node.retry.hidden = ws?.status !== 'error';
    node.restore.hidden = ws?.status !== 'archived';
    node.pick.hidden = !canPick(m.id);
    node.form.hidden = !session;
    node.follow.setAttribute('aria-label', t('or_followTo', { name: m.label }));
    node.follow.placeholder = t('or_followUp');
  }

  function updateElapsed(node, ws, session) {
    const ms = elapsedMs({ created: ws?.created, state: session?.state, since: session?.since, now: Date.now() });
    const working = ws && (ws.status === 'creating' || session?.state === 'busy' || session?.state === 'perms');
    setText(node.elapsed, ms === null || !ws || ws.status === 'archived' || (!session && !working) ? '' : t(working ? 'or_workingFor' : 'or_tookFor', { time: durationText(ms) }));
  }

  let cardNodes = new Map();
  function render() {
    if (dead) return;
    const g = groups.get(groupId);
    lastGroup = g || (status.groups.loaded ? null : lastGroup);
    const gone = !g;
    empty.hidden = !gone;
    head.hidden = prompt.hidden = gone;
    if (gone) {
      cards.hidden = diffBox.hidden = pager.hidden = true;
      const sig = status.groups.error ? 'error' : status.groups.loaded ? 'gone' : 'loading';
      if (empty.dataset.sig !== sig) {
        empty.dataset.sig = sig;
        empty.replaceChildren(sig === 'loading' ? stateBlock(t('git_loading'), { kind: 'loading' })
          : sig === 'error' ? stateBlock(status.groups.error.message, { kind: 'error', actions: [button(t('git_retry'), () => loadGroups())] })
            : stateBlock(t('or_groupGone')));
      }
      return;
    }
    cards.hidden = tab !== 'agents';
    pager.hidden = tab !== 'agents' || g.members.length < 2;
    diffBox.hidden = tab !== 'diff';
    const project = store.project(g.project);
    setText(title, g.name);
    setText(meta, [project?.name, g.base ? t('or_fromBase', { base: g.base }) : null, t(g.members.length === 1 ? 'or_oneAgent' : 'or_nAgents', { n: g.members.length }), ago(g.createdAt)].filter(Boolean).join(' · '));
    picked.hidden = !g.winner;
    setText(picked, g.winner ? t('or_pickedNamed', { name: store.workspace(g.winner)?.name || t('or_wsGone') }) : '');
    setText(promptText, g.prompt);
    setText(prompt.querySelector('.or-prompt-first'), g.prompt.split('\n')[0]);
    const list = members();
    cardNodes = reconcile(cards, list, (m) => m.id, () => createCard(groupId, ctx), updateCard);
    reconcile(steps, list, (m) => m.id, () => {
      const stateDot = h('span', { class: 'dot' });
      const number = h('span', {});
      const step = h('button', { type: 'button', class: 'or-step' }, stateDot, number);
      const el = h('li', {}, step);
      step.addEventListener('click', () => go([...steps.children].indexOf(el)));
      return { el, step, stateDot, number };
    }, (node, m) => {
      const state = wsState(m.ws);
      setClass(node.stateDot, 'dot st-' + state);
      setText(node.number, String(m.number));
      setAttr(node.step, 'aria-label', m.label + ' · ' + wsStateText(m.ws));
      setAttr(node.step, 'title', m.label);
    });
    syncPager();
    for (const m of list) if (!summaries.has(m.id)) summarize(m.id);
    diff?.update();
  }

  const sigOf = (ws) => store.sessionsOf(ws).map((s) => s.state).join();
  const states = new Map();
  const offs = [
    on('groups', render),
    store.on('workspaces', render),
    store.on('projects', render),
    store.on('agents', render),
    onModels(render),
    store.on('sessions', () => {
      for (const m of lastGroup?.members || []) {
        const sig = sigOf(m.ws);
        if (states.get(m.ws) !== sig) {
          states.set(m.ws, sig);
          summarize(m.ws, true);
        }
      }
      render();
    }),
    subscribe('git', (d) => { if (!d?.ws || lastGroup?.members.some((m) => m.ws === d.ws)) for (const m of lastGroup?.members || []) if (!d?.ws || m.ws === d.ws) summarize(m.ws, true); }),
  ];
  const tick = setInterval(() => {
    if (!isShown(cards)) return;
    for (const m of members()) {
      const node = cardNodes.get(m.id);
      if (node) updateElapsed(node, m.ws, m.ws?.status === 'ready' ? agentSessionOf(m.ws) : null);
    }
  }, 1000);
  const slow = setInterval(() => {
    if (!isShown(root) || document.hidden) return;
    for (const m of lastGroup?.members || []) summarize(m.ws, true);
  }, SUMMARY_MS);

  render();
  pollPeeks();
  if (!groups.has(groupId)) loadGroups();

  return {
    destroy() {
      dead = true;
      offs.forEach((off) => off());
      clearInterval(tick);
      clearInterval(slow);
      clearTimeout(peekTimer);
      resized.disconnect();
      diff?.destroy();
    },
  };
}
