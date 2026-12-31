// "Install" and "Update": one confirmation that says what is downloaded, from whom and where it
// goes, and then the steps, in the same dialog. ghostdev does it; nobody types a command. Closing
// the dialog does not stop it. Running the command oneself, in a terminal, is the last way out
// (agent-setup.js).
import { append, h, icon } from '../core/dom.js';
import { get } from '../core/api.js';
import { has, t } from '../i18n/index.js';
import { createDialog, openDialog } from '../ui/dialog.js';
import { fail, sayError } from '../ui/toast.js';
import { startSetup } from './agent-setup.js';
import { startSignIn } from './accounts-flow.js';
import { jobView } from './software-job.js';
import { loadSoftware, order, software } from './software-state.js';
import { blockText, consentText, itemOf, jobOf, working } from './software-model.js';

const say = ({ key, vars }) => t(key, vars);

/** Signs in to an agent after its installation: the same terminal as in the accounts. */
export async function signInTo(id) {
  try {
    const account = (await get('accounts', { refresh: 1 }, { timeout: 30000 })).agents.find((a) => a.id === id);
    return account?.signin ? await startSignIn(account) : false;
  } catch (e) { fail(e); return false; }
}

/**
 * Asks, and installs or updates. target: { id, name }. inline: the place that asked shows the
 * steps itself (jobView), so the dialog closes once it began.
 * Resolves 'started' (it was begun here or before), 'signin', 'terminal' (in a terminal, on the
 * user's own), or null when nothing was.
 */
export function installSoftware(target, action = 'install', { method = null, inline = false } = {}) {
  return new Promise((resolve) => {
    let result = null, plan = null, view = null, asked = 0, after = null;
    const verb = action === 'update' ? 'agentSetupUpdateTitle' : 'agentSetupInstallTitle';
    const title = h('h2', { id: 'sw-title', text: t(verb, { name: target.name }) });
    const body = h('div', { class: 'as-body', 'aria-live': 'polite' });
    const actions = h('div', { class: 'ask-actions' });
    const form = h('form', { class: 'ask agent-setup', method: 'dialog' }, title, body, actions);
    const dialog = createDialog('modal small as-dialog sw-dialog', form);
    dialog.id = 'agent-setup-dialog';
    dialog.setAttribute('aria-labelledby', 'sw-title');
    // What opens another dialog or a terminal waits for this one to be gone, and decides the answer.
    dialog.addEventListener('close', async () => { view?.stop(); resolve(after ? await after() : result); });
    const button = (id, text, onclick, cls = '') => h('button', { type: 'button', class: ('btn ' + cls).trim(), id, text, onclick });
    const cancel = () => button('sw-cancel', t('cancel'), () => dialog.close());

    const leave = (then) => { after = then; dialog.close(); };
    const terminal = () => leave(async () => (await startSetup(target, action) ? 'terminal' : null));

    // ---- the steps, in this dialog ----
    function follow() {
      result = 'started';
      if (inline) { dialog.close(); return; }
      setTitle();
      view = jobView(target.id, {
        title: false,
        onClose: () => dialog.close(),
        onSignIn: () => leave(async () => (await signInTo(target.id) ? 'signin' : 'started')),
        onWay: terminal,
        manual: () => manualWay(target.id),
      });
      body.removeAttribute('aria-live');
      body.replaceChildren(view.el);
      actions.replaceChildren(button('sw-background', t('sw_background'), () => dialog.close()));
      const seen = new MutationObserver(() => { actions.hidden = !['queued', 'running'].includes(view.el.dataset.state); setTitle(); });
      seen.observe(view.el, { attributes: true, attributeFilter: ['data-state'] });
      actions.hidden = false;
      view.el.querySelector('[data-act]')?.focus({ preventScroll: true });
    }
    function setTitle() {
      const job = jobOf(software(), target.id);
      if (job) title.textContent = t(working(job) ? { install: 'sw_installing', update: 'sw_updating', rollback: 'sw_goingBack' }[job.action] : job.state === 'failed' ? { install: 'sw_failInstall', update: 'sw_failUpdate', rollback: 'sw_failBack' }[job.action] : 'sw_h_done', { name: target.name });
    }

    async function begin() {
      const go = actions.querySelector('#sw-go');
      go.disabled = true;
      const keep = body.querySelector('#sw-keep');
      try {
        await order('install', { id: target.id, action, method: method || plan.method === 'node' ? method : plan.method, keep: keep && plan.method === 'managed' ? keep.checked : undefined });
        follow();
      } catch (e) {
        go.disabled = false;
        body.querySelector('.form-error')?.remove();
        body.append(h('p', { class: 'form-error', role: 'alert', text: sayError(e) }));
      }
    }

    // ---- the confirmation ----
    async function check(again = false) {
      const mine = ++asked;
      body.replaceChildren(h('p', { class: 'as-wait', role: 'status', text: t('as_checking') }));
      actions.replaceChildren(cancel());
      try {
        const found = await get('software/plan', { id: target.id, action, method: method || undefined, refresh: again ? 1 : undefined }, { timeout: 60000 });
        if (mine !== asked || !dialog.open) return;
        plan = found;
        draw();
      } catch (e) {
        if (mine !== asked || !dialog.open) return;
        body.replaceChildren(h('p', { class: 'form-error', role: 'alert', text: t('as_checkFailed', { error: sayError(e) }) }));
        actions.replaceChildren(cancel(), button('agent-setup-recheck', t('agentCheckAgain'), () => check(true), 'primary'));
      }
    }

    function others() {
      const ways = plan.others.filter((w) => ['managed', 'script', 'own'].includes(w));
      if (!ways.length && !plan.terminal) return null;
      return h('details', { class: 'as-details sw-others', open: plan.blocked.length > 0 }, h('summary', { text: t('sw_otherWays') }), h('div', { class: 'sw-actions' },
        ways.map((w) => h('button', { type: 'button', class: 'btn', 'data-way': w, text: t('sw_way_' + w), onclick: () => { method = w; check(); } })),
        plan.terminal ? h('button', { type: 'button', class: 'btn', id: 'sw-terminal', text: t('sw_way_terminal'), onclick: terminal }) : null));
    }

    function draw() {
      const item = itemOf(software(), target.id);
      const blocked = plan.blocked.length > 0;
      const note = (level, text) => h('li', { class: 'is-' + level }, icon(level === 'block' ? 'blocked' : 'info'), h('span', { text }));
      const notes = [
        ...plan.blocked.map((b) => note('block', say(blockText(b)))),
        ...(plan.warnings || []).map((b) => note('warn', say(blockText(b)))),
        plan.admin ? note('warn', t('sw_admin')) : null,
        plan.node ? note('info', t('sw_withNode', { major: plan.node.major, size: t('sw_size', { mb: plan.node.mb }) })) : null,
        plan.replaces || (plan.method === 'managed' && item?.available && !item.mine) ? note('info', t('sw_replaces', { path: plan.replaces || item.path })) : null,
        plan.unreachable && !blocked ? note('warn', t('sw_unreachable')) : null,
      ].filter(Boolean);
      const keepable = plan.method === 'managed' && software()?.updates;
      body.replaceChildren();
      append(body, [
        blocked ? h('p', { text: t('as_blocked') }) : h('p', { class: 'sw-consent', id: 'sw-consent', text: say(consentText(plan, t, has)) }),
        !blocked && plan.method === 'managed' ? h('p', { class: 'field-hint', text: t(has('sw_why_' + target.id) ? 'sw_why_' + target.id : 'sw_noAdmin') }) : null,
        notes.length ? h('ul', { class: 'as-findings' }, notes) : null,
        plan.method === 'own' && !blocked ? h('pre', { class: 'agent-setup-command mono', tabindex: '0', 'aria-label': t('command'), text: plan.command }) : null,
        keepable && !blocked ? h('label', { class: 'check-row sw-keep' }, h('input', { type: 'checkbox', id: 'sw-keep', checked: item?.available && !item.mine ? true : item ? item.keep : true }),
          h('span', {}, h('span', { text: t('sw_keepIt') }), h('small', { text: t('sw_keepHint') }))) : null,
        others(),
      ]);
      const go = blocked ? button('agent-setup-recheck', t('agentCheckAgain'), () => check(true), 'primary')
        : button('sw-go', t(action === 'update' ? 'agentUpdate' : 'agentInstall'), begin, 'primary');
      actions.replaceChildren(cancel(), blocked ? h('a', { class: 'btn', href: plan.docs, target: '_blank', rel: 'noopener noreferrer', text: t('as_docs') }) : '', go);
      if (!body.contains(document.activeElement)) go.focus({ preventScroll: true });
    }

    form.addEventListener('submit', (e) => e.preventDefault());
    openDialog(dialog);
    // Already on its way, from here or another window: its steps, and nothing to ask.
    (software() ? Promise.resolve() : loadSoftware()).then(() => { if (!dialog.open) return; if (working(jobOf(software(), target.id))) follow(); else check(); });
  });
}

/** Where a program with no terminal way can be had by hand. */
export function manualWay(id) {
  const docs = itemOf(software(), id)?.docs;
  return h('p', { class: 'sw-manual' }, docs ? h('a', { href: docs, target: '_blank', rel: 'noopener noreferrer', text: t('as_docs') }) : null);
}
