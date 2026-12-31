// Forge integration in the shell: discovers which projects have a supported forge, registers
// the Issues center view, palette commands, shortcuts (Alt+Shift+P, Alt+Shift+I), sidebar menu
// entries, and the "Start from an issue or pull request…" link in the new-workspace dialog.

import { h } from '../core/dom.js';
import { get } from '../core/api.js';
import * as store from '../core/store.js';
import { settings } from '../core/settings.js';
import { keyLabel } from '../core/platform.js';
import { addStrings, onLang, t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';
import * as panels from '../panels/host.js';
import { COMMANDS } from '../app/commands.js';
import { addPaletteSource } from '../palette/index.js';
import { closeDrawer } from '../app/shell.js';
import { narrow } from '../terminal/keybar.js';
import * as sidebar from '../sidebar/index.js';
import { render as renderTools } from '../sidebar/tools.js';
import { requestChangesView } from '../panels/changes.js';
import { setIssuePicker } from '../workspaces/new-dialog.js';
import strings from './i18n.js';
import { createForgeBrowser } from './list.js';
import { isShown } from '../diff/dom.js';

const forgeByProject = new Map(); // projectId -> GET /git/forge result
const probing = new Set();
const mounted = new Set(); // { root, view() } of each browser tab that is open

function uncover() {
  closeDrawer();
  if (narrow.matches && panels.isOpen()) panels.close();
}

export const getForge = (projectId) => forgeByProject.get(projectId) || null;
export const forgeProjects = () => store.projects().filter((p) => {
  const info = forgeByProject.get(p.id);
  return !!info?.provider;
});
export const hasForgeProjects = () => store.data.supported && forgeProjects().length > 0;

export async function probeProject(projectId, { fresh = false } = {}) {
  if (!projectId) return null;
  if (!fresh && (forgeByProject.has(projectId) || probing.has(projectId))) return forgeByProject.get(projectId) || null;
  probing.add(projectId);
  try {
    const info = await get('git/forge', { project: projectId, session: 1, ...(fresh ? { fresh: 1 } : {}) }, { timeout: 15000 });
    forgeByProject.set(projectId, info);
  } catch (e) {
    if (!forgeByProject.has(projectId)) {
      forgeByProject.set(projectId, { provider: null, name: null, cli: null, available: false, capabilities: [] });
    }
  } finally {
    probing.delete(projectId);
  }
  renderTools();
  return forgeByProject.get(projectId) || null;
}

function probeAllProjects() {
  for (const p of store.projects()) {
    if (!forgeByProject.has(p.id) && !probing.has(p.id)) probeProject(p.id);
  }
}

function defaultForgeProject() {
  const candidates = [wb.currentWorkspace()?.projectId, settings.lastProject, ...forgeProjects().map((p) => p.id)];
  return candidates.find((id) => id && forgeByProject.get(id)?.provider) || null;
}

export function openForgeBrowser({ projectId, kind = 'issues', focusSearch = false } = {}) {
  uncover();
  const targetProject = projectId || defaultForgeProject();
  let handle = null;
  handle = wb.openPanelTab({
    type: 'forge',
    id: 'forge:browser',
    title: targetProject && store.project(targetProject) ? t('fg_tabTitle', { project: store.project(targetProject).name }) : t('fg_issues'),
    icon: 'i-issue',
    size: { w: 1060, h: 680, minW: 360, minH: 340 },
    mount(container) {
      const root = h('div', { class: 'fg-root' });
      container.append(root);
      const build = (opts) => createForgeBrowser(root, {
        ...opts,
        forgeProjects,
        getForge,
        refreshForge: (pid) => probeProject(pid, { fresh: true }),
        onTitle: (title) => handle?.setTitle(title),
      });
      let view = build({ projectId: targetProject, kind, focusSearch });
      const entry = { root, view: () => view };
      mounted.add(entry);
      const offLang = onLang(() => {
        view?.destroy?.();
        view = build({ projectId: targetProject, kind, focusSearch: false });
      });
      return {
        destroy() {
          offLang();
          mounted.delete(entry);
          view?.destroy?.();
          root.remove();
        },
      };
    },
  }, wb.placeOf(targetProject, 'forge:forge:browser'));
  [...mounted].find((m) => isShown(m.root))?.view()?.configure({ projectId: targetProject, kind, focusSearch });
  return handle;
}

function openCurrentPr() {
  const ws = wb.currentWorkspace();
  if (!ws || store.isTemp(ws.id)) return;
  requestChangesView(ws.id, 'pr');
  panels.open('changes');
}

function addCommands() {
  const hasWs = () => {
    const ws = wb.currentWorkspace();
    return !!ws && !store.isTemp(ws.id) && panels.hasPanel('changes');
  };
  COMMANDS.push(
    { id: 'fg.pr', title: () => t('sc_pr'), icon: 'branch', key: { code: 'KeyP', shift: true }, hint: keyLabel('Alt+Shift+P'), run: openCurrentPr, when: hasWs },
    { id: 'fg.issues', title: () => t('fg_browseIssues'), icon: 'issue', key: { code: 'KeyI', shift: true }, hint: keyLabel('Alt+Shift+I'), run: () => openForgeBrowser({ kind: 'issues' }), when: hasForgeProjects },
    { id: 'fg.prs', title: () => t('fg_browsePrs'), icon: 'branch', run: () => openForgeBrowser({ kind: 'prs' }), when: hasForgeProjects },
    { id: 'fg.fromIssue', title: () => t('fg_fromIssue'), icon: 'issue', run: () => openForgeBrowser({ kind: 'issues', focusSearch: true }), when: hasForgeProjects },
  );

  addPaletteSource(() => forgeProjects().flatMap((p) => [
    { id: 'fg:issues:' + p.id, group: 'project', title: `${t('fg_issues')} · ${p.name}`, subtitle: t('project'), icon: 'issue', run: () => openForgeBrowser({ projectId: p.id, kind: 'issues' }) },
    { id: 'fg:prs:' + p.id, group: 'project', title: `${t('fg_prs')} · ${p.name}`, subtitle: t('project'), icon: 'branch', run: () => openForgeBrowser({ projectId: p.id, kind: 'prs' }) },
  ]));
}

function addSidebar() {
  sidebar.menuExtensions.project.push((row) => {
    if (row.id === 'folders' || !forgeByProject.get(row.id)?.provider) return [];
    return [
      { label: t('fg_issues'), icon: 'issue', action: () => openForgeBrowser({ projectId: row.id, kind: 'issues' }) },
      { label: t('fg_prs'), icon: 'branch', action: () => openForgeBrowser({ projectId: row.id, kind: 'prs' }) },
    ];
  });
}

export function init() {
  addStrings(strings);
  addCommands();
  addSidebar();
  setIssuePicker(({ projectId } = {}) => openForgeBrowser({ projectId, kind: 'issues', focusSearch: true }), hasForgeProjects);
  store.on('projects', probeAllProjects);
  probeAllProjects();
  renderTools();
}
