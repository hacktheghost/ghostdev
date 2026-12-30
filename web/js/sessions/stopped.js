// Sessions that are not running and can be started again: those a restart of the machine ended,
// and agents put to sleep (GET sessions/restore, store.lost). Their tabs stay where they were
// and say so; the notice (app/restore.js) and the sidebar offer the same.
import { h, icon } from '../core/dom.js';
import { post } from '../core/api.js';
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { fail, toast } from '../ui/toast.js';
import * as wb from '../workbench/index.js';

let busy = 0;
const views = new Set();
const repaint = () => { for (const paint of views) paint(); };
export const working = () => busy > 0;

const HOW = { conversation: 'stoppedConversation', latest: 'stoppedLatest', new: 'stoppedNew', shell: 'stoppedShell' };
/** Why it is not running, and what starting it again does: { title, detail }. */
export function stoppedText(entry, say = t) {
  return {
    title: say(entry.reason === 'sleep' ? 'stoppedAsleep' : 'stoppedRestart'),
    detail: say(HOW[entry.how] || 'stoppedNew', { agent: entry.agentName, folder: entry.cwd || say('stoppedItsFolder') }),
  };
}
export const stoppedNote = (list) => (list.length ? t(list.every((p) => p.reason === 'sleep') ? 'stoppedAsleep' : 'stoppedRestart') : '');

async function ask(path, sessions, done) {
  busy++;
  repaint();
  try {
    done(await post(path, sessions ? { sessions } : {}, { timeout: 60000 }));
  } catch (e) {
    fail(e);
  }
  busy--;
  repaint();
}

/** Starts them again: all, or those named. Their tabs become the new sessions' (index.js). */
export const resumeSessions = (sessions) => ask('sessions/restore', sessions, (result) => {
  for (const r of result.restored) {
    store.addPendingSession({ name: r.session, workspaceId: r.workspaceId, agent: r.agent, was: [r.was], state: r.agent === 'shell' ? 'shell' : 'busy' });
  }
  store.setLost(result.pending);
  if (result.restored.length > 1) toast(t('restoreDone', { n: result.restored.length }));
  if (result.failed.length) toast(t('restoreFailed', { n: result.failed.length }), 'error');
});

/** Forgets them: their tabs go. What an agent keeps of its conversations is not touched. */
export const forgetSessions = (sessions) => ask('sessions/restore/dismiss', sessions, (result) => {
  const kept = new Set(result.pending.map((p) => p.session));
  const dropped = sessions.filter((name) => !kept.has(name));
  store.setLost(result.pending, dropped);
  for (const name of dropped) wb.closeSession(name);
});

/** What a tab shows in place of its terminal. */
export function stoppedView(el, session) {
  const box = h('div', { class: 'stopped-view' });
  let key = '';
  function paint() {
    const entry = store.lost(session);
    if (!entry) return;
    const others = store.allLost().length > 1;
    const now = JSON.stringify([entry, others, busy > 0, document.documentElement.lang]);
    if (now === key) return;
    key = now;
    const held = box.contains(document.activeElement) ? document.activeElement.dataset.act : null;
    const { title, detail } = stoppedText(entry);
    const button = (act, label, run, cls = '', mark = null) => h('button', { type: 'button', class: ('btn ' + cls).trim(), 'data-act': act, disabled: busy > 0, onclick: run }, mark && icon(mark), h('span', { text: label }));
    box.replaceChildren(h('div', { class: 'state-card' },
      h('h1', { text: title }),
      h('p', { class: 'muted', text: detail }),
      h('div', { class: 'state-actions' },
        button('resume', t('stoppedResume'), () => resumeSessions([session]), 'primary', 'restore'),
        others && button('all', t('stoppedResumeAll'), () => resumeSessions()),
        button('forget', t('stoppedForget'), () => forgetSessions([session])))));
    if (held) box.querySelector(`[data-act="${held}"]`)?.focus({ preventScroll: true });
  }
  el.append(box);
  views.add(paint);
  const off = store.on('sessions', paint);
  paint();
  return {
    focus: () => box.querySelector('[data-act="resume"]')?.focus({ preventScroll: true }),
    destroy: () => { views.delete(paint); off(); },
  };
}
export const relabelStopped = repaint;
