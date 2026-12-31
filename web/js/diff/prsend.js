// Editable "Send to agent" dialog for failing pull request checks and unresolved review comments.
// Nothing is ever typed into an agent before the user reviews and confirms it here.

import * as coreStore from '../core/store.js';
import { post } from '../core/api.js';
import { keyLabel } from '../core/platform.js';
import { agentSession, chunks, refusal } from '../sessions/send.js';
import { sessionLabel } from '../sessions/labels.js';
import { createTerminal } from '../workspaces/actions.js';
import * as wb from '../workbench/index.js';
import { copyText, h, openModal } from './dom.js';

const isAgent = (s) => !!s && (s.workspaceId ? !!s.agent && s.agent !== 'shell' : true);

function usableAgentId(wsId) {
  const ws = coreStore.workspace(wsId);
  const avail = coreStore.data.agents.filter((a) => a.available && a.id !== 'shell');
  if (ws?.agent && avail.some((a) => a.id === ws.agent)) return ws.agent;
  return avail[0]?.id || 'claude';
}

export function openSendDialog(store, { kind, prompt, pr, onSent } = {}) {
  const tr = (key, vars = {}) => store.ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const initialText = String(prompt?.text || '');
  const itemCount = prompt?.count || 0;
  const itemLabel = kind === 'checks'
    ? tr(itemCount === 1 ? 'git_prCheckItem1' : 'git_prCheckItem', { n: itemCount })
    : tr(itemCount === 1 ? 'git_prCommentItem1' : 'git_prCommentItem', { n: itemCount });

  const sessions = coreStore.sessionsOf(store.id).filter(isAgent);
  const defaultTarget = agentSession(store.id);
  let selectedName = defaultTarget?.name || sessions[0]?.name || '';

  const targetSelect = h('select', { class: 'ch-pr-target-select', 'aria-label': tr('git_prSendTo') });
  for (const s of sessions) {
    const opt = h('option', { value: s.name, text: sessionLabel(s.name, s) });
    opt.selected = s.name === selectedName;
    targetSelect.append(opt);
  }
  const targetDot = h('span', { class: 'dot' });
  const targetStatus = h('span', { class: 'ch-pr-target-status muted' });
  const showItBtn = h('button', { type: 'button', class: 'ch-link', text: tr('git_prShowIt'), hidden: true });
  const targetRow = h('div', { class: 'ch-pr-send-target' },
    h('span', { class: 'ch-pr-send-label', text: tr('git_prSendTo') }),
    sessions.length ? targetSelect : null,
    targetDot,
    targetStatus,
    showItBtn);

  const noteId = 'ch-pr-note-' + Math.random().toString(36).slice(2, 8);
  const textarea = h('textarea', {
    class: 'ch-input ch-mono ch-pr-send-text',
    rows: '14',
    spellcheck: 'false',
    'aria-describedby': noteId,
  });
  textarea.value = initialText;

  const countLine = h('p', { class: 'ch-pr-send-count muted', 'aria-live': 'polite' });
  const quotedNote = h('p', { class: 'ch-pr-send-note muted', id: noteId, text: tr(kind === 'checks' ? 'git_prQuotedNote' : 'git_prQuotedNoteComments') });
  const forkNote = pr?.crossRepository ? h('p', { class: 'ch-pr-send-note ch-pr-warn-note', text: tr('git_prForkNote') }) : null;
  const truncatedNote = prompt?.truncated ? h('p', { class: 'ch-pr-send-note ch-pr-warn-note', text: tr('git_prShortened') }) : null;
  const errorLine = h('p', { class: 'ch-failure-text', role: 'alert', hidden: true });

  const copyBtn = h('button', { type: 'button', class: 'btn', text: tr('git_prCopy') });
  const sendBtn = h('button', { type: 'submit', class: 'btn primary' });
  const cancelBtn = h('button', { type: 'button', class: 'btn', text: tr('git_cancel') });

  let sending = false;
  let dirty = false;

  const currentTarget = () => {
    const list = coreStore.sessionsOf(store.id).filter(isAgent);
    return list.find((s) => s.name === selectedName) || null;
  };

  function updateCount() {
    const chars = textarea.value.length.toLocaleString(document.documentElement.lang || undefined);
    countLine.textContent = tr('git_prSendCount', { items: itemLabel, chars });
  }

  function updateTargetState() {
    const target = currentTarget();
    const why = target ? refusal(target) : 'sendNoAgent';
    const empty = !textarea.value.trim();
    showItBtn.hidden = true;
    targetDot.hidden = !target;

    if (target) {
      const state = coreStore.sessionStatus(target);
      targetDot.className = 'dot st-' + state;
      if (why === 'sendPerms') {
        targetStatus.textContent = tr('git_prSendPerms', { agent: sessionLabel(target.name, target) });
        targetStatus.className = 'ch-pr-target-status ch-pr-warn-note';
        showItBtn.hidden = false;
        sendBtn.textContent = tr('git_prSend');
        sendBtn.disabled = true;
        return;
      }
      if (why === 'sendStopped') {
        targetStatus.textContent = tr('git_prSendNoAgent');
        targetStatus.className = 'ch-pr-target-status muted';
        sendBtn.textContent = tr('git_prSendStart');
        sendBtn.disabled = sending || empty;
        return;
      }
      targetStatus.textContent = state === 'busy' ? tr('git_prSendQueued') : tr('git_prSendReady');
      targetStatus.className = 'ch-pr-target-status muted';
      sendBtn.textContent = tr('git_prSend');
      sendBtn.title = `${tr('git_prSend')} (${keyLabel('Mod+Enter')})`;
      sendBtn.disabled = sending || empty;
      return;
    }

    targetStatus.textContent = tr('git_prSendNoAgent');
    targetStatus.className = 'ch-pr-target-status muted';
    sendBtn.textContent = tr('git_prSendStart');
    sendBtn.disabled = sending || empty;
  }

  const title = tr(kind === 'checks' ? 'git_prSendChecksTitle' : 'git_prSendCommentsTitle');
  const titleId = 'ch-pr-send-title-' + Math.random().toString(36).slice(2, 8);

  const modal = openModal(title, (close) => {
    const tryClose = async () => {
      if (sending) return;
      if (dirty) {
        const ok = await store.ctx.ui.confirm({ title: tr('git_prDiscardEdits'), okLabel: tr('git_prDiscard'), danger: true });
        if (!ok) return;
      }
      close();
    };

    cancelBtn.addEventListener('click', tryClose);
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(textarea.value);
      store.ctx.ui.toast(tr(ok ? 'git_copied' : 'git_copyFailed'), ok ? 'info' : 'error');
    });
    showItBtn.addEventListener('click', () => {
      const target = currentTarget();
      if (!target) return;
      close();
      wb.openSession(target.name);
      store.ctx.showTerminal?.();
    });

    targetSelect.addEventListener('change', () => {
      selectedName = targetSelect.value;
      updateTargetState();
    });
    textarea.addEventListener('input', () => {
      dirty = textarea.value !== initialText;
      updateCount();
      updateTargetState();
    });

    const form = h('form', { class: 'ask ch-pr-send-form' },
      h('h2', { id: titleId, text: title }),
      targetRow,
      textarea,
      countLine,
      quotedNote,
      forkNote,
      truncatedNote,
      errorLine,
      h('div', { class: 'ask-actions' }, cancelBtn, copyBtn, sendBtn));

    form.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (!sendBtn.disabled) form.requestSubmit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        tryClose();
      }
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = textarea.value;
      if (sending || !text.trim()) return;
      const target = currentTarget();
      const why = target ? refusal(target) : 'sendNoAgent';
      if (why === 'sendPerms') return;

      sending = true;
      errorLine.hidden = true;
      updateTargetState();
      try {
        let recipientLabel = '';
        if (!target || why === 'sendStopped' || why === 'sendNoAgent') {
          const agentId = usableAgentId(store.id);
          const ok = await createTerminal(store.id, agentId, { prompt: text });
          if (!ok) {
            sending = false;
            updateTargetState();
            return;
          }
          recipientLabel = coreStore.data.agents.find((a) => a.id === agentId)?.name || agentId;
        } else {
          const parts = chunks(text);
          for (let i = 0; i < parts.length; i += 1) {
            await post('sessions/send', { s: target.name, text: parts[i], enter: i === parts.length - 1 });
          }
          recipientLabel = sessionLabel(target.name, target);
        }
        const now = new Date();
        const time = new Intl.DateTimeFormat(document.documentElement.lang || undefined, { hour: '2-digit', minute: '2-digit' }).format(now);
        dirty = false;
        close(true);
        store.ctx.ui.toast(tr('git_prSent', { agent: recipientLabel }), 'info');
        onSent?.({ time, items: itemLabel });
      } catch (err) {
        sending = false;
        errorLine.textContent = err?.error || err?.message || String(err);
        errorLine.hidden = false;
        updateTargetState();
      }
    });

    return form;
  }, { className: 'ch-dialog-wide' });

  modal.dialog.setAttribute('aria-labelledby', titleId);
  modal.dialog.removeAttribute('aria-label');
  updateCount();
  updateTargetState();
  textarea.focus();
  return modal.done;
}
