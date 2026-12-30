// Settings > People: who else may sign in, with which role and to which projects. For the owner
// (js/core/role.js); the server refuses everybody else. Limits of each role: docs/sharing.md.
import { h, icon } from '../core/dom.js';
import { get, post } from '../core/api.js';
import * as store from '../core/store.js';
import { isOwner, myRole } from '../core/role.js';
import { lang, onLang, t } from '../i18n/index.js';
import { askDialog, createDialog, openDialog } from '../ui/dialog.js';
import { copyWithToast } from '../ui/clipboard.js';
import { fail, failTexts, toast } from '../ui/toast.js';
import { machineOf } from '../machines/ids.js';
import { registerSection } from './surface.js';

const CODES = { 'people.taken': 'pp_e_taken', 'people.user': 'pp_e_user', 'people.projects': 'pp_e_projects', 'people.notShareable': 'pp_e_notShareable', 'people.badInvite': 'pp_e_badInvite', 'people.password': 'pp_e_password', 'auth.notShared': 'pp_notShared' };
failTexts.push((err) => {
  const code = err?.data?.code;
  if (code === 'auth.role') return t('pp_refused', { role: roleName(myRole()) });
  return CODES[code] ? t(CODES[code], err.data.params || {}) : null;
});

export const roleName = (role) => t('pp_' + role);
const date = (at) => new Date(at).toLocaleString(lang(), { dateStyle: 'medium', timeStyle: 'short' });
const button = (key, onclick, extra = '') => h('button', { type: 'button', class: ('btn ' + extra).trim(), text: t(key), onclick });

let box = null;
let data = null;
let entries = null; // the list of actions, once asked for

// Projects of this server only: another machine has people of its own.
const projects = () => store.allProjects().filter((p) => !machineOf(p.id));
const projectNames = (ids) => ids.map((id) => store.project(id)?.name || id).join(', ') || t('pp_nothingYet');
const byProxy = () => data?.mode === 'proxy';

// The role and the projects, for an invitation and for a change. What an editor can really do
// is said here, and has to be agreed to.
function roleFields({ role = 'viewer', chosen = [] } = {}) {
  const uid = Math.random().toString(36).slice(2, 8);
  const select = h('select', { id: 'pp-role-' + uid, class: 'pp-role' }, ['viewer', 'editor'].map((value) => h('option', { value, text: roleName(value) })));
  select.value = role;
  const hint = h('p', { class: 'field-hint', text: t('pp_viewerHint') });
  const agree = h('input', { type: 'checkbox', class: 'pp-agree' });
  const warning = h('div', { class: 'note warn pp-warning', role: 'note' }, h('p', { text: t('pp_editorWarning') }), h('label', { class: 'pp-check' }, agree, h('span', { text: t('pp_editorOk') })));
  const boxes = projects().map((p) => h('input', { type: 'checkbox', value: p.id, checked: chosen.includes(p.id) }));
  const list = h('fieldset', { class: 'pp-projects' }, h('legend', { class: 'field-label', text: t('pp_projects') }),
    boxes.map((input) => h('label', { class: 'pp-check' }, input, h('span', { text: store.project(input.value)?.name || input.value }))));
  const listeners = [];
  const sync = () => { hint.hidden = select.value !== 'viewer'; warning.hidden = select.value !== 'editor'; listeners.forEach((fn) => fn()); };
  select.addEventListener('change', () => { agree.checked = false; sync(); });
  agree.addEventListener('change', sync);
  sync();
  return {
    nodes: [h('div', { class: 'field-block' }, h('label', { class: 'field-label', for: select.id, text: t('pp_role') }), select), hint, warning, list],
    value: () => ({ role: select.value, projects: boxes.filter((b) => b.checked).map((b) => b.value) }),
    agreed: () => select.value !== 'editor' || agree.checked,
    onChange: (fn) => { listeners.push(fn); fn(); },
  };
}

function formDialog(title, nodes, okKey, submit, fields) {
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const ok = h('button', { type: 'submit', class: 'btn primary', text: t(okKey) });
  const form = h('form', { class: 'ask pp-form' }, h('h2', { text: title }), nodes, error,
    h('div', { class: 'ask-actions' }, button('cancel', () => dialog.close()), ok));
  const dialog = createDialog('modal small', form);
  dialog.setAttribute('aria-label', title);
  dialog.dataset.sticky = '1'; // a click beside it does not lose what was filled in
  openDialog(dialog);
  fields.onChange(() => { ok.disabled = !fields.agreed(); });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.hidden = true;
    ok.disabled = true;
    try { await submit(); dialog.close(); } catch (err) {
      error.textContent = failTexts.reduce((found, say) => found || say(err), null) || err.error || String(err);
      error.hidden = false;
    }
    ok.disabled = !fields.agreed();
  });
  return dialog;
}

// With a proxy that signs people in there is no link: they are added by the name it has for them.
function addDialog() {
  const user = h('input', { type: 'text', id: 'pp-user', required: true, maxlength: '64', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-describedby': 'pp-user-hint' });
  const fields = roleFields();
  formDialog(t('pp_add'), [
    h('div', { class: 'field-block' }, h('label', { class: 'field-label', for: 'pp-user', text: t('pp_user') }), user, h('p', { class: 'field-hint', id: 'pp-user-hint', text: t('pp_addHint') })),
    ...fields.nodes,
  ], 'pp_addOk', async () => { await post('people/add', { user: user.value.trim(), ...fields.value() }); load(); }, fields);
  user.focus();
}

async function resetPassword(person) {
  if (!await askDialog({ title: t('pp_resetTitle', { user: person.user }), body: t('pp_resetBody', { user: person.user }), okLabel: t('pp_reset'), danger: true })) return;
  try { const { invite, token } = await post('people/reset', { id: person.id, hours: 24 }); showLink(invite, token); } catch (e) { fail(e); }
  load();
}

function inviteDialog() {
  const user = h('input', { type: 'text', id: 'pp-user', required: true, maxlength: '64', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const hours = h('select', { id: 'pp-hours' }, [[24, t('pp_hours', { n: 24 })], [72, t('pp_days', { n: 3 })], [168, t('pp_days', { n: 7 })]].map(([value, text]) => h('option', { value: String(value), text })));
  hours.value = '72';
  const fields = roleFields();
  formDialog(t('pp_invite'), [
    h('div', { class: 'field-block' }, h('label', { class: 'field-label', for: 'pp-user', text: t('pp_user') }), user),
    ...fields.nodes,
    h('div', { class: 'field-block' }, h('label', { class: 'field-label', for: 'pp-hours', text: t('pp_lasts') }), hours),
  ], 'pp_create', async () => {
    const { invite, token } = await post('people/invite', { user: user.value.trim(), hours: Number(hours.value), ...fields.value() });
    showLink(invite, token);
    load();
  }, fields);
  user.focus();
}

// After "#": a browser does not send that part to any server, so it is in no log.
function showLink(invite, token) {
  const title = t(invite.reset ? 'pp_resetLink' : 'pp_link');
  const link = new URL('.', location.href).href + '#invite=' + token;
  const field = h('input', { type: 'text', id: 'pp-link', readonly: true, value: link, 'aria-label': title, onfocus: () => field.select() });
  const dialog = createDialog('modal small', h('div', { class: 'ask pp-form' }, h('h2', { text: title }),
    h('p', { text: t('pp_linkReady', { user: invite.user, until: date(invite.expires) }) }), field,
    h('div', { class: 'ask-actions' }, button('close', () => dialog.close()), button('copy', () => copyWithToast(link), 'primary'))));
  dialog.setAttribute('aria-label', title);
  dialog.dataset.sticky = '1'; // the link is shown only here
  openDialog(dialog);
  field.focus();
}

function changeDialog(person) {
  const fields = roleFields({ role: person.role, chosen: person.projects });
  formDialog(t('pp_changeTitle', { user: person.user }), [...fields.nodes, byProxy() ? null : h('p', { class: 'field-hint', text: t('pp_changeHint') })], 'pp_save', async () => {
    await post('people/update', { id: person.id, ...fields.value() });
    load();
  }, fields);
}

async function removePerson(person) {
  if (!await askDialog({ title: t('pp_removeTitle', { user: person.user }), body: t('pp_removeBody'), okLabel: t('pp_remove'), danger: true })) return;
  await act('people/remove', person.id);
}
async function act(path, id, done) {
  try { await post(path, { id }); if (done) toast(done); } catch (e) { fail(e); }
  load();
}

const row = (user, role, sub, ...actions) => h('li', { class: 'pp-row', 'data-user': user },
  h('div', { class: 'pp-who' }, h('strong', { text: user }), h('span', { class: 'chip', text: roleName(role) }), h('span', { class: 'field-hint', text: sub })),
  h('div', { class: 'pp-actions' }, actions));

function render() {
  if (!box) return;
  if (!data) { box.replaceChildren(h('p', { class: 'muted', text: t('loading') })); return; }
  if (!data.enabled) { box.replaceChildren(h('p', { class: 'field-hint', text: t('pp_intro') }), h('p', { class: 'note', text: t('pp_off') })); return; }
  const invite = byProxy() ? button('pp_add', addDialog, 'primary') : button('pp_invite', inviteDialog, 'primary');
  // Somebody who has to choose another password has one row, not two.
  const pending = (p) => data.invites.find((i) => i.person === p.id);
  const about = (p) => (pending(p) ? t('pp_resetPending', { until: date(pending(p).expires) }) : !byProxy() && !p.hasPassword ? t('pp_noPassword') : t(p.sessions ? 'pp_signedIn' : 'pp_signedOut'));
  invite.id = 'pp-invite';
  invite.disabled = !projects().length;
  box.replaceChildren(
    h('p', { class: 'field-hint', text: t(byProxy() ? 'pp_introProxy' : 'pp_intro') }),
    ...(data.arrivals === 'viewer' ? [h('p', { class: 'field-hint', text: t('pp_arrivals') })] : []),
    h('ul', { class: 'pp-list' },
      data.owner ? row(data.owner.user, 'owner', t('pp_everything')) : null,
      data.people.map((p) => row(p.user, p.role, [projectNames(p.projects), about(p)].join(' · '),
        button('pp_change', () => changeDialog(p)),
        byProxy() ? null : button('pp_reset', () => resetPassword(p)),
        pending(p) ? button('pp_cancelReset', () => act('people/remove', pending(p).id)) : null,
        p.sessions && !byProxy() ? button('pp_signOut', () => act('people/signout', p.id, t('pp_signOutDone', { user: p.user }))) : null,
        button('pp_remove', () => removePerson(p), 'danger'))),
      data.invites.filter((i) => !i.reset).map((i) => row(i.user, i.role, [projectNames(i.projects), t('pp_invited', { until: date(i.expires) })].join(' · '),
        button('pp_cancelInvite', () => act('people/remove', i.id))))),
    ...(projects().length ? [] : [h('p', { class: 'field-hint', text: t('pp_noProjects') })]),
    h('div', {}, invite),
    h('div', { class: 'pp-audit' }, h('h4', { text: t('pp_audit') }), h('p', { class: 'field-hint', text: t('pp_auditHint') }),
      entries ? auditList() : button('pp_auditShow', loadAudit)));
}

function auditList() {
  if (!entries.length) return h('p', { class: 'muted', text: t('pp_auditEmpty') });
  return h('ol', { class: 'pp-audit-list', tabindex: '0', 'aria-label': t('pp_audit') }, entries.map(({ at, user, role, action, status, ...about }) => h('li', { class: status >= 400 ? 'is-refused' : '' },
    h('time', { text: date(at) }), h('strong', { text: user }), h('code', { text: action.replace(/^[A-Z]+ \//, '') }),
    h('span', { class: 'muted', text: [status >= 400 ? String(status) : '', about.project || about.projectId ? projectNames([about.project || about.projectId]) : '', about.path || about.name || about.s || about.user || ''].filter(Boolean).join(' · ') }))));
}

async function load() {
  try { data = await get('people'); if (entries) entries = await get('people/audit', { limit: 200 }); } catch (e) { fail(e); return; }
  render();
}
async function loadAudit() {
  try { entries = await get('people/audit', { limit: 200 }); } catch (e) { fail(e); return; }
  render();
}

export function init() {
  if (!isOwner()) return;
  registerSection({ id: 'people', title: 'pp_title', icon: 'shield', order: 105, build: (body) => { box = h('div', { class: 'pp', 'data-names': 'people share invite personas compartir invitar pessoas convidar personnes partager' }); body.append(box); }, shown: () => { render(); load(); } });
  onLang(render);
}
