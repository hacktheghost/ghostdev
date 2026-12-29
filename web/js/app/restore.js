// Agent sessions that died with the machine (a reboot): a notice offers to start them again.
// The server lists them (GET sessions/restore) when GHOSTDEV_RESTORE_SESSIONS is "ask".
import { $, h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { t } from '../i18n/index.js';
import { fail, toast } from '../ui/toast.js';

const SHOWN = 3; // workspace names said before "and N more"
let pending = [];
let busy = false;

/** What the notice says about these lost sessions: { title, detail }. */
export function restoreText(list, say = t) {
  const names = [...new Set(list.map((p) => p.workspace))];
  const more = names.length - SHOWN;
  const shown = names.slice(0, SHOWN).join(', ');
  return {
    title: list.length === 1 ? say('restoreLostOne') : say('restoreLostMany', { n: list.length }),
    detail: more > 0 ? say('restoreLostMore', { names: shown, n: more }) : shown,
  };
}

function render() {
  const box = $('restore-notice');
  if (!box) return;
  if (!pending.length) {
    if (box.matches(':popover-open')) box.hidePopover();
    box.replaceChildren();
    return;
  }
  const { title, detail } = restoreText(pending);
  box.replaceChildren(
    h('p', { class: 'restore-text' }, h('strong', { text: title }), h('span', { text: detail })),
    h('span', { class: 'restore-actions' },
      h('button', { type: 'button', class: 'btn', text: t('dismiss'), disabled: busy, onclick: () => act('sessions/restore/dismiss') }),
      h('button', { type: 'button', class: 'btn primary', text: t('restoreSessions'), disabled: busy, onclick: () => act('sessions/restore') })));
  if (!box.matches(':popover-open')) box.showPopover();
}

function set(list) {
  pending = Array.isArray(list) ? list : [];
  render();
}

async function act(path) {
  if (busy) return;
  busy = true;
  render();
  try {
    const result = await post(path, {});
    busy = false;
    set(result.pending);
    if (result.restored?.length) toast(t('restoreDone', { n: result.restored.length }));
    if (result.failed?.length) toast(t('restoreFailed', { n: result.failed.length }), 'error');
  } catch (err) {
    busy = false;
    render();
    fail(err);
  }
}

// An older server has no such route: then there is simply nothing to offer.
const load = () => get('sessions/restore', null, { timeout: 8000 }).then((state) => set(state.pending), () => {});

export function init() {
  subscribe('restore', (state) => set(state?.pending));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  load();
}

export const relabel = render;
