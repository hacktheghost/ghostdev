// The box that talks to the agent. A message is typed into the agent's terminal
// (POST /sessions/send): while the agent works, the agent itself keeps it for later, and the
// view shows it as sent until it turns up in the conversation.
import { h, iconButton, setAttr, setClass, setText } from '../core/dom.js';
import { post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { composerState, promptHistory } from './model.js';
import { messageSend, stopSends } from './keys.js';
import { micButton, openDictation } from '../dictation/index.js';
import { joinDictated } from '../dictation/model.js';
import { clip, limits, pickFor, setBox, takePaste } from '../drop/index.js';
import { insertAt } from '../drop/files.js';

const SETTLE_MS = 350;
const STEER_WAIT_MS = 5000;
// A phone's keyboard has no Shift+Enter: there Enter starts a new line and the Send button
// sends, as in every messaging app. With a keyboard attached, Ctrl+Enter still sends.
const touchTyping = window.matchMedia('(pointer: coarse)');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Requests typed one after another; one marked `settle` waits for the dialog to redraw first. */
export async function sendAll(session, sends) {
  try {
    for (const { settle, ...body } of sends) {
      if (settle) await wait(SETTLE_MS);
      await post('sessions/send', { s: session, ...body });
    }
    return true;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  }
}

/**
 * ctx: { session, store, agent(), status(), online(), onSent() }.
 * Returns { el, render(), focus(), stop(), hasFocus(), takesFiles(anchor), zone, destroy() }.
 */
export function createComposer(ctx) {
  const { session, store } = ctx;
  const draftKey = 'ghost.dev.chat.draft.' + session;
  const input = h('textarea', { class: 'cv-input', rows: '1', spellcheck: 'true', autocomplete: 'off', enterkeyhint: touchTyping.matches ? 'enter' : 'send' });
  const hint = h('span', { class: 'cv-hint', role: 'status' });
  const mode = h('span', { class: 'cv-mode muted' });
  const sendButton = h('button', { type: 'button', class: 'btn primary cv-send' });
  const stopButton = h('button', { type: 'button', class: 'btn cv-stop', text: t('chat_stop'), hidden: true });
  // Dictation lands in the box, never in the agent: sending stays a separate step.
  const micBtn = micButton(() => openDictation({
    okLabel: t('dict_insert'),
    onConfirm: (text) => { historyAt = -1; setValue(joinDictated(input.value, text)); input.focus(); },
  }), 'cv-mic');
  // Files land in the box as paths, where the user is writing.
  const zone = { session, to: () => ctx.agent(), anchor: null, insert: (text) => {
    const next = insertAt(input.value, input.selectionStart, input.selectionEnd, text);
    historyAt = -1;
    setValue(next.value);
    input.setSelectionRange(next.at, next.at);
    if (!touchTyping.matches) input.focus();
  } };
  const attachBtn = iconButton(clip(), t('drop_attach'), () => pickFor(zone), 'cv-attach');
  input.addEventListener('paste', (e) => takePaste(e, zone));
  let unbox = () => {};
  const queueList = h('ul', { class: 'cv-queue', hidden: true });
  const el = h('div', { class: 'cv-composer' }, queueList,
    h('div', { class: 'cv-inputrow' }, input, h('div', { class: 'cv-buttons' }, attachBtn, micBtn, stopButton, sendButton)),
    h('div', { class: 'cv-under' }, mode, hint));
  let sent = [];        // messages typed while the agent worked, not yet in the conversation
  let busy = false;
  let armed = 0;        // when Esc was pressed once
  let historyAt = -1;
  let kept = '';

  try { input.value = sessionStorage.getItem(draftKey) || ''; } catch (e) { /* storage may be off */ }
  const state = () => composerState(ctx.status(), store.state.pending.length);

  function grow() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 200) + 'px';
    input.style.overflowY = input.scrollHeight > 200 ? 'auto' : 'hidden';
  }
  function saveDraft() {
    try { if (input.value) sessionStorage.setItem(draftKey, input.value); else sessionStorage.removeItem(draftKey); } catch (e) { /* storage may be off */ }
  }
  function setValue(text) { input.value = text; grow(); saveDraft(); render(); }

  async function send({ now = false } = {}) {
    let text = input.value.replace(/\s+$/, '');
    // Without a space after it, Enter would pick from the list an "@path" opens.
    if (/(^|\s)@\S+$/.test(text)) text += ' ';
    const st = state();
    if (!text || busy || !ctx.online() || st === 'stopped') return;
    busy = true;
    render();
    let ok = true;
    if (now && st === 'working') {
      // Redirecting: stop the turn, wait until the agent is at its prompt, then deliver.
      ok = await sendAll(session, stopSends());
      const until = Date.now() + STEER_WAIT_MS;
      while (ok && composerState(ctx.status(), 0) !== 'idle' && Date.now() < until) await wait(200);
      if (ok && composerState(ctx.status(), 0) !== 'idle') { ok = false; toast(t('chat_steerFailed'), 'error'); }
    }
    if (ok) ok = await sendAll(session, [messageSend(text)]);
    busy = false;
    if (ok) {
      if (st !== 'idle' && !now) sent.push(text);
      historyAt = -1;
      setValue('');
      ctx.onSent?.();
    } else render();
    input.focus();
  }

  async function stop() {
    armed = 0;
    await sendAll(session, stopSends());
    render();
  }

  input.addEventListener('input', () => { historyAt = -1; grow(); saveDraft(); render(); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      if (touchTyping.matches && !mod) return;
      e.preventDefault();
      send({ now: mod });
      return;
    }
    if (e.key === 'Escape') {
      if (state() !== 'working') return;
      e.preventDefault();
      e.stopPropagation();
      if (armed && Date.now() - armed < 2000) stop();
      else { armed = Date.now(); render(); setTimeout(() => { if (armed && Date.now() - armed >= 2000) { armed = 0; render(); } }, 2050); }
      return;
    }
    // Up and down walk what was sent before, from an empty box or from a recalled message.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !mod && !e.shiftKey && !e.altKey) {
      const history = promptHistory(store.state.steps);
      const recalling = historyAt >= 0;
      if (!recalling && (input.value || e.key === 'ArrowDown')) return;
      if (recalling && input.value !== history[historyAt]) return;
      const next = recalling ? historyAt + (e.key === 'ArrowUp' ? -1 : 1) : history.length - 1;
      if (next < 0 || !history.length) { e.preventDefault(); return; }
      e.preventDefault();
      if (!recalling) kept = input.value;
      historyAt = next >= history.length ? -1 : next;
      input.value = historyAt < 0 ? kept : history[historyAt];
      grow();
      saveDraft();
      render();
    }
  });
  sendButton.addEventListener('click', () => send());
  stopButton.addEventListener('click', stop);

  function render() {
    const st = state();
    const agent = ctx.agent();
    const online = ctx.online();
    const has = !!input.value.trim();
    setAttr(input, 'placeholder', t('chat_placeholder', { agent }));
    setAttr(input, 'aria-label', t('chat_label', { agent }));
    input.disabled = st === 'stopped';
    if (micBtn) micBtn.disabled = st === 'stopped';
    attachBtn.disabled = st === 'stopped' || !limits.enabled;
    setAttr(attachBtn, 'aria-label', t('drop_attach'));
    setAttr(attachBtn, 'title', t('drop_attach'));
    setText(sendButton, st === 'working' || st === 'waiting' ? t('chat_queue') : t('chat_send'));
    sendButton.disabled = !has || busy || !online || st === 'stopped';
    setAttr(sendButton, 'title', st === 'working' ? t('chat_sendNow') + ' — Ctrl+Enter. ' + t('chat_sendNowHint') : null);
    stopButton.hidden = st !== 'working';
    setClass(stopButton, 'btn cv-stop' + (armed ? ' is-armed' : ''));
    let text = '';
    if (!online) text = t('chat_offline');
    else if (st === 'stopped') text = t('chat_notRunning');
    else if (armed) text = t('chat_stopArmed');
    else if (st === 'waiting' && has) text = t('chat_answerFirst');
    setText(hint, text);
    const m = store.state.meta?.permissionMode;
    setText(mode, m ? t('chat_mode', { mode: m }) : '');
    // A message leaves the list when the conversation shows it.
    if (sent.length) {
      const said = new Set(store.state.steps.filter((s) => s.type === 'user').map((s) => (s.text || '').trim()));
      sent = sent.filter((text) => !said.has(text.trim()));
      if (st === 'idle' && sent.length) sent = [];
    }
    queueList.hidden = !sent.length;
    const sig = sent.join('\u0000');
    if (queueList.dataset.sig !== sig) {
      queueList.dataset.sig = sig;
      queueList.replaceChildren(...sent.map((text) => h('li', {}, h('span', { class: 'cv-queue-text', text: text.split('\n')[0] }), h('span', { class: 'muted', text: t('chat_queuedWaiting') }))));
      setAttr(queueList, 'aria-label', t('chat_upNext'));
    }
  }

  grow();
  return {
    el,
    render,
    stop,
    focus: () => { if (!input.disabled) input.focus({ preventScroll: true }); },
    hasFocus: () => document.activeElement === input,
    resize: grow,
    // What becomes of files given here is said over `anchor`; zone() is for dropZone.
    takesFiles(anchor) { zone.anchor = anchor; unbox = setBox(session, zone); },
    zone: () => (input.disabled ? null : zone),
    destroy: () => unbox(),
  };
}
