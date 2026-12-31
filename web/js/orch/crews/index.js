// Crews in the shell: palette commands and entries, the project menu and their strings.
import { isOwner } from '../../core/role.js';
import * as store from '../../core/store.js';
import { addStrings, t } from '../../i18n/index.js';
import strings from '../../i18n/crews.js';
import { COMMANDS } from '../../app/commands.js';
import * as sidebar from '../../sidebar/index.js';
import { openers } from '../../workspaces/scope.js';
import * as tools from '../../sidebar/tools.js';
import * as wb from '../../workbench/index.js';
import { noticeOpeners } from '../../topbar/inbox.js';
import * as data from './data.js';
import { assign, openCrews } from './home.js';
import { openCrewEditor, openImport } from './editor.js';
import { openDesign } from './design.js';
import * as proposals from './proposals.js';
import proposalStrings from '../../i18n/proposals.js';
import { openOffice } from './office.js';
import { isOpenMission } from './model.js';
import { openUnused, startUnused, unusedCount } from './unused.js';

export const crewCommands = () => [
  ...[...data.missions.values()].map((m) => ({ id: 'or:mission:' + m.id, group: 'project', title: t('or_crOfficeOf', { title: m.title }), subtitle: m.crewName, icon: 'or-crew', run: () => openOffice(m.id) })),
  ...(isOwner() ? [...data.crews.values()] : []).map((c) => ({ id: 'or:crew:' + c.id, group: 'project', title: t('or_crEditTitle', { name: c.name }), subtitle: t('or_crTitle'), icon: 'or-crew', run: () => openCrewEditor(c.id) })),
];

export function initCrews() {
  addStrings(strings);
  addStrings(proposalStrings);
  const supported = () => store.data.supported;
  const open = () => [...data.missions.values()].filter(isOpenMission).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  COMMANDS.push(
    { id: 'or.crews', title: () => t('or_crCmdCrews'), icon: 'or-crew', run: () => openCrews(), when: supported },
    { id: 'or.crew.new', title: () => t('or_crNew'), icon: 'or-crew', run: () => openCrewEditor(), when: supported },
    { id: 'or.crew.design', title: () => t('de_title'), icon: 'or-crew', run: () => openDesign({ projectId: store.workspace(wb.currentKey())?.projectId }), when: () => supported() && !!store.projects().length },
    { id: 'or.crew.import', title: () => t('im_title'), icon: 'or-crew', run: () => openImport({ projectId: store.workspace(wb.currentKey())?.projectId }), when: () => supported() && !!store.projects().length },
    { id: 'or.proposals', title: () => t('pr_cmd'), icon: 'or-crew', run: () => openCrews(), when: supported, side: () => proposals.pending().length > 0, badge: () => proposals.pending().length },
    { id: 'or.crew.assign', title: () => t('or_crAssignMission'), icon: 'or-crew', run: () => assign(), when: () => supported() && !!store.projects().length },
    { id: 'or.unused', title: () => t('or_unCmd'), icon: 'or-moon', run: openUnused, when: supported, side: () => unusedCount() > 0, badge: unusedCount },
    { id: 'or.office', title: () => t('or_crCmdOffice'), icon: 'or-crew', run: () => openOffice(open().id), when: () => !!open() },
  );
  sidebar.menuExtensions.project.push((row) => (row.id === 'folders' ? [] : [
    { needs: 'owner', label: t('or_crAssignMission'), icon: 'or-crew', action: () => assign({ projectId: row.id }) },
    { needs: 'owner', label: t('de_title'), icon: 'or-crew', action: () => openDesign({ projectId: row.id }) },
    { label: t('or_crTitle'), icon: 'or-crew', action: () => openCrews({ tab: 'missions', project: row.id }) },
  ]));
  noticeOpeners.push((n) => { if (n.code !== 'crew.releaseSoon') return false; openUnused(); return true; });
  noticeOpeners.push((n) => { if (!/^proposal\./.test(n.code || '')) return false; proposals.load().then(() => proposals.openProposal(n.params?.id)); return true; });
  proposals.on('proposals', () => tools.render());
  // What asks for a decision, or says how a mission ended, is answered in its office.
  noticeOpeners.push((n) => {
    if (!/^(crew\.approve$|mission\.)/.test(n.code || '') || !data.missions.has(n.params?.mission)) return false;
    openOffice(n.params.mission);
    return true;
  });
  openers.mission = openOffice;
  Object.assign(sidebar.scopeCommands, { crews: () => openCrews(), assign: () => assign() });
  data.start();
  if (isOwner()) proposals.start();
  startUnused();
}
