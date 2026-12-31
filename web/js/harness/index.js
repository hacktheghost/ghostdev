// The harness manager: the memory, rules, skills, subagents, commands, hooks, MCP servers and
// permissions that decide how agents behave in a project. A workbench tab (or window) per
// project, opened from the command palette and a project's menu.
import { $, h } from '../core/dom.js';
import * as store from '../core/store.js';
import { settings } from '../core/settings.js';
import { addStrings, onLang, t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';
import { COMMANDS } from '../app/commands.js';
import { closeDrawer } from '../app/shell.js';
import * as sidebar from '../sidebar/index.js';
import * as panels from '../panels/host.js';
import { narrow } from '../terminal/keybar.js';
import diffStrings from '../panels/changes.i18n.js';
import strings from './i18n.js';
import { createView } from './view.js';

const currentProject = () => [wb.currentWorkspace()?.projectId, settings.lastProject, store.projects()[0]?.id].find((id) => id && store.project(id));
const titleOf = (id) => t('hn_tabTitle', { name: store.project(id)?.name || '' });

export function openHarness(projectId) {
  if (!projectId) return null;
  closeDrawer();
  if (narrow.matches && panels.isOpen()) panels.close();
  let handle = null;
  handle = wb.openPanelTab({
    type: 'harness', id: projectId, title: titleOf(projectId), icon: 'agent', size: { w: 1040, h: 700, minW: 360, minH: 320 },
    mount(container) {
      const root = h('div', {});
      container.append(root);
      const view = createView(root, { projectId, tab: () => handle, openOther: openHarness });
      const offLang = onLang(() => handle?.setTitle(titleOf(projectId)));
      return { canClose: () => view.canClose(), destroy() { offLang(); view.destroy(); root.remove(); } };
    },
  }, wb.placeOf(projectId, 'harness:' + projectId));
  return handle;
}

function registerIcon() {
  const sprite = $('i-blank')?.parentNode;
  if (!sprite || $('i-hn-clock')) return;
  const NS = 'http://www.w3.org/2000/svg';
  const symbol = document.createElementNS(NS, 'symbol');
  symbol.id = 'i-hn-clock';
  symbol.setAttribute('viewBox', '0 0 24 24');
  for (const d of ['M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17z', 'M12 7.5V12l3 2']) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    symbol.append(path);
  }
  sprite.append(symbol);
}

let started = false;
export function init() {
  if (started) return;
  started = true;
  addStrings(strings);
  addStrings(diffStrings); // the differences view draws with the diff viewer
  registerIcon();
  COMMANDS.push({
    id: 'harness.open', title: () => t('hn_command'), icon: 'agent', run: () => openHarness(currentProject()),
    when: () => store.data.supported && !!currentProject(),
  });
  sidebar.menuExtensions.project.push((row) => (row.id === 'folders' ? [] : [
    { label: t('hn_title'), icon: 'agent', action: () => openHarness(row.id) },
  ]));
}
