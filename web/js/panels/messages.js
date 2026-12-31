// Right panel: the messages of the current workspace, and writing to it.
import { h, icon, reconcile, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { fail } from '../ui/toast.js';
import { loadMessages, markRead, messages, on, start, status as loadState, unreadCount } from '../orch/data.js';
import { threadMessages, unreadForHuman } from '../orch/model.js';
import { createComposer, createMessageItem, openMessages, updateMessageItem } from '../orch/messages.js';
import { button, stateBlock } from '../orch/ui.js';
import strings from '../i18n/orch.js';

function mount(container, ctx) {
  start();
  let ws = ctx.workspace;
  const items = h('ol', { class: 'or-msgs' });
  const note = h('div', { class: 'or-fill' });
  const scroll = h('div', { class: 'or-msg-scroll', tabindex: '0', role: 'region', 'aria-label': t('or_messages') }, items, note);
  const readAll = button(t('or_markAllRead'), () => {
    const ids = [...messages.values()].filter((m) => m.from === ws?.id && unreadForHuman(m)).map((m) => m.id);
    if (ids.length) markRead({ ids }).catch(fail);
  }, { kind: 'or-mini' });
  const all = button(t('or_allMessages'), () => {
    if (!ws) return;
    ctx.showTerminal?.();
    openMessages(ws.projectId, ws.id);
  }, { kind: 'or-mini', icon: 'or-chat' });
  const head = h('div', { class: 'or-panel-head' }, readAll, h('span', { class: 'spacer' }), all);
  let composer = null;
  let composerProject = null;
  const root = h('div', { class: 'panel-body or-panel' }, head, scroll);
  container.append(root);
  let lastCount = 0;

  function render() {
    const current = ws && store.workspace(ws.id);
    const list = current ? threadMessages([...messages.values()], current.projectId, current.id) : [];
    head.hidden = !current;
    readAll.hidden = !list.some((m) => m.from === current?.id && unreadForHuman(m));
    if (current && composerProject !== current.projectId) {
      composer?.el.remove();
      composerProject = current.projectId;
      composer = createComposer(current.projectId, () => ws.id, { onSent: () => requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; }) });
      root.append(composer.el);
    }
    if (composer) composer.el.hidden = !current;
    composer?.sync();

    const stick = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
    reconcile(items, list, (m) => m.id, () => createMessageItem((id) => markRead({ ids: [id] }).catch(fail)), (node, m) => updateMessageItem(node, m, current.id));
    const state = loadState.messages;
    const text = !current ? t('or_openWorkspaceFirst') : !state.loaded ? (state.error ? state.error.message : t('git_loading')) : list.length ? '' : t('or_noThreadMessages');
    note.hidden = !text;
    items.hidden = !!text;
    if (text && note.dataset.sig !== text) {
      note.dataset.sig = text;
      note.replaceChildren(stateBlock(text, {
        kind: state.error && !state.loaded ? 'error' : 'empty',
        detail: current && state.loaded ? t('or_deliveryExplain') : '',
        actions: state.error && !state.loaded ? [button(t('git_retry'), () => loadMessages())] : [],
      }));
    }
    if (list.length !== lastCount && (stick || !lastCount)) requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });
    lastCount = list.length;
  }

  const offs = [on('messages', render), store.on('workspaces', render), store.on('sessions', render)];
  render();
  requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });

  return {
    update(next) {
      const changed = next.workspace?.id !== ws?.id;
      ws = next.workspace;
      if (changed) lastCount = 0;
      render();
      if (changed) requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });
    },
    destroy() {
      offs.forEach((off) => off());
      root.remove();
    },
  };
}

export default {
  id: 'messages',
  title: (t2) => t2('or_messages'),
  icon: 'or-chat',
  where: 'right',
  strings,
  badge: (ctx) => (ctx.workspace ? unreadCount({ from: ctx.workspace.id }) || null : null),
  mount,
};
