// Peek: the last screen of a session with keys to answer it, without opening a tab.
import { h, iconButton } from '../core/dom.js';
import * as store from '../core/store.js';
import { get, post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { closeThen, createDialog, openDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import { coarsePointer } from '../terminal/keybar.js';
import { sessionLabel, stateText } from './labels.js';

const PEEK_MS = 1500;
const KEYS = [
  ['Enter', { keys: ['Enter'] }], ['Esc', { keys: ['Escape'] }],
  ['1', { text: '1' }], ['2', { text: '2' }], ['3', { text: '3' }],
  ['y', { text: 'y' }], ['n', { text: 'n' }],
  ['↑', { keys: ['Up'] }, 'Up'], ['↓', { keys: ['Down'] }, 'Down'],
  ['Ctrl-C', { keys: ['C-c'] }],
];

let view = null; // { session, dialog, render, load, timer, run }

export const peekSessionName = () => view?.session || null;

export function openPeek(session, { onOpen } = {}) {
  view?.dialog.close();
  const self = { session, timer: null, run: 0 };
  const output = h('pre', { id: 'peek-output', tabindex: '0', text: t('loading') });
  const dot = h('span', { class: 'dot', id: 'peek-dot' });
  const name = h('h2', { id: 'peek-name' });
  const state = h('span', { id: 'peek-state', class: 'muted' });
  const input = h('input', { type: 'text', id: 'peek-text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '4096', enterkeyhint: 'send', placeholder: t('typeLine'), 'aria-label': t('typeLine') });
  let fresh = true;

  async function send(payload) {
    try {
      await post('sessions/send', { s: session, ...payload });
    } catch (e) {
      fail(e);
      return false;
    }
    setTimeout(load, 200);
    return true;
  }

  const form = h('form', { id: 'peek-form', class: 'peek-form' }, input, h('button', { type: 'submit', class: 'btn primary', text: t('send') }));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value;
    if (await send(text ? { text, enter: true } : { keys: ['Enter'] })) input.value = '';
  });

  const dialog = createDialog('modal peek',
    h('div', { class: 'dialog-head' },
      dot,
      h('div', { class: 'peek-title' }, name, state),
      h('button', { type: 'button', class: 'btn', id: 'peek-open', text: t('openInTab'), onclick: () => closeThen(dialog, () => onOpen?.(self.session)) }),
      iconButton('x', t('close'), () => dialog.close())),
    output,
    h('div', { class: 'peek-keys', id: 'peek-keys', role: 'toolbar', 'aria-label': t('sendKeys') },
      KEYS.map(([label, payload, spoken]) => h('button', { type: 'button', class: 'key', text: label, 'aria-label': spoken || label, onclick: () => send(payload) }))),
    form);
  dialog.id = 'peek';
  dialog.tabIndex = -1;
  dialog.setAttribute('aria-labelledby', 'peek-name');

  function render() {
    const info = store.session(session);
    name.textContent = sessionLabel(session, info || undefined);
    name.classList.toggle('is-session', !info?.workspaceId);
    dot.className = 'dot st-' + store.sessionStatus(info);
    state.textContent = info ? stateText(info) + (info.detail ? ' · ' + info.detail : '') : t('peekGone');
  }

  async function load() {
    clearTimeout(self.timer);
    const run = ++self.run;
    let text;
    try {
      text = (await get('sessions/peek', { s: session, lines: 80 }, { timeout: 8000 })).text;
    } catch (e) {
      text = e.status === 404 ? t('peekGone') : e.message;
    }
    if (run !== self.run || !dialog.open) return;
    const atBottom = fresh || output.scrollHeight - output.scrollTop - output.clientHeight < 24;
    if (output.textContent !== text) output.textContent = text;
    if (atBottom) output.scrollTop = output.scrollHeight;
    fresh = false;
    if (!document.hidden) self.timer = setTimeout(load, PEEK_MS);
  }

  const off = store.on('sessions', render);
  const onVisible = () => { if (!document.hidden) load(); };
  document.addEventListener('visibilitychange', onVisible);
  dialog.addEventListener('close', () => {
    clearTimeout(self.timer);
    self.run += 1;
    off();
    document.removeEventListener('visibilitychange', onVisible);
    if (view?.dialog === dialog) view = null;
  });

  view = Object.assign(self, { dialog });
  render();
  openDialog(dialog);
  load();
  if (coarsePointer.matches) dialog.focus();
  else input.focus();
}

const URGENCY = { perms: 0, error: 1 };

// Alt+A: walk through the sessions that are waiting for the user.
export function peekNextWaiting(current, onOpen) {
  const waiting = store.allSessions().filter((s) => store.sessionStatus(s) in URGENCY)
    .sort((a, b) => URGENCY[store.sessionStatus(a)] - URGENCY[store.sessionStatus(b)] || a.name.localeCompare(b.name))
    .map((s) => s.name);
  const from = view?.session || current;
  const next = waiting[(waiting.indexOf(from) + 1) % waiting.length];
  if (!next || (next === from && waiting.length === 1 && view)) {
    toast(t('nothingWaiting'));
    return;
  }
  openPeek(next, { onOpen });
}
