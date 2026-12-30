// Messages of a project: threads by workspace plus everyone, what happened to each message
// (queued until the agent is idle, delivered, read) and a composer.
import { h, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { keyLabel } from '../core/platform.js';
import { t } from '../i18n/index.js';
import { fail } from '../ui/toast.js';
import { coarsePointer } from '../terminal/keybar.js';
import * as wb from '../workbench/index.js';
import { loadMessages, markRead, messages, on, sendMessage, status as loadState, unreadCount } from './data.js';
import { LIMITS, deliveryState, threadList, threadMessages, unreadForHuman } from './model.js';
import { messageText } from './text.js';
import { button, dot, isShown, isSubmitKey, openView, option, stateBlock, when, wsName, wsState, wsStateText } from './ui.js';

const drafts = new Map(); // project + thread -> text, kept while the page lives
const wanted = new Map(); // project -> thread another entry point asked for
const views = new Set();

export function openMessages(projectId, thread) {
  if (thread) wanted.set(projectId, thread);
  openView({
    key: 'messages:' + projectId,
    title: () => t('or_messagesTitle', { name: store.project(projectId)?.name || '' }),
    icon: 'or-chat',
    project: projectId,
    build: (root) => messagesView(root, projectId),
  });
  for (const view of views) view.takeIntent();
}

export function deliveryText(message, only) {
  const d = deliveryState(message, only);
  if (!d) return '';
  if (d.state === 'queued') {
    // Nothing is typed into an archived workspace; restoring it is what lets the message through.
    const archived = message.recipients.filter((r) => r.id !== 'human' && (!only || r.id === only))
      .every((r) => store.workspace(r.id)?.status === 'archived');
    return t(archived ? 'or_dQueuedArchived' : 'or_dQueued');
  }
  if (d.state === 'partial') return t('or_dPartial', { n: d.delivered, total: d.total });
  if (d.state === 'delivered') return t('or_dDelivered', { time: when(d.at) });
  return t('or_dRead', { time: when(d.at) });
}

// What the word claims, on hover, and how far a message to several has got.
function deliveryNote(d) {
  if (d.state === 'delivered' && d.total > 1 && d.read) return ' · ' + t('or_dReadSome', { n: d.read, total: d.total });
  return '';
}
const deliveryHint = (d) => (d?.state === 'delivered' ? t('or_dDeliveredHint') : d?.state === 'read' ? t('or_dReadHint') : null);

export function sendError(e, project) {
  if (e.full) return t('or_queueFull', { names: (e.recipients || []).map(wsName).join(', ') || t('or_thatWorkspace') });
  if (e.noRecipients) return t('or_noRecipients', { name: store.project(project)?.name || '' });
  if (e.archived) return t('or_recipientArchived');
  return e.message;
}

/*
 * A text box that sends to one workspace or to everyone of a project. `target()` names the
 * recipient; the draft is kept per recipient.
 */
export function createComposer(projectId, target, { onSent } = {}) {
  const input = h('textarea', { class: 'or-compose-input', rows: '2', maxlength: String(LIMITS.message), spellcheck: 'true' });
  const submit = h('button', { type: 'submit', class: 'btn primary or-mini', text: t('send') });
  const count = h('span', { class: 'or-compose-count', hidden: true });
  const hint = h('span', { class: 'or-compose-hint muted' });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const el = h('form', { class: 'or-compose' }, input, h('div', { class: 'or-compose-foot' }, hint, count, submit), error);
  let current = null;
  let sending = false;
  const key = () => projectId + ' ' + current;

  function counter() {
    const left = LIMITS.message - input.value.length;
    count.hidden = left > 400;
    setText(count, t('or_charsLeft', { n: left }));
    submit.disabled = sending || !input.value.trim() || input.disabled;
  }

  function sync() {
    const next = target();
    if (next !== current) {
      current = next;
      input.value = drafts.get(key()) || '';
      error.hidden = true;
    }
    const ws = current === 'all' ? null : store.workspace(current);
    const gone = current !== 'all' && (!ws || ws.status === 'archived');
    input.disabled = gone;
    const label = current === 'all' ? t('or_toEveryone') : t('or_toName', { name: ws?.name || t('or_wsGone') });
    input.placeholder = gone ? t(ws ? 'or_recipientArchived' : 'or_recipientGone') : label;
    input.setAttribute('aria-label', label);
    setText(hint, gone || coarsePointer.matches ? '' : t('or_sendHint', { key: keyLabel('Mod+Enter') }));
    counter();
  }

  input.addEventListener('input', () => {
    drafts.set(key(), input.value);
    error.hidden = true;
    counter();
  });
  input.addEventListener('keydown', (e) => { if (isSubmitKey(e)) { e.preventDefault(); el.requestSubmit(); } });
  el.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = input.value.trim();
    const to = current;
    if (!body || sending) return;
    sending = true;
    error.hidden = true;
    counter();
    setText(submit, t('or_sending'));
    const draftKey = key();
    try {
      await sendMessage({ to, body, project: projectId });
      drafts.delete(draftKey);
      if (key() === draftKey) input.value = '';
      onSent?.(to);
    } catch (err) {
      setText(error, sendError(err, projectId));
      error.hidden = false;
      if (!err.status) fail(err);
    } finally {
      sending = false;
      setText(submit, t('send'));
      counter();
    }
  });

  sync();
  return { el, input, sync };
}

export function createMessageItem(onRead) {
  const from = h('span', { class: 'or-msg-from' });
  const to = h('span', { class: 'or-msg-to muted' });
  const time = h('time', { class: 'or-msg-time muted' });
  const body = h('p', { class: 'or-msg-body' });
  const state = h('span', { class: 'or-msg-state' });
  const read = button(t('or_markRead'), () => onRead(node.id), { kind: 'or-mini' });
  const foot = h('footer', { class: 'or-msg-foot' }, state, h('span', { class: 'spacer' }), read);
  const el = h('li', { class: 'or-msg' },
    h('header', { class: 'or-msg-head' }, from, to, h('span', { class: 'spacer' }), time),
    body, foot);
  const node = { el, from, to, time, body, state, read, foot, id: null };
  return node;
}

export function updateMessageItem(node, m, thread) {
  node.id = m.id;
  const mine = m.from === 'human';
  const unread = unreadForHuman(m);
  setClass(node.el, 'or-msg' + (mine ? ' is-mine' : '') + (unread ? ' is-unread' : '') + (m.kind === 'task' || m.kind === 'system' ? ' is-system' : ''));
  setText(node.from, m.kind === 'system' ? t('or_system') : wsName(m.from));
  const others = m.recipients.map((r) => r.id);
  // "to everyone" when it reached several workspaces.
  const to = others.length > 1 ? t('or_nRecipients', { n: others.length }) : others.length ? wsName(others[0]) : '';
  setText(node.to, to ? t('or_toShort', { name: to }) + (m.kind === 'task' ? ' · ' + t('or_task') : '') : '');
  setAttr(node.to, 'title', others.length > 1 ? others.map(wsName).join(', ') : null);
  setText(node.time, when(m.createdAt));
  setText(node.body, messageText(m));
  const only = thread !== 'all' && m.recipients.some((r) => r.id === thread) ? thread : null;
  const d = deliveryState(m, only);
  setText(node.state, d ? deliveryText(m, only) + deliveryNote(d) : '');
  setAttr(node.state, 'title', deliveryHint(d));
  setClass(node.state, 'or-msg-state' + (d ? ' is-' + d.state : ''));
  node.read.hidden = !unread;
  node.foot.hidden = !d && !unread;
}

function messagesView(root, projectId) {
  root.classList.add('or-messages');
  let thread = wanted.get(projectId) || 'all';
  wanted.delete(projectId);
  let listOpen = !thread || thread === 'all'; // narrow layout: the thread list or the thread
  let fresh = 0;
  let lastCount = 0;

  const title = h('h2', { class: 'or-title', text: t('or_messages') });
  const projects = h('select', { class: 'or-project', 'aria-label': t('project') });
  const readAll = button(t('or_markAllRead'), () => markRead({ all: true, project: projectId }).catch(fail), { kind: 'or-mini' });
  const head = h('header', { class: 'or-head' }, h('div', { class: 'or-head-row' }, title, projects), h('div', { class: 'or-head-tools' }, readAll));
  const banner = h('p', { class: 'or-banner is-warn', role: 'status', hidden: true, text: t('or_stale') });
  const threads = h('ul', { class: 'or-threads', 'aria-label': t('or_threads') });
  const back = button(t('or_threads'), () => { listOpen = true; render(); threads.querySelector('[aria-current="true"]')?.focus(); }, { kind: 'or-mini or-back', icon: 'left' });
  const threadName = h('h3', { class: 'or-thread-name' });
  const threadSub = h('span', { class: 'muted or-thread-sub' });
  const open = button(t('or_terminal'), () => wb.select(thread), { kind: 'or-mini', icon: 'terminal' });
  const threadHead = h('header', { class: 'or-thread-head' }, back, threadName, threadSub, h('span', { class: 'spacer' }), open);
  const items = h('ol', { class: 'or-msgs', 'aria-live': 'polite' });
  const none = h('div', { class: 'or-fill', hidden: true });
  const scroll = h('div', { class: 'or-msg-scroll', tabindex: '0', role: 'region', 'aria-label': t('or_messages') }, items, none);
  const newer = button('', () => { scroll.scrollTop = scroll.scrollHeight; fresh = 0; newer.hidden = true; }, { kind: 'or-mini or-newer', icon: 'down' });
  newer.hidden = true;
  const composer = createComposer(projectId, () => thread, { onSent: () => { requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; }); } });
  const pane = h('section', { class: 'or-thread' }, threadHead, h('div', { class: 'or-msg-wrap' }, scroll, newer), composer.el);
  const body = h('div', { class: 'or-msg-layout' }, threads, pane);
  const fill = h('div', { class: 'or-fill', hidden: true });
  root.append(head, banner, fill, body);

  projects.addEventListener('change', () => {
    const next = projects.value;
    projects.value = projectId;
    openMessages(next);
  });
  threads.addEventListener('keydown', (e) => {
    const list = [...threads.querySelectorAll('button')];
    const i = list.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? list[i + 1] : e.key === 'ArrowUp' ? list[i - 1] : e.key === 'Home' ? list[0] : e.key === 'End' ? list[list.length - 1] : null;
    if (i < 0 || !next) return;
    e.preventDefault();
    next.focus();
  });
  scroll.addEventListener('scroll', () => {
    if (atBottom()) { fresh = 0; newer.hidden = true; }
  }, { passive: true });
  const atBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;

  function pick(next) {
    thread = next;
    listOpen = false;
    fresh = 0;
    newer.hidden = true;
    lastCount = 0;
    render();
    scroll.scrollTop = scroll.scrollHeight;
    if (!coarsePointer.matches) composer.input.focus({ preventScroll: true });
  }

  function createThread() {
    const d = h('span', { class: 'dot' });
    const name = h('span', { class: 'or-thread-title' });
    const time = h('time', { class: 'muted or-thread-time' });
    const last = h('span', { class: 'or-thread-last muted' });
    const badge = h('span', { class: 'or-badge', hidden: true });
    const queued = h('span', { class: 'or-thread-queued muted', hidden: true });
    const main = h('button', { type: 'button', class: 'or-thread-row', onclick: () => pick(main.dataset.thread) },
      d, h('span', { class: 'or-thread-text' }, h('span', { class: 'or-thread-top' }, name, time), h('span', { class: 'or-thread-bottom' }, last, queued, badge)));
    return { el: h('li', {}, main), main, d, name, time, last, badge, queued };
  }

  function updateThread(node, row) {
    node.main.dataset.thread = row.id;
    const ws = row.id === 'all' ? null : store.workspace(row.id);
    setClass(node.d, row.id === 'all' ? 'dot is-none' : 'dot st-' + wsState(ws));
    const name = row.id === 'all' ? t('or_everyone') : wsName(row.id);
    setText(node.name, name);
    setText(node.time, row.last ? when(row.last.createdAt) : '');
    setText(node.last, row.last ? (row.last.from === 'human' ? t('or_you') : wsName(row.last.from)) + ': ' + messageText(row.last).replace(/\s+/g, ' ') : t('or_noneYet'));
    node.badge.hidden = !row.unread;
    setText(node.badge, row.unread);
    node.queued.hidden = row.id === 'all' || !row.queued;
    setText(node.queued, t('or_nQueued', { n: row.queued }));
    setAttr(node.main, 'aria-current', row.id === thread ? 'true' : null);
    setAttr(node.main, 'aria-label', [name, ws ? wsStateText(ws) : null, row.unread ? t('or_nUnread', { n: row.unread }) : null, row.queued && row.id !== 'all' ? t('or_nQueued', { n: row.queued }) : null].filter(Boolean).join(', '));
  }

  function render() {
    const list = store.projects();
    const sig = JSON.stringify(list.map((p) => [p.id, p.name]));
    if (projects.dataset.sig !== sig) {
      projects.dataset.sig = sig;
      projects.replaceChildren(...list.map((p) => option(p.id, p.name, p.id === projectId)));
    }
    const state = loadState.messages;
    let blocked = null;
    if (!store.project(projectId) && store.data.loaded.projects) blocked = [t('or_projectGone'), 'empty', []];
    else if (!state.loaded && state.error) blocked = [state.error.message, 'error', [button(t('git_retry'), () => loadMessages())]];
    else if (!state.loaded) blocked = [t('git_loading'), 'loading', []];
    fill.hidden = !blocked;
    body.hidden = !!blocked;
    if (blocked) {
      if (fill.dataset.sig !== blocked[0]) {
        fill.dataset.sig = blocked[0];
        fill.replaceChildren(stateBlock(blocked[0], { kind: blocked[1], actions: blocked[2] }));
      }
      return;
    }
    banner.hidden = !(state.error || !store.data.online);
    readAll.hidden = !unreadCount({ project: projectId });
    const all = [...messages.values()];
    const workspaces = store.workspaces().filter((w) => !store.isTemp(w.id));
    const rows = threadList(all, workspaces, projectId);
    if (!rows.some((r) => r.id === thread)) thread = 'all';
    reconcile(threads, rows, (r) => r.id, createThread, updateThread);
    body.classList.toggle('show-list', listOpen);

    const ws = thread === 'all' ? null : store.workspace(thread);
    setText(threadName, thread === 'all' ? t('or_everyone') : wsName(thread));
    setText(threadSub, thread === 'all' ? t('or_everyoneSub') : ws ? wsStateText(ws) : '');
    open.hidden = !ws || ws.status === 'archived';

    const stick = atBottom();
    const own = threadMessages(all, projectId, thread);
    reconcile(items, own, (m) => m.id, () => createMessageItem((id) => markRead({ ids: [id] }).catch(fail)), (node, m) => updateMessageItem(node, m, thread));
    none.hidden = own.length > 0;
    items.hidden = !own.length;
    if (!own.length) {
      const key = 'none:' + thread;
      if (none.dataset.sig !== key) {
        none.dataset.sig = key;
        none.replaceChildren(stateBlock(t(thread === 'all' ? 'or_noMessages' : 'or_noThreadMessages'), { detail: t('or_deliveryExplain') }));
      }
    }
    composer.sync();
    if (own.length > lastCount) {
      if (stick || !lastCount) requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });
      else {
        fresh += own.length - lastCount;
        setText(newer.querySelector('span'), t(fresh === 1 ? 'or_newOne' : 'or_newMany', { n: fresh }));
        newer.hidden = false;
      }
    }
    lastCount = own.length;
  }

  function takeIntent() {
    if (!wanted.has(projectId) || !isShown(root)) return;
    const next = wanted.get(projectId);
    wanted.delete(projectId);
    pick(next);
  }

  const offs = [
    on('messages', render),
    store.on('workspaces', render),
    store.on('sessions', render),
    store.on('projects', render),
    store.on('online', render),
  ];
  const view = { takeIntent };
  views.add(view);
  render();
  requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });
  if (!loadState.messages.loaded) loadMessages();

  return {
    destroy() {
      views.delete(view);
      offs.forEach((off) => off());
    },
  };
}
