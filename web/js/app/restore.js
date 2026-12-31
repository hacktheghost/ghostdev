// The notice about sessions that ended with the machine (a reboot) or with what held them: it
// offers to start all of them again. Each one also has its place in the workbench and in the
// sidebar (sessions/stopped.js). Agents that sleep are nothing to be told about here.
import { $, h } from '../core/dom.js';
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { forgetSessions, resumeSessions, working } from '../sessions/stopped.js';

const SHOWN = 3; // workspace names said before "and N more"

/** What the notice says about these lost sessions: { title, detail }. */
export function restoreText(list, say = t) {
  const names = [...new Set(list.map((p) => p.workspace || say('restoreLoose')))];
  const more = names.length - SHOWN;
  const shown = names.slice(0, SHOWN).join(', ');
  return {
    title: list.length === 1 ? say('restoreLostOne') : say('restoreLostMany', { n: list.length }),
    detail: more > 0 ? say('restoreLostMore', { names: shown, n: more }) : shown,
  };
}

let painted = '';
let hidden = ''; // the sessions the user closed the notice about: they stay in their tabs
const keyOf = (list) => list.map((p) => p.session).sort().join(' ');

function render() {
  const box = $('restore-notice');
  if (!box) return;
  const list = store.allLost().filter((p) => p.reason !== 'sleep');
  const now = JSON.stringify([keyOf(list) === hidden ? [] : list, working(), document.documentElement.lang]);
  if (now === painted) return; // the list of sessions changes often: the buttons stay
  painted = now;
  if (!list.length || keyOf(list) === hidden) {
    if (box.matches(':popover-open')) box.hidePopover();
    box.replaceChildren();
    return;
  }
  const names = list.map((p) => p.session);
  const { title, detail } = restoreText(list);
  const button = (text, run, cls = '') => h('button', { type: 'button', class: ('btn ' + cls).trim(), text, disabled: working(), onclick: () => { run(); render(); } });
  box.replaceChildren(
    h('p', { class: 'restore-text' }, h('strong', { text: title }), h('span', { text: detail })),
    h('span', { class: 'restore-actions' },
      button(t('restoreLater'), () => { hidden = keyOf(list); }),
      button(t('stoppedForget'), () => forgetSessions(names).then(render)),
      button(t('stoppedResumeAll'), () => resumeSessions(names).then(render), 'primary')));
  if (!box.matches(':popover-open')) box.showPopover();
}

export function init() {
  store.on('sessions', render);
  render();
}

export const relabel = render;
