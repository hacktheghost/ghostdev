// What the project and workspace dialogs do about a path: suggest folders while it is written,
// look for one with the folder browser, and when the server refuses it, say why and offer the
// way on.
import { h } from '../core/dom.js';
import { get } from '../core/api.js';
import { canPickFolder, pickFolder } from '../core/external.js';
import { isOwner } from '../core/role.js';
import { t } from '../i18n/index.js';
import { combobox } from '../ui/combobox.js';
import { fail, sayError } from '../ui/toast.js';
import { allowFolder } from '../settings/roots.js';
import { browseFolders } from './browse.js';

/**
 * Lets the user look for a folder of this machine: in the system's dialog where the desktop
 * application offers it, else in ours. Resolves { path, allowed } or null (browse.js).
 */
export async function chooseFolder({ start = '', title } = {}) {
  if (canPickFolder()) {
    let path;
    try { path = await pickFolder(start); } catch (e) { return browseFolders({ start, title }); }
    if (!path) return null;
    // The system's dialog knows nothing of links or of what is allowed.
    try { return await get('roots/browse', { path }, { timeout: 20000 }); } catch (e) { fail(e); return null; }
  }
  return browseFolders({ start, title });
}

/** The same, and then "Allow this folder?" when ghostdev may not use it yet. */
export async function chooseAllowedFolder(options) {
  const found = await chooseFolder(options);
  if (!found) return null;
  return { path: found.path, allowed: found.allowed || !!await allowFolder(found.path) };
}

/**
 * "Browse…" for a field that takes a folder. onPick(path): what to do with the one chosen; by
 * default it is written in the field, and allowed if need be.
 */
export function browseButton(input, { id, onPick } = {}) {
  const button = h('button', { type: 'button', class: 'btn', id, text: t('br_browse'), hidden: !isOwner() });
  button.addEventListener('click', async () => {
    button.disabled = true; // the dialog of the system does not cover the page
    const found = await (onPick ? chooseFolder : chooseAllowedFolder)({ start: input.value }).finally(() => { button.disabled = false; });
    if (!found) return;
    input.value = found.path;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    onPick?.(found.path);
  });
  return button;
}
/** A field and its button on one line. */
export const browseField = (field, button) => h('div', { class: 'browse-field' }, field, button);

/** Suggests the folders of the server, or of machine(), under what is typed in `input`. */
export function suggestFolders(input, machine = () => undefined) {
  let folders = [], timer = null, asked = 0;
  const box = combobox(input, {
    label: t('root_suggestions'), suggest: true,
    getOptions: () => folders.map((f) => ({ value: f.path, hint: f.repo ? t('root_isRepo') : '', text: f.path })),
    onPick: () => ask(),
  });
  function ask(delay = 120) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const mine = ++asked;
      const found = await get('projects/folders', { path: input.value, machine: machine() || undefined }, { timeout: 8000 }).catch(() => null);
      if (mine !== asked || !input.isConnected) return;
      folders = found?.folders || [];
      box.refresh();
    }, delay);
  }
  input.addEventListener('focus', () => ask(0));
}

/**
 * Says in `alert` (a div) what is wrong with a folder, with buttons for what can be done.
 * actions: { machine, retry(), useRoot(path), openFolder(path), makeRepo(path) }; one that is
 * missing is not offered. `extra`: more buttons, [{ label, run }].
 */
export function showFolderError(alert, e, actions = {}, extra = []) {
  const { code, params = {} } = e;
  const lines = [sayError(e)], buttons = [...extra];
  if (code === 'folder.outside') {
    if (actions.machine) lines.push(t('root_onMachine'));
    else if (actions.retry) buttons.push({ id: 'folder-allow', label: t('root_allow') + '…', run: async () => { if (await allowFolder(params.path)) actions.retry(); } });
  } else if (code === 'project.notRepo') {
    if (actions.openFolder) { lines.push(t('root_notRepoHint')); buttons.push({ id: 'folder-open', label: t('root_openFolder'), run: () => actions.openFolder(params.path) }); }
    if (actions.makeRepo) buttons.push({ id: 'folder-init', label: t('root_makeRepo'), run: () => actions.makeRepo(params.path) });
  } else if (code === 'project.notRoot' && actions.useRoot) {
    buttons.push({ id: 'folder-root', label: t('root_useRoot', { path: params.root }), run: () => actions.useRoot(params.root) });
  }
  alert.replaceChildren(...lines.map((text) => h('p', { text })),
    ...(buttons.length ? [h('div', { class: 'folder-actions' }, buttons.map((b) => h('button', { type: 'button', class: 'btn', id: b.id, text: b.label, onclick: b.run })))] : []));
  alert.hidden = false;
  alert.scrollIntoView({ block: 'nearest' });
}
