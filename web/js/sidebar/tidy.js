// What can be done with the workspaces of agents from their scope: archive those nobody needs any
// more, and keep one as the user's own.
import * as store from '../core/store.js';
import { post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import * as wb from '../workbench/index.js';

export async function archiveAll(ids) {
  const n = ids.length;
  if (!n || !await askDialog({ title: t(n === 1 ? 'scp_tidyTitleOne' : 'scp_tidyTitle', { n }), body: t('scp_tidyBody'), okLabel: t('scp_tidyOk') })) return;
  let done = 0;
  let trouble = null;
  // One after the other: each one ends sessions.
  for (const id of ids) {
    const ws = store.workspace(id);
    if (!ws || ws.status !== 'ready') continue;
    // It may have been put to work, or need the user, since the menu was opened.
    if (store.sessionsOf(id).some((s) => s.state === 'busy' || store.needsYou(s))) continue;
    wb.suspendWorkspace(id);
    try {
      store.upsertWorkspace(await post('workspaces/archive', { id }, { timeout: 30000 }));
      done += 1;
    } catch (e) {
      wb.resumeWorkspace(id);
      trouble = e;
    }
  }
  refresh('sessions');
  if (trouble) fail(trouble);
  if (done) toast(t(done === 1 ? 'scp_tidiedOne' : 'scp_tidied', { n: done }));
}

export async function setAdopted(ws, adopted) {
  const change = store.optimistic(ws.id, { adopted });
  try {
    change.commit(await post('workspaces/update', { id: ws.id, adopted }));
    toast(t(adopted ? 'scp_kept' : 'scp_gaveBack', { name: ws.name }));
  } catch (e) {
    change.rollback();
    fail(e);
  }
}
