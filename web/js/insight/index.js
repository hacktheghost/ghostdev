// Activity, checks, checkpoints and the project overview: registers their commands, menu
// entries, palette entries and the check mark on workspace rows. Loaded as an optional module.
import { h, icon, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { post } from '../core/api.js';
import { settings } from '../core/settings.js';
import { isShown } from '../diff/dom.js';
import { addStrings, t } from '../i18n/index.js';
import strings from '../i18n/insight.js';
import coreCodes from '../i18n/core-codes.js';
import * as wb from '../workbench/index.js';
import { COMMANDS } from '../app/commands.js';
import { addPaletteSource } from '../palette/index.js';
import * as sidebar from '../sidebar/index.js';
import { rowDecorators } from '../sidebar/rows.js';
import { toast } from '../ui/toast.js';
import { activityView } from './activity.js';
import { checkpointsView } from './checkpoints.js';
import { checksView } from './checks.js';
import { overviewView } from './overview.js';
import { configOf, loadStatus, onChecks, startChecks, statusOf } from './checkstate.js';
import { rowSummary } from './model.js';
import { count, failToast, openView, registerIcons } from './ui.js';

const views = new Set(); // { key, root, view } of what is mounted, to point it somewhere else

export function openActivity(wsId) {
  openView({
    key: 'activity:' + wsId, title: () => t('in_activity'), icon: 'in-activity', where: wsId,
    build: (root) => activityView(root, wsId, { onCheckpoints: () => openCheckpoints(wsId) }),
  });
}

export function openCheckpoints(wsId) {
  openView({ key: 'checkpoints:' + wsId, title: () => t('in_checkpoints'), icon: 'in-history', where: wsId, build: (root) => checkpointsView(root, wsId) });
}

// One tab per key whose view can be asked for something else while it is open.
function openOne(key, { title, icon: name, make, where, project }, again) {
  openView({
    key, title, icon: name, where, project,
    build(root) {
      const view = make(root);
      const entry = { key, root, view };
      views.add(entry);
      return { destroy() { views.delete(entry); view.destroy(); } };
    },
  });
  // The same tab may be open in another workspace too: the one on screen is meant.
  again([...views].find((v) => v.key === key && isShown(v.root))?.view);
}

export function openChecks(projectId, wsId) {
  // Asked for the workspace of another project, it only says where the user is.
  const own = wsId && store.workspace(wsId)?.projectId === projectId ? wsId : undefined;
  openOne('checks:' + projectId, { where: own, project: projectId, title: () => t('in_checks'), icon: 'check', make: (root) => checksView(root, projectId, { preferred: own }) },
    (view) => { if (own) view?.select(own); });
}

export function openOverview(projectId = 'all') {
  openOne('overview:main', { title: () => t('in_overview'), icon: 'in-overview', make: (root) => overviewView(root, { project: projectId, onOpen: openActivity }) },
    (view) => view?.select(projectId));
}

async function runChecks(wsId) {
  const ws = store.workspace(wsId);
  if (!ws) return;
  try {
    await post('checks/run', { ws: wsId });
    openChecks(ws.projectId, wsId);
  } catch (e) { failToast(e); }
}

async function saveCheckpoint(wsId) {
  try {
    const result = await post('checkpoints/create', { ws: wsId });
    toast(t(result.created ? 'in_saved' : 'in_nothingNew'), 'info', { action: t('in_show'), onAction: () => openCheckpoints(wsId) });
  } catch (e) { failToast(e); }
}

// The workspace and project an unqualified command is about.
const current = () => { const ws = wb.currentWorkspace(); return ws && !store.isTemp(ws.id) ? ws : null; };
const currentProject = () => [current()?.projectId, settings.lastProject, store.projects()[0]?.id].find((id) => id && store.project(id));
const hasChecks = (projectId) => (configOf(projectId)?.checks.length || 0) > 0;

function addCommands() {
  const supported = () => store.data.supported;
  COMMANDS.push(
    { id: 'in.overview', title: () => t('in_cmdOverview'), icon: 'in-overview', run: () => openOverview('all'), when: () => supported() && store.projects().length > 0 },
    { id: 'in.activity', title: () => t('in_cmdActivity'), icon: 'in-activity', run: () => openActivity(current().id), when: () => !!current() },
    { id: 'in.checkpoints', title: () => t('in_cmdCheckpoints'), icon: 'in-history', run: () => openCheckpoints(current().id), when: () => !!current() },
    { id: 'in.checkpoint', title: () => t('in_cmdSaveCheckpoint'), icon: 'plus', run: () => saveCheckpoint(current().id), when: () => !!current() && current().status === 'ready' },
    { id: 'in.checks', title: () => t('in_cmdChecks'), icon: 'check', run: () => openChecks(currentProject(), current()?.id), when: () => supported() && !!currentProject() },
    { id: 'in.runChecks', title: () => t('in_cmdRunChecks'), icon: 'refresh', run: () => runChecks(current().id), when: () => !!current() && hasChecks(current().projectId) },
  );
  // Per workspace and per project: found by searching.
  addPaletteSource(() => [
    ...store.workspaces().filter((w) => !store.isTemp(w.id)).flatMap((w) => [
      { id: 'in:activity:' + w.id, group: 'project', title: t('in_activityOf', { name: w.name }), subtitle: store.project(w.projectId)?.name || '', icon: 'in-activity', run: () => openActivity(w.id) },
      { id: 'in:checkpoints:' + w.id, group: 'project', title: t('in_checkpointsOf', { name: w.name }), subtitle: store.project(w.projectId)?.name || '', icon: 'in-history', run: () => openCheckpoints(w.id) },
    ]),
    ...store.projects().flatMap((p) => [
      { id: 'in:checks:' + p.id, group: 'project', title: t('in_checksOf', { name: p.name }), subtitle: t('project'), icon: 'check', run: () => openChecks(p.id, current()?.id) },
      { id: 'in:overview:' + p.id, group: 'project', title: t('in_overviewOfNamed', { name: p.name }), subtitle: t('project'), icon: 'in-overview', run: () => openOverview(p.id) },
    ]),
  ]);
}

// ---- workspace rows ----

const MARKS = { failing: 'x', passed: 'check', partial: 'check', running: 'refresh' };

function rowLabel({ kind, n, total }) {
  if (kind === 'running') return t('in_rowRunning', { n: count(n), total: count(total) });
  if (kind === 'failing') return t('in_rowFailing', { n: count(n), total: count(total) });
  if (kind === 'passed') return t('in_rowPassed', { total: count(total) });
  return t('in_rowPartial', { n: count(n), total: count(total) });
}

function decorate(node, row) {
  if (row.type !== 'workspace') return;
  const summary = rowSummary(statusOf(row.ws.id));
  let mark = node.checkMark;
  if (!summary) {
    if (mark) mark.hidden = true;
    return;
  }
  if (!mark) {
    const figure = h('span', {});
    mark = node.checkMark = h('button', { type: 'button', class: 'in-rowcheck', tabindex: '-1' });
    mark.figure = figure;
    mark.addEventListener('click', (e) => {
      e.stopPropagation();
      openChecks(node.row.ws.projectId, node.row.ws.id);
    });
    node.stats.before(mark);
  }
  mark.hidden = false;
  if (mark.kind !== summary.kind) {
    mark.kind = summary.kind;
    mark.replaceChildren(icon(MARKS[summary.kind]), mark.figure);
  }
  setClass(mark, 'in-rowcheck is-' + summary.kind);
  setText(mark.figure, summary.kind === 'partial' ? count(summary.n) + '/' + count(summary.total) : count(summary.kind === 'passed' ? summary.total : summary.n));
  const label = rowLabel(summary);
  setAttr(mark, 'aria-label', label);
  setAttr(mark, 'title', label);
}

function addSidebar() {
  rowDecorators.push(decorate);
  sidebar.menuExtensions.workspace.push(Object.assign((row) => {
    if (store.isTemp(row.ws.id)) return [];
    const projectId = row.ws.projectId;
    return [
      '-',
      { label: t('in_activity'), icon: 'in-activity', action: () => openActivity(row.ws.id) },
      { label: t('in_checkpoints'), icon: 'in-history', action: () => openCheckpoints(row.ws.id) },
      projectId ? { label: t('in_checksEllipsis'), icon: 'check', action: () => openChecks(projectId, row.ws.id) } : null,
      projectId && hasChecks(projectId) && row.ws.status === 'ready' ? { label: t('in_cmdRunChecks'), icon: 'refresh', action: () => runChecks(row.ws.id) } : null,
    ];
  }, { remote: true }));
  sidebar.menuExtensions.project.push((row) => (row.id === 'folders' ? [] : [
    '-',
    { label: t('in_checks'), icon: 'check', action: () => openChecks(row.id, current()?.id) },
    { label: t('in_overview'), icon: 'in-overview', action: () => openOverview(row.id) },
  ]));
}

export function init() {
  addStrings(coreCodes);
  addStrings(strings);
  registerIcons();
  addCommands();
  addSidebar();
  onChecks(() => sidebar.render());
  startChecks();
  // Rows of a workspace opened for the first time.
  wb.onWorkbench('select', () => {
    const ws = current();
    if (ws && hasChecks(ws.projectId) && !statusOf(ws.id)) loadStatus(ws.id).catch(() => {});
  });
  sidebar.render();
}
