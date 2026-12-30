// The object a panel receives (see "Panel API" in the ghostdev 3 spec). A new one is built
// whenever the selected workspace changes; its values are a snapshot of that moment.
import { h, icon, iconButton } from '../core/dom.js';
import * as store from '../core/store.js';
import { apiUrl, get, post, put } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { panelSettings } from '../core/settings.js';
import { lang, t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { toast } from '../ui/toast.js';
import { copyWithToast } from '../ui/clipboard.js';
import * as wb from '../workbench/index.js';
import { machineName, machineOf } from '../machines/index.js';
import { sendToAgent } from '../sessions/send.js';
import { IMAGE_EXT, ensureRoot, relative } from './files/fs.js';
import { editFile, showImage } from './files/viewer.js';

// Sessions and workspaces are also known while the live stream is down, so those two
// events come from the store; everything else is a server-sent event.
function on(type, fn) {
  if (type === 'sessions') return store.on('sessions', () => fn(store.allSessions()));
  if (type === 'workspace') {
    const seen = new Map(store.workspaces().map((w) => [w.id, JSON.stringify(w)]));
    return store.on('workspaces', () => {
      for (const w of store.workspaces()) {
        const next = JSON.stringify(w);
        if (seen.get(w.id) === next) continue;
        seen.set(w.id, next);
        fn(w);
      }
    });
  }
  if (type === 'workspace-removed') return store.on('removed', fn);
  return subscribe(type, fn);
}

const api = Object.freeze({
  get: (path, query) => get(path, query, { expect: 'any' }),
  post: (path, body) => post(path, body),
  put: (path, body, query) => put(path, body, query),
  url: (path, query) => apiUrl(path, query),
});

const ui = Object.freeze({
  toast: (message, type, options) => toast(message, type, options),
  confirm: async (options) => !!(await askDialog(typeof options === 'string' ? { title: options } : options)),
  menu: (items, ...at) => openMenu(items, ...at),
  el: h,
  icon,
  iconButton,
  copy: (text, done) => copyWithToast(text, done),
});

export async function openFileAt(path, { line, openTab, within } = {}) {
  try {
    await ensureRoot();
  } catch (e) {
    toast(e.message, 'error');
    return;
  }
  const rel = relative(path);
  if (rel === null) {
    toast(t('fileOutsideRoot'), 'error');
    return;
  }
  const entry = { name: rel.slice(rel.lastIndexOf('/') + 1), size: 0 };
  if (IMAGE_EXT.test(entry.name)) showImage(rel, entry);
  else editFile(rel, entry, { line, openTab, within });
}

// Which workspace panels see: none for the placeholder of a creation the server has not
// acknowledged yet. One that is still being set up is passed on, with status "creating".
export function panelWorkspace() {
  const ws = wb.currentWorkspace();
  return ws && !store.isTemp(ws.id) ? ws : null;
}

// `host` supplies showPanel(id), close() and showTerminal().
export function createCtx(panelId, host) {
  const ws = panelWorkspace();
  const workspace = ws ? { ...ws } : null;
  const id = workspace?.id || null;
  const openTab = (definition) => {
    host.showTerminal();
    return wb.openPanelTab(definition, id);
  };
  return {
    workspace,
    project: workspace?.projectId ? store.project(workspace.projectId) : null,
    lang: lang(),
    t,
    api,
    events: { on },
    ui,
    openTab,
    sendToAgent: (text, options) => sendToAgent(id, text, options),
    settings: panelSettings(panelId),
    openFile: (path, options) => (machineOf(id) ? toast(t('mc_noFiles', { name: machineName(id) }), 'error') : openFileAt(path, { ...options, openTab, within: workspace?.path })),
    showPanel: host.showPanel,
    close: host.close,
    showTerminal: host.showTerminal,
  };
}
