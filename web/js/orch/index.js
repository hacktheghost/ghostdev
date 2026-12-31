// Orchestration in the shell: registers its panels, palette commands and sidebar entries.
import { h, iconButton, setAttr, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { settings } from '../core/settings.js';
import { addStrings, t } from '../i18n/index.js';
import strings from '../i18n/orch.js';
import coreCodes from '../i18n/core-codes.js';
import * as wb from '../workbench/index.js';
import { COMMANDS, paletteItems } from '../app/commands.js';
import { setPaletteSource } from '../palette/index.js';
import * as sidebar from '../sidebar/index.js';
import { rowDecorators } from '../sidebar/rows.js';
import { newWorkspaceActions } from '../workspaces/new-dialog.js';
import { noticeTexts, renderInbox } from '../topbar/inbox.js';
import * as panels from '../panels/host.js';
import messagesPanel from '../panels/messages.js';
import previewPanel from '../panels/preview.js';
import { groupOf, groups, on, projectGroups, reviewCount, start, unreadCount } from './data.js';
import { openFanout } from './fanout.js';
import { dissolve, openCompare } from './compare.js';
import { openBoard } from './board.js';
import { openMessages } from './messages.js';
import { openAutomations } from './automations.js';
import { button, registerIcons } from './ui.js';
import { knownText, noticeText } from './text.js';
import { failTexts } from '../ui/toast.js';
import { machineOf } from '../machines/ids.js';
import { crewCommands, initCrews } from './crews/index.js';
import { companyCommands, initCompanies } from './company/index.js';

const fanout = (preset) => openFanout(preset, (group) => openCompare(group.id));

// The project an unqualified command is about.
const currentProject = () => [wb.currentWorkspace()?.projectId, settings.lastProject, store.projects()[0]?.id].find((id) => id && !machineOf(id) && store.project(id));
const currentGroup = () => (wb.currentWorkspace() ? groupOf(wb.currentKey()) : null);
const hasProject = () => store.data.supported && !!currentProject();

function addCommands() {
  COMMANDS.push(
    { id: 'or.fanout', title: () => t('or_runSeveralEllipsis'), icon: 'or-fanout', run: () => fanout({}), when: () => store.data.supported },
    { id: 'or.board', title: () => t('or_cmdBoard'), icon: 'or-board', run: () => openBoard(currentProject()), when: hasProject },
    { id: 'or.task', title: () => t('or_cmdNewTask'), icon: 'plus', run: () => openBoard(currentProject(), { create: true }), when: hasProject },
    { id: 'or.messages', title: () => t('or_cmdMessages'), icon: 'or-chat', run: () => openMessages(currentProject()), when: hasProject },
    { id: 'or.automations', title: () => t('or_cmdAutomations'), icon: 'or-clock', run: () => openAutomations(), when: () => store.data.supported },
    { id: 'or.automation', title: () => t('or_cmdNewAutomation'), icon: 'or-clock', run: () => openAutomations({ create: currentProject() }), when: hasProject },
    { id: 'or.compare', title: () => t('or_cmdCompareThis'), icon: 'or-compare', run: () => openCompare(currentGroup().id), when: () => !!currentGroup() },
  );
  // Per project and per fan-out: found by searching, not listed before typing.
  setPaletteSource(() => [
    ...paletteItems(),
    ...store.projects().flatMap((p) => [
      { id: 'or:board:' + p.id, group: 'project', title: t('or_boardTitle', { name: p.name }), subtitle: t('project'), icon: 'or-board', run: () => openBoard(p.id) },
      { id: 'or:messages:' + p.id, group: 'project', title: t('or_messagesTitle', { name: p.name }), subtitle: t('project'), icon: 'or-chat', run: () => openMessages(p.id) },
    ]),
    ...crewCommands(),
    ...companyCommands(),
    ...projectGroups().map((g) => ({ id: 'or:compare:' + g.id, group: 'project', title: t('or_compareTitle', { name: g.name }), subtitle: store.project(g.project)?.name || '', icon: 'or-compare', run: () => openCompare(g.id) })),
  ]);
}

// Numbers on a project row: tasks waiting for review and unread messages. Both open the view.
function decorateProject(node, row) {
  let box = node.badges;
  if (!box) {
    const review = h('button', { type: 'button', class: 'or-row-badge is-review', tabindex: '-1' });
    const unread = h('button', { type: 'button', class: 'or-row-badge', tabindex: '-1' });
    review.addEventListener('click', (e) => { e.stopPropagation(); openBoard(node.row.id); });
    unread.addEventListener('click', (e) => { e.stopPropagation(); openMessages(node.row.id); });
    box = node.badges = h('span', { class: 'or-row-badges' }, review, unread);
    box.review = review;
    box.unread = unread;
    node.stats.before(box);
  }
  const paint = (el, n, key) => {
    el.hidden = !n;
    setText(el, n > 99 ? '99+' : n || '');
    const label = n ? t(n === 1 ? key + 'One' : key, { n }) : '';
    setAttr(el, 'aria-label', label);
    setAttr(el, 'title', label);
  };
  paint(box.review, row.id === 'folders' ? 0 : reviewCount(row.id), 'or_reviewBadge');
  paint(box.unread, row.id === 'folders' ? 0 : unreadCount({ project: row.id }), 'or_unreadBadge');
}

function decorateGroup(node, row) {
  if (!node.compare) {
    node.compare = iconButton('or-compare', t('or_compare'), (e) => { e.stopPropagation(); openCompare(node.row.id); }, 'item-menu');
    node.compare.tabIndex = -1;
    node.actions.append(node.compare);
  }
  node.compare.hidden = !groups.has(row.id);
  setAttr(node.compare, 'title', t('or_compare'));
  setAttr(node.compare, 'aria-label', t('or_compareTitle', { name: row.label }));
}

function addSidebar() {
  rowDecorators.push((node, row) => {
    if (row.type === 'project') decorateProject(node, row);
    else if (row.type === 'group') decorateGroup(node, row);
  });
  sidebar.menuExtensions.project.push((row) => (row.id === 'folders' ? [] : [
    '-',
    { needs: 'owner', label: t('or_runSeveralEllipsis'), icon: 'or-fanout', action: () => fanout({ projectId: row.id }) },
    { label: t('or_tasks'), icon: 'or-board', action: () => openBoard(row.id) },
    { label: t('or_messages'), icon: 'or-chat', action: () => openMessages(row.id) },
    { needs: 'owner', label: t('or_automations'), icon: 'or-clock', action: () => openAutomations() },
  ]));
  sidebar.menuExtensions.group.push((row) => (groups.has(row.id) ? [
    { needs: 'owner', label: t('or_compare'), icon: 'or-compare', action: () => openCompare(row.id) },
    { needs: 'owner', label: t('or_ungroup'), icon: 'x', action: () => dissolve(row.id) },
  ] : []));
  sidebar.menuExtensions.workspace.push((row) => {
    const group = groupOf(row.ws.id);
    return group ? ['-', { needs: 'owner', label: t('or_compare'), icon: 'or-compare', action: () => openCompare(group.id) }] : [];
  });
}

function addNewWorkspaceAction() {
  newWorkspaceActions.push(({ current, close }) => button(t('or_runSeveralEllipsis'), () => {
    const v = current();
    close();
    fanout({ projectId: v.projectId || undefined, prompt: v.prompt, name: v.name, base: v.base, agent: v.agent, model: v.model, permission: v.permission });
  }, { kind: 'or-several', icon: 'or-fanout', needs: 'owner' }));
}

export function init(register) {
  addStrings(strings);
  addStrings(coreCodes);
  registerIcons();
  register(previewPanel);
  register(messagesPanel);
  addCommands();
  addSidebar();
  addNewWorkspaceAction();
  initCrews();
  initCompanies();
  noticeTexts.push(noticeText);
  failTexts.push(knownText);
  renderInbox();
  const badges = () => { sidebar.render(); panels.render(); };
  on('tasks', badges);
  on('messages', badges);
  on('groups', badges);
  start();
  badges();
}
