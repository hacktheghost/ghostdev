// Settings, Machines: the other ghostdev servers used from here, and who may use this one.
// Guide: docs/machines.md.
import { h, iconButton } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { ago } from '../core/format.js';
import { onLang, t } from '../i18n/index.js';
import { askDialog, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { actionRow, addToSection } from '../settings/surface.js';
import { copyWithToast } from '../ui/clipboard.js';
import { fail, failTexts, toast } from '../ui/toast.js';
import { leftText } from '../settings/relay.js';
import { openNewWorkspace } from '../workspaces/new-dialog.js';
import { openAddProject } from '../workspaces/projects.js';
import { sshText } from './model.js';
import { sshForm } from './ssh.js';
import { byId, current, load, machineMark, machines, onMachines, stateText } from './index.js';

const textOf = (e) => failTexts.reduce((found, say) => found || say(e), null) || e.message;

async function renameMachine(m) {
  const name = await askDialog({ title: t('rename'), field: m.name, okLabel: t('rename') });
  if (name && name.trim() && name !== m.name) await post('machines/update', { id: m.id, name });
}
async function removeMachine(m) {
  if (!await askDialog({ title: t('mc_removeTitle', { name: m.name }), body: t('mc_removeBody'), okLabel: t('mc_remove'), danger: true })) return;
  const { told } = await post('machines/remove', { id: m.id }, { timeout: 15000 });
  if (!told) toast(t(m.via === 'ssh' ? 'mc_sshNotTold' : 'mc_notTold', { name: m.name }), 'error');
}
const act = (fn) => () => fn().then(load, (e) => { fail(e); load(); });
const retry = (m) => post('machines/retry', { id: m.id });

/** The menu of a machine's row in the sidebar. */
export function machineMenu(id, at) {
  const m = byId(id);
  if (!m) return;
  const online = m.state === 'online';
  openMenu([
    online && { label: t('newWorkspace'), icon: 'plus', action: () => openNewWorkspace({ machine: id }) },
    online && { label: t('addProject'), icon: 'folder-plus', action: () => openAddProject({ machine: id, onAdded: (p) => openNewWorkspace({ projectId: p.id }) }) },
    !online && { label: t('mc_retry'), icon: 'refresh', action: act(() => retry(m)) },
    '-',
    { label: t('rename'), icon: 'rename', action: act(() => renameMachine(m)) },
    { label: t('mc_manage'), icon: 'desktop', action: () => openMachines() },
  ].filter(Boolean), at);
}

// With a code of the other machine, or by its SSH address.
function addForm(options) {
  const ways = [['code', 'mc_byCode', codeForm(options)], ['ssh', 'mc_bySsh', sshForm({ ...options, textOf })]];
  const buttons = ways.map(([way, label]) => h('button', { type: 'button', class: 'btn', id: 'mc-way-' + way, text: t(label), onclick: () => choose(way) }));
  let now = ways[0][2];
  function choose(way, focus = true) {
    ways.forEach(([name, , form], i) => { form.el.hidden = name !== way; buttons[i].setAttribute('aria-pressed', String(name === way)); if (name === way) now = form; });
    if (focus) now.focus();
  }
  choose('code', false);
  return { el: h('div', { class: 'mc-add' }, h('div', { class: 'mc-ways', role: 'group', 'aria-label': t('mc_add') }, buttons), ways.map(([, , form]) => form.el)),
    focus: () => now.focus(), stop: () => ways[1][2].stop() };
}

function codeForm({ done, cancel }) {
  const address = h('input', { type: 'text', id: 'mc-address', class: 'mono', inputmode: 'url', placeholder: 'https://dev.example.com', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  const code = h('input', { type: 'text', id: 'mc-code', class: 'mono', placeholder: 'gd-…', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  const name = h('input', { type: 'text', id: 'mc-name', maxlength: '40', autocomplete: 'off', spellcheck: 'false' });
  const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', id: 'mc-submit', text: t('mc_connect') });
  const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint && h('span', { class: 'field-hint', text: hint }));
  const form = h('form', { class: 'mc-form', novalidate: true },
    h('p', { class: 'field-hint', text: t('mc_addHow') }),
    field(t('mc_address'), address), field(t('mc_code'), code), field(t('mc_nameOptional'), name), alert,
    h('div', { class: 'mc-actions' }, h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: cancel }), submit));
  // The other machine shows both in one line, and that is what gets pasted.
  address.addEventListener('input', () => {
    const at = address.value.indexOf('#');
    if (at < 0) return;
    code.value = address.value.slice(at + 1);
    address.value = address.value.slice(0, at);
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    alert.hidden = true;
    submit.disabled = true;
    const body = { address: address.value, code: code.value, name: name.value };
    try {
      let added;
      try { added = await post('machines/add', body, { timeout: 20000 }); } catch (error) {
        if (error.code !== 'machine.insecure') throw error;
        if (!await askDialog({ title: t('mc_plainTitle'), body: t('mc_plainBody', { address: error.params.address }), okLabel: t('mc_plainOk'), danger: true })) return;
        added = await post('machines/add', { ...body, insecure: true }, { timeout: 20000 });
      }
      toast(t('mc_added', { name: added.name }));
      done();
    } catch (error) {
      alert.textContent = textOf(error);
      alert.hidden = false;
    } finally { submit.disabled = false; }
  });
  return { el: form, focus: () => address.focus() };
}

export function openMachines({ add = false } = {}) {
  if (dialogShowing('machines-dialog')) return;
  const body = h('div', { class: 'form-body mc-body' });
  const dialog = createDialog('modal form-dialog', body);
  dialog.id = 'machines-dialog';
  dialog.prepend(dialogHead(t('mc_title'), dialog, 'mc-title'));
  dialog.setAttribute('aria-labelledby', 'mc-title');

  const used = h('section', {}), allowed = h('section', {});
  body.append(h('p', { text: t('mc_intro') }), used, allowed);
  const left = h('p', { class: 'field-hint mc-left', role: 'timer' });
  let form = null, code = null, drawnUsed = '', drawnAllowed = '';

  const showForm = (on) => {
    form?.stop();
    form = on ? addForm({ done: () => { showForm(false); load(); }, cancel: () => showForm(false) }) : null;
    drawnUsed = '';
    render();
    if (form) form.focus(); else used.querySelector('#mc-add')?.focus();
  };

  const row = (m, remote) => h('li', { class: 'mc-row' }, machineMark(m),
    h('div', { class: 'mc-text' }, h('strong', { text: m.name }),
      h('span', { class: `mc-state is-${m.state}`, 'data-state': m.state, text: stateText(m) }),
      m.state === 'attention' ? h('span', { class: 'field-hint', text: sshText(m.reason, { name: m.name, version: m.detail || '?' }) }) : null,
      m.state === 'attention' && m.detail ? h('span', { class: 'field-hint mono', text: m.detail }) : null,
      h('span', { class: 'field-hint', text: [m.address, m.version && 'ghostdev ' + m.version].filter(Boolean).join(' · ') })),
    h('div', { class: 'mc-buttons' },
      m.state === 'online' ? null : iconButton('refresh', `${t('mc_retry')}: ${m.name}`, act(() => retry(m))),
      remote ? null : iconButton('rename', `${t('rename')}: ${m.name}`, act(() => renameMachine(m))),
      remote ? null : iconButton('trash', `${t('mc_remove')}: ${m.name}`, act(() => removeMachine(m)), 'danger')));

  function renderUsed(view) {
    const list = machines();
    // Drawn again only when something changed: news must not take the focus or what was typed.
    const now = JSON.stringify([list, view.remote]);
    if (now === drawnUsed) return;
    drawnUsed = now;
    used.replaceChildren(...[
      h('h3', { text: t('mc_used') }),
      list.length ? h('ul', { class: 'mc-list' }, list.map((m) => row(m, view.remote))) : h('p', { class: 'field-hint', text: t('mc_none') }),
      view.remote ? h('p', { class: 'field-hint', text: t('mc_e_fromPhone') })
        : form ? form.el : h('button', { type: 'button', class: 'btn primary wide', id: 'mc-add', text: t('mc_add'), onclick: () => showForm(true) }),
    ].filter(Boolean));
  }

  const allow = act(async () => { code = await post('machines/allow'); });
  const cancelCode = act(async () => { code = null; await post('machines/allow/cancel'); });
  const revoke = (g) => act(async () => {
    if (await askDialog({ title: t('mc_revokeTitle', { name: g.name }), body: t('mc_revokeBody'), okLabel: t('mc_revoke'), danger: true })) await post('machines/revoke', { id: g.id });
  });

  function codeBox() {
    const here = location.origin + location.pathname.replace(/\/(index\.html)?$/, '');
    const line = `${here}/#${code.code}`;
    const local = /^(localhost|127\.|\[::1\])/.test(location.hostname);
    return [
      h('p', { text: t('mc_codeHow') }),
      h('code', { class: 'mc-code', id: 'mc-line', text: line }),
      local ? h('p', { class: 'field-hint warn', text: t('mc_codeLocal') }) : null,
      h('p', { class: 'field-hint warn', text: t('mc_codeWarn') }), left,
      h('div', { class: 'mc-actions' },
        h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: cancelCode }),
        h('button', { type: 'button', class: 'btn primary', text: t('mc_copy'), onclick: () => copyWithToast(line, t('mc_copied')) })),
    ];
  }

  function renderAllowed(view) {
    const now = JSON.stringify([view.allowed.map((g) => [g.id, g.name, g.connected, g.connected ? 0 : ago(g.seen)]), view.reachable, view.remote, code]);
    if (now === drawnAllowed) return;
    drawnAllowed = now;
    allowed.replaceChildren(...[
      h('h3', { text: t('mc_allowed') }),
      h('p', { class: 'field-hint', text: t('mc_allowedHow') }),
      view.allowed.length ? h('ul', { class: 'mc-list' }, view.allowed.map((g) => h('li', { class: 'mc-row' },
        h('div', { class: 'mc-text' }, h('strong', { text: g.name }), h('span', { class: 'field-hint', text: g.connected ? t('mc_now') : t('mc_seen', { when: ago(g.seen) }) })),
        view.remote ? null : h('button', { type: 'button', class: 'btn', 'aria-label': `${t('mc_revoke')}: ${g.name}`, text: t('mc_revoke'), onclick: revoke(g) })))) : null,
      ...(view.remote ? [] : !view.reachable ? [h('p', { class: 'field-hint', text: t('mc_e_desktop') })]
        : code ? codeBox() : [h('button', { type: 'button', class: 'btn wide', id: 'mc-allow', text: t('mc_allow'), onclick: allow })]),
    ].flat().filter(Boolean));
    tick();
  }

  function render() {
    const view = current();
    if (!view || !dialog.isConnected) return;
    if (code && view.paired?.code === code.id) { toast(t('mc_letIn', { name: view.paired.name })); code = null; } else if (code && view.pairing?.id !== code.id) code = null;
    renderUsed(view);
    renderAllowed(view);
  }
  function tick() {
    if (!code) return;
    const ms = code.expires - Date.now();
    left.textContent = t('relay_left', { time: leftText(ms) });
    if (ms <= 0) { code = null; toast(t('relay_expired')); render(); }
  }

  const timers = [setInterval(load, 5000), setInterval(tick, 1000)];
  const offs = [onMachines(render), onLang(() => { drawnUsed = drawnAllowed = ''; render(); })];
  dialog.addEventListener('close', () => {
    timers.forEach(clearInterval);
    offs.forEach((off) => off());
    form?.stop();
    if (code) post('machines/allow/cancel').catch(() => {}); // it is not on screen any more
  });
  openDialog(dialog);
  // Asked here as well, so that a server without machines says so instead of an empty dialog.
  get('machines', null, { timeout: 8000 }).then(load).then(() => { render(); if (add && !current()?.remote) showForm(true); }, (e) => { dialog.close(); fail(e); });
}

/** Its row in the settings. */
export function initMachines() {
  addToSection('remote', actionRow({ id: 'set-machines', title: 'mc_title', hint: 'set_machinesHint', open: () => openMachines() }));
}
