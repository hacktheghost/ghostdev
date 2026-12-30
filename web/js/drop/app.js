// Where files can be given besides terminals and message boxes: a workspace of the sidebar, the
// command list and the on-screen keys; and what the inbox says about requests.
import { COMMANDS } from '../app/commands.js';
import { t } from '../i18n/index.js';
import { noticeOpeners, noticeTexts } from '../topbar/inbox.js';
import { failTexts } from '../ui/toast.js';
import { setAttach } from '../terminal/keybar.js';
import * as sidebar from '../sidebar/index.js';
import { rowDecorators } from '../sidebar/rows.js';
import { agentSession } from '../sessions/send.js';
import { sessionLabel } from '../sessions/labels.js';
import * as store from '../core/store.js';
import * as wb from '../workbench/index.js';
import { attachTo, clip, dropZone, frameOf, limits, pickFor, sayError } from './index.js';
import { answer, init as initRequests, offers, openAll, requests } from './requests.js';
import { addToSection, onShown } from '../settings/surface.js';
import { bytes } from '../core/format.js';
import { h, setText } from '../core/dom.js';
import { atLeast } from '../core/role.js';

// Files dropped on a workspace are for its agent; without one they are kept in the workspace.
function rowZone(row) {
  if (row.type === 'session' && row.info?.name) return { session: row.info.name, to: () => sessionLabel(row.info.name), anchor: frameOf(row.info.name) };
  if (row.type !== 'workspace' || !['ready', undefined].includes(row.ws.status)) return null;
  const session = agentSession(row.ws.id)?.name;
  return session ? { session, to: () => sessionLabel(session), anchor: frameOf(session) } : { workspace: row.ws.id, to: () => row.ws.name };
}

export function init() {
  clip();
  if (!atLeast('editor')) limits.enabled = false; // before anything asks, and the server is not asked
  const known = new WeakSet();
  rowDecorators.push((node) => {
    if (known.has(node)) return;
    known.add(node);
    dropZone(node.el, () => rowZone(node.row));
  });
  sidebar.menuExtensions.workspace.push((row) => (limits.enabled && rowZone(row) ? [{ needs: 'editor', label: t('drop_attach'), icon: clip(), action: () => pickFor(rowZone(row)) }] : []));
  sidebar.render();
  setAttach(() => { if (wb.activeSession()) attachTo(wb.activeSession()); });
  COMMANDS.push(
    { id: 'files.attach', title: () => t('drop_cmdAttach'), icon: clip(), run: () => attachTo(wb.activeSession()), when: () => !!wb.activeSession() && limits.enabled },
    { id: 'files.requests', title: () => t('cmd_requests'), icon: 'inbox', run: openAll, when: () => requests().length + offers().length > 0 },
  );
  noticeTexts.push((n) => {
    if (n.code !== 'files.request' && n.code !== 'files.offer') return null;
    const p = n.params || {};
    return { title: n.title, body: n.code === 'files.request' ? t('drop_nRequest', { what: p.what || '' }) : t('drop_nOffer', { names: p.names || '' }) };
  });
  // The notice leads to the question itself while it is open.
  noticeOpeners.push((n) => {
    if (n.code !== 'files.request' || !requests().some((r) => r.id === n.params?.id)) return false;
    if (n.session && store.session(n.session)) wb.openSession(n.session, { focus: false });
    answer(n.params.id);
    return true;
  });
  failTexts.push((e) => (/^drops\./.test(e?.data?.code || '') ? sayError(e) : null));
  const note = h('p', { class: 'field-hint', id: 'set-drop-limits' });
  addToSection('files', note);
  onShown('files', () => setText(note, limits.enabled ? t('drop_setting', { folder: limits.folder, max: bytes(limits.file), total: bytes(limits.total) }) : t('drop_e_off')));
  initRequests({ onRendered: (fn) => wb.onWorkbench('rendered', fn) });
}
