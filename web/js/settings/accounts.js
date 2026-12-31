// The accounts of the AI services: who each agent CLI is signed in as, and the way in and out,
// which is always the CLI's own command in a terminal the user sees (accounts-flow.js).
import { h, icon, iconButton } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import * as store from '../core/store.js';
import { ago } from '../core/format.js';
import { t } from '../i18n/index.js';
import { askDialog, closeThen, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import { serviceMark } from '../ui/service-mark.js';
import { activeAccount, listed, needsSignIn, stateOf } from './accounts-model.js';
import { resumeFlow, startSignIn, startSignOut } from './accounts-flow.js';
import { installSoftware } from './software-install.js';
import { loadSoftware } from './software-state.js';
import { itemOf } from './software-model.js';
import { openSettings } from './surface.js';

const CHIP = { in: 'ok', key: 'ok', saved: 'ok', out: 'warn', unknown: '', absent: '' };

export function openAccounts() {
  if (dialogShowing('accounts-dialog')) return;
  let view = null;
  const busy = new Set();
  const list = h('ul', { class: 'acc-list', 'aria-busy': 'true' }, h('li', { class: 'muted pad', text: t('loading') }));
  const recheck = h('button', { type: 'button', class: 'btn', id: 'acc-recheck', onclick: () => load(true) }, h('span', { text: t('acc_checkAll') }));
  const body = h('div', { class: 'form-body' }, h('p', { class: 'field-hint', text: t('acc_intro') }), list, h('div', { class: 'agent-foot' }, recheck),
    h('p', { class: 'field-hint' }, t('pv_fromAccounts') + ' ', h('button', { type: 'button', class: 'linklike', id: 'acc-providers', text: t('pv_title'), onclick: () => closeThen(dialog, () => openSettings('providers')) })));
  const dialog = createDialog('modal form-dialog', body);
  dialog.id = 'accounts-dialog';
  dialog.prepend(dialogHead(t('acc_title'), dialog, 'accounts-title'));
  dialog.setAttribute('aria-labelledby', 'accounts-title');

  async function load(again, id) {
    recheck.disabled = true;
    if (id) busy.add(id);
    draw();
    try {
      const next = await get('accounts', again ? { refresh: 1, ...(id ? { id } : {}) } : undefined, { timeout: 30000 });
      view = id && view ? { agents: view.agents.map((a) => next.agents.find((b) => b.id === a.id) || a) } : next;
    } catch (e) { fail(e); }
    recheck.disabled = false;
    busy.delete(id);
    draw();
  }

  async function act(path, payload, done) {
    try {
      const res = await post(path, payload);
      await load(false);
      if (done) toast(done);
      return res;
    } catch (e) { fail(e); return null; }
  }
  const leave = async (started) => { if (await started) dialog.close(); };

  async function install(agent) {
    try {
      if (!itemOf(await loadSoftware(), agent.id)) { toast(t('acc_noInstall', { name: agent.name })); return; }
      const how = await installSoftware(agent, 'install');
      if (how === 'terminal' || how === 'signin') dialog.close(); else if (how) load(false);
    } catch (e) { fail(e); }
  }

  async function addAccount(agent) {
    const name = await askDialog({ title: t('acc_addTitle', { name: agent.name }), body: t('acc_addBody'), field: '', okLabel: t('acc_add') });
    if (!name) return;
    const res = await act('accounts/add', { id: agent.id, name });
    const added = res && view.agents.find((a) => a.id === agent.id);
    if (added) await leave(startSignIn(added, res.account));
  }

  async function removeAccount(agent, account) {
    if (await askDialog({ title: t('acc_removeTitle', { name: account.name }), body: t('acc_removeBody'), okLabel: t('remove'), danger: true })) await act('accounts/remove', { id: agent.id, account: account.id });
  }
  async function signOut(agent, account) {
    if (await askDialog({ title: t('acc_signOutOf', { name: agent.name }), body: t('acc_signOutBody', { command: agent.signout }), okLabel: t('acc_signOut') })) await leave(startSignOut(agent, account.id));
  }

  // ---- one card --------------------------------------------------------------------

  const accountName = (a) => (a.id === 'api-key' ? t('acc_key') : a.name || t('acc_default'));

  function actions(agent, account) {
    const state = stateOf(agent, account);
    if (account.id === 'api-key') return [iconButton('trash', t('acc_keyRemove'), () => act('accounts/key/delete', { id: agent.id }), 'danger')];
    const signIn = (primary) => h('button', { type: 'button', class: 'btn' + (primary ? ' primary' : ''), 'data-act': 'signin', text: t('acc_signIn'), onclick: () => leave(startSignIn(agent, account.id)) });
    return [
      state === 'out' ? signIn(account.active) : state === 'unknown' || state === 'saved' ? signIn(false) : null,
      state !== 'out' && agent.signout ? h('button', { type: 'button', class: 'btn', 'data-act': 'signout', text: t('acc_signOut'), onclick: () => signOut(agent, account) }) : null,
      account.id !== 'default' ? iconButton('trash', t('acc_remove', { name: account.name }), () => removeAccount(agent, account), 'danger') : null,
    ];
  }

  function about(agent, account) {
    const state = stateOf(agent, account);
    if (state === 'in') return [account.label || t('acc_noLabel'), account.checkedAt ? t('acc_checked', { ago: ago(account.checkedAt) }) : null].filter(Boolean).join(' · ');
    if (state === 'key') return t('acc_keyEnds', { last4: account.last4 });
    if (state === 'saved') return t('acc_savedNote', { command: agent.signin.inside });
    if (state === 'unknown') return account.by === 'none' ? t('acc_unknownNote', { command: agent.signin.inside || '' }) : t('acc_noAnswer');
    return t('acc_outNote');
  }

  function accountRow(agent, account, several) {
    const state = stateOf(agent, account);
    const text = h('span', { class: 'acc-text' },
      several ? h('span', { class: 'acc-name', text: accountName(account) }) : null,
      h('span', { class: 'acc-about', text: about(agent, account) }));
    const pick = several ? h('input', {
      type: 'radio', name: 'acc-' + agent.id, checked: account.active, 'aria-label': t('acc_use', { name: accountName(account) }),
      onchange: () => act('accounts/use', { id: agent.id, account: account.id }, t('acc_usedNext', { name: accountName(account) })),
    }) : null;
    return h('li', { class: 'acc-account', 'data-account': account.id }, pick ? h('label', { class: 'acc-pick' }, pick, text) : text,
      account.plan ? h('span', { class: 'chip', text: account.plan }) : null,
      several && state !== 'key' ? h('span', { class: ('chip ' + CHIP[state]).trim(), text: t('acc_state_' + state) }) : null,
      h('span', { class: 'acc-actions' }, actions(agent, account)));
  }

  function keyForm(agent) {
    const input = h('input', { type: 'password', class: 'mono', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', 'aria-label': t('acc_keyField', { name: agent.name }), placeholder: agent.apiKey.env });
    const form = h('form', { class: 'acc-key-form' }, input, h('button', { type: 'submit', class: 'btn', text: t('acc_keySave') }));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = input.value.trim();
      input.value = ''; // never kept in the page
      if (key) await act('accounts/key', { id: agent.id, key }, t('acc_keySaved'));
    });
    return h('details', { class: 'acc-key' }, h('summary', { text: t('acc_keyInstead') }),
      h('p', { class: 'note', text: t('acc_keyWarning', { provider: agent.provider }) }),
      form,
      h('p', { class: 'field-hint' }, t('acc_keyStored') + ' ', h('a', { href: agent.apiKey.page, target: '_blank', rel: 'noopener noreferrer', text: t('acc_keyGet') })));
  }

  function card(agent) {
    const state = stateOf(agent);
    const several = agent.accounts.length > 1;
    return h('li', { class: 'acc-card' + (agent.installed ? '' : ' is-absent'), 'data-agent': agent.id, 'aria-busy': busy.has(agent.id) ? 'true' : null },
      h('div', { class: 'acc-head' },
        h('span', { class: 'acc-mark' }, serviceMark(agent.id, agent.name)),
        h('span', { class: 'acc-title' }, h('h3', { text: agent.name }), h('span', { class: 'acc-provider', text: agent.provider })),
        h('span', { class: ('chip ' + CHIP[state]).trim(), text: t('acc_state_' + state) }),
        agent.installed ? iconButton('refresh', t('acc_checkAgain', { name: agent.name }), () => load(true, agent.id))
          : h('button', { type: 'button', class: 'btn', text: t('agentInstall'), 'aria-label': t('agentInstallName', { name: agent.name }), onclick: () => install(agent) })),
      agent.installed ? h('ul', { class: 'acc-accounts' }, agent.accounts.map((a) => accountRow(agent, a, several))) : null,
      agent.flow ? h('button', { type: 'button', class: 'btn acc-resume', onclick: () => { dialog.close(); resumeFlow(agent); } }, icon('terminal'), h('span', { text: t('acc_flowOpen') })) : null,
      agent.installed && (agent.multiple || agent.apiKey) ? h('div', { class: 'acc-more' },
        agent.multiple ? h('button', { type: 'button', class: 'linklike acc-add', text: t('acc_addAnother'), onclick: () => addAccount(agent) }) : null,
        agent.apiKey && !agent.accounts.some((a) => a.id === 'api-key') ? keyForm(agent) : null) : null);
  }

  let waiting = false;
  function draw() {
    if (!view) return;
    // A live update must not take away a key that is being typed.
    if (list.contains(document.activeElement) && document.activeElement.type === 'password' && document.activeElement.value) { waiting = true; return; }
    waiting = false;
    const open = new Set([...list.querySelectorAll('details[open]')].map((d) => d.closest('[data-agent]').dataset.agent));
    list.setAttribute('aria-busy', 'false');
    list.replaceChildren(...listed(view.agents).map(card));
    for (const el of list.querySelectorAll('details')) el.open = open.has(el.closest('[data-agent]').dataset.agent);
  }
  list.addEventListener('focusout', () => { if (waiting) setTimeout(draw, 200); });

  const offs = [subscribe('accounts', () => load(false)), store.on('agents', () => load(false))];
  const off = () => offs.forEach((fn) => fn());
  dialog.addEventListener('close', off);
  openDialog(dialog);
  load(false);
}

// The first-run step of the sidebar: `button` appears when an agent is installed and nobody
// signed in to any. Asked once, and again when an account changes.
export function offerSignIn(button, wanted) {
  let asked = false;
  let needed = false;
  const show = () => { button.hidden = !(needed && wanted()); };
  const ask = async () => {
    asked = true;
    try { needed = needsSignIn((await get('accounts', undefined, { timeout: 30000 })).agents); } catch (e) { needed = false; }
    show();
  };
  subscribe('accounts', (e) => { if (asked && e?.state !== 'running') ask(); });
  store.on('agents', () => { if (asked) ask(); });
  return () => { if (wanted() && !asked) ask(); else show(); };
}
