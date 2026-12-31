// The folders ghostdev may use beside its main one: the list in Settings, and the dialog that
// allows one after showing where it really is and what that grants. docs/SECURITY.md.
import { h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { ago } from '../core/format.js';
import { subscribe } from '../core/live.js';
import { onLang, t } from '../i18n/index.js';
import { askDialog, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { fail, sayError, toast } from '../ui/toast.js';
import { actionRow, addToSection } from './surface.js';
import { browseButton, browseField } from '../workspaces/folder-help.js';

/** Shows what allowing `path` means and allows it if the user says so: the folder, or null. */
export function allowFolder(path) {
  if (dialogShowing('allow-folder')) return Promise.resolve(null);
  return new Promise((resolve) => {
    let allowed = null, seen = null;
    const facts = h('dl', { class: 'root-facts' });
    const wait = h('p', { class: 'muted', role: 'status', text: t('root_checking') });
    const grants = h('p', { text: t('root_grants'), hidden: true });
    const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const cancel = h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() });
    const ok = h('button', { type: 'button', class: 'btn primary', id: 'root-allow', text: t('root_allow'), hidden: true, onclick: allow });
    const dialog = createDialog('modal small root-dialog', h('div', { class: 'ask' },
      h('h2', { id: 'root-allow-title', text: t('root_allowTitle') }), wait, facts, grants, alert, h('div', { class: 'ask-actions' }, cancel, ok)));
    dialog.id = 'allow-folder';
    dialog.dataset.sticky = '1';
    dialog.setAttribute('aria-labelledby', 'root-allow-title');
    dialog.addEventListener('close', () => resolve(allowed));

    const problem = (e) => { alert.textContent = sayError(e); alert.hidden = false; };
    const fact = (label, value, warn) => [h('dt', { text: label }), h('dd', { class: warn ? 'is-warn' : '', text: value })];

    async function look(at) {
      ok.hidden = true;
      try { seen = await post('roots/check', { path: at }, { timeout: 15000 }); } catch (e) { wait.hidden = true; problem(e); return; }
      wait.hidden = true;
      const { owner } = seen;
      facts.replaceChildren(
        ...fact(t('root_realPath'), seen.path),
        ...fact(t('root_owner'), !owner ? t('root_ownerUnknown') : owner.mine ? t('root_ownerYou', { name: owner.name }) : owner.name, !owner || !owner.mine),
        ...fact(t('root_write'), t(seen.writable ? 'root_yes' : 'root_no'), !seen.writable));
      if (seen.refused) { problem({ ...seen.refused, message: seen.refused.error }); return; }
      grants.hidden = false;
      ok.hidden = false;
    }
    async function allow() {
      ok.disabled = true;
      alert.hidden = true;
      try {
        allowed = await post('roots/add', { path: seen.path }, { timeout: 15000 });
        dialog.close();
        toast(t('root_allowed', { path: allowed.path }));
      } catch (e) {
        problem(e);
        // It leads somewhere else since it was shown: show that, and ask again.
        if (e.code === 'root.moved') await look(seen.path);
      }
      ok.disabled = false;
    }
    openDialog(dialog);
    cancel.focus();
    look(path);
  });
}

export function openRoots() {
  if (dialogShowing('roots-dialog')) return;
  const list = h('ul', { class: 'root-list' });
  const reason = h('p', { class: 'field-hint warn', hidden: true });
  const path = h('input', { type: 'text', id: 'root-path', class: 'mono', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  const label = h('span', { class: 'field-label' });
  const browse = browseButton(path, { id: 'root-browse', onPick: () => form.requestSubmit() });
  const review = h('button', { type: 'submit', class: 'btn', id: 'root-review' });
  const form = h('form', { class: 'root-add', novalidate: true, hidden: true }, browseField(h('label', { class: 'field-block' }, label, path), browse), review);
  const intro = h('p', { class: 'field-hint' });
  const dialog = createDialog('modal form-dialog', h('div', { class: 'form-body' }, intro, list, reason, form));
  dialog.id = 'roots-dialog';
  dialog.prepend(dialogHead(t('roots'), dialog, 'roots-title'));
  dialog.setAttribute('aria-labelledby', 'roots-title');
  let view = null;

  async function remove(root) {
    if (!await askDialog({ title: t('root_removeTitle', { path: root.path }), body: t('root_removeBody'), okLabel: t('remove'), danger: true })) return;
    try { await post('roots/remove', { id: root.id }); } catch (e) { fail(e); }
    load();
  }
  const row = (path, note, root) => h('li', { class: 'root-row' },
    h('div', {}, h('span', { class: 'root-path', text: path }), h('span', { class: 'field-hint' + (root?.missing ? ' warn' : ''), text: note })),
    root?.source === 'user' && view.canChange ? h('button', { type: 'button', class: 'btn', text: t('remove'), 'aria-label': t('root_removeNamed', { path }), onclick: () => remove(root) }) : null);

  function render() {
    intro.textContent = t('root_intro');
    label.textContent = t('root_path');
    review.textContent = t('root_review');
    browse.textContent = t('br_browse');
    list.replaceChildren(row(view.main, t('root_main')), ...view.roots.map((r) => row(r.path,
      [r.source === 'config' ? t('root_config') : t('root_added', { when: ago(r.added) }), r.missing && t('root_missing')].filter(Boolean).join(' · '), r)));
    form.hidden = !view.canChange;
    reason.hidden = view.canChange;
    reason.textContent = view.canChange ? '' : sayError(view.reason);
  }
  async function load() {
    try { view = await get('roots', null, { timeout: 8000 }); } catch (e) { if (!view) { dialog.close(); fail(e); } return; }
    if (dialog.isConnected) render();
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!path.value.trim()) { path.focus(); return; }
    if (await allowFolder(path.value.trim())) { path.value = ''; load(); }
  });
  const off = [subscribe('roots', load), onLang(() => { if (view) render(); })];
  dialog.addEventListener('close', () => off.forEach((fn) => fn()));
  openDialog(dialog);
  load();
}

/** Its row in the settings, under Files. */
export function initRoots() {
  addToSection('files', actionRow({ id: 'set-roots', title: 'roots', hint: 'root_intro', open: openRoots }));
}
