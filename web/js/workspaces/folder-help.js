// What the project and workspace dialogs do about a typed path: suggest folders while it is
// written, and when the server refuses it, say why and offer the way on.
import { h } from '../core/dom.js';
import { get } from '../core/api.js';
import { t } from '../i18n/index.js';
import { combobox } from '../ui/combobox.js';
import { sayError } from '../ui/toast.js';
import { allowFolder } from '../settings/roots.js';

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
