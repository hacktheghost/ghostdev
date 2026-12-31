// What the center shows when a view has no terminals: empty, creating, failed, archived.
import { h, icon, setClass } from '../core/dom.js';
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { isOwner } from '../core/role.js';
import { createArt } from '../fx/art.js';
import { createMiniGhost } from '../fx/mini-ghost.js';

export const CREATE_STEPS = ['fetch', 'worktree', 'include', 'setup', 'agent'];

// The backend reports a step code; "queued" means nothing has started yet.
export const stepText = (step) => (step === 'queued' || CREATE_STEPS.includes(step) ? t('step_' + step) : step || t('creating'));

export function stepsFor(ws) {
  if (ws.kind && ws.kind !== 'worktree') return ['agent'];
  const setup = store.project(ws.projectId)?.setup;
  return CREATE_STEPS.filter((s) => s !== 'setup' || setup || ws.step === 'setup');
}

function stepList(ws) {
  const steps = stepsFor(ws);
  const at = steps.indexOf(ws.step);
  if (ws.step && ws.step !== 'queued' && at < 0) return h('p', { class: 'muted', text: stepText(ws.step) });
  return h('ol', { class: 'steps' }, steps.map((step, i) => h('li', {
    class: i < at ? 'done' : i === at ? 'now' : '',
    'aria-current': i === at ? 'step' : null,
  }, h('span', { class: 'step-mark' }, i < at ? icon('check') : null), h('span', { text: t('step_' + step) }))));
}

const block = (title, body, actions, artId = null) => h('div', { class: 'state-card' },
  artId ? createArt(artId) : null,
  h('h1', { text: title }),
  body,
  actions?.length ? h('div', { class: 'state-actions' }, actions) : null);
const button = (text, onclick, extra = '', ic = null) => h('button', { type: 'button', class: ('btn ' + extra).trim(), onclick }, ic ? icon(ic) : null, h('span', { text }));
const line = (text) => h('p', { class: 'muted', text });

function branchLine(ws) {
  if (!ws.branch) return null;
  return h('p', { class: 'state-branch' }, icon('branch'), h('code', { text: ws.branch }), ws.base ? h('span', { class: 'muted', text: t('fromBase', { base: ws.base }) }) : null);
}

function content(model, api) {
  const { key, ws, closed, loaded } = model;
  if (key === 'sessions' && !isOwner()) return block(t('pp_nothingShared'), line(t('pp_nothingSharedHint')), []);
  if (key === 'sessions') {
    // With nothing open this is the home screen: the way into workspaces comes first.
    const start = !store.data.supported ? null : store.projects().length
      ? button(t('newWorkspace'), () => api.newWorkspace(), 'primary', 'plus')
      : button(t('addProject'), () => api.addProject(), 'primary', 'folder-plus');
    return block(t('noTabs'), line(t('noTabsHint')), [
      start,
      store.data.supported && !store.projects().length ? button(t('su_open'), () => api.setup()) : null,
      button(t('newTab'), () => api.newTab(), start ? '' : 'primary'),
      button(t('allSessions'), () => api.allSessions()),
    ].filter(Boolean), store.data.supported && !store.projects().length ? 'no-workspaces' : 'no-sessions');
  }
  if (!ws) return loaded ? null : h('div', { class: 'state-loading fx-loading-row' }, createMiniGhost({ state: 'loading', size: 20 }), h('span', { text: t('loading') }));
  if (ws.status === 'creating') {
    return block(ws.name, [branchLine(ws), stepList(ws)], []);
  }
  if (ws.status === 'error') {
    return block(t('createFailed', { name: ws.name }), [
      branchLine(ws),
      h('pre', { class: 'state-error', tabindex: '0', text: ws.error || t('unknownError') }),
    ], [
      button(t('retry'), () => api.retry(ws.id), 'primary', 'refresh'),
      button(t('deleteWorkspaceShort'), () => api.remove(ws.id), '', 'trash'),
    ], 'create-failed');
  }
  if (ws.status === 'archived') {
    return block(t('archivedTitle', { name: ws.name }), [branchLine(ws), line(t(ws.kind === 'worktree' ? 'archivedHint' : 'archivedHintDir'))], [
      button(t('restore'), () => api.restore(ws.id), 'primary', 'restore'),
      button(t('deleteWorkspaceShort'), () => api.remove(ws.id), '', 'trash'),
    ], 'archived');
  }
  const newButton = button(t('newTerminal'), () => api.newTab(undefined, newButton), 'primary', 'plus');
  newButton.setAttribute('aria-haspopup', 'menu');
  return block(t('noTerminals'), [branchLine(ws), line(t(closed ? 'noTerminalsClosed' : 'noTerminalsHint'))], [
    newButton,
    closed ? button(t(closed === 1 ? 'reopenOne' : 'reopenAll', { n: closed }), () => api.reopenAll(ws.id)) : null,
  ].filter(Boolean), 'no-terminals');
}

function banner(ws) {
  if (ws.status === 'creating') return { cls: 'creating', nodes: [h('span', { class: 'dot st-busy' }), h('span', { text: t('creatingStep', { step: stepText(ws.step) }) })] };
  if (ws.status === 'error') return { cls: 'error', nodes: [h('span', { class: 'dot st-error' }), h('span', { class: 'banner-text', text: ws.error || t('unknownError') })] };
  if (ws.status === 'archived') return { cls: 'archived', nodes: [h('span', { class: 'banner-text', text: t('archivedTitle', { name: ws.name }) })] };
  return null;
}

export function createStates(stateEl, bannerEl, api) {
  let stateKey = '';
  let bannerKey = '';
  return function render(model) {
    const { key, ws, tabCount, closed, loaded } = model;
    // Only rebuild on a change, so focus and selection survive live updates.
    const home = key === 'sessions' ? [store.data.supported, store.projects().length > 0] : null;
    const sig = tabCount ? '' : JSON.stringify([key, home, ws?.status, ws?.step, ws?.error, ws?.name, ws?.branch, ws?.base, ws?.kind, closed, loaded, document.documentElement.lang]);
    if (sig !== stateKey) {
      stateKey = sig;
      const node = tabCount ? null : content(model, api);
      stateEl.replaceChildren(...(node ? [node] : []));
      stateEl.hidden = !node;
      // A workspace that cannot take terminals yet (or any more) has no use for a tab strip.
      const full = !!node && !!ws && ws.status !== 'ready';
      stateEl.classList.toggle('full', full);
      document.body.classList.toggle('no-terminals', full);
      if (stateEl.previousElementSibling) stateEl.previousElementSibling.inert = full;
    }
    const info = tabCount && ws ? banner(ws) : null;
    const bsig = info ? JSON.stringify([ws.id, ws.status, ws.name, ws.step, ws.error, document.documentElement.lang]) : '';
    if (bsig === bannerKey) return;
    bannerKey = bsig;
    bannerEl.hidden = !info;
    if (info) {
      setClass(bannerEl, 'view-banner ' + info.cls);
      const actions = ws.status === 'error' ? [
        button(t('retry'), () => api.retry(ws.id)),
        button(t('deleteWorkspaceShort'), () => api.remove(ws.id)),
      ] : ws.status === 'archived' ? [button(t('restore'), () => api.restore(ws.id))] : [];
      bannerEl.replaceChildren(...info.nodes, h('span', { class: 'spacer' }), ...actions);
    }
  };
}
