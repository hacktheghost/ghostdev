// Everything that changes a workspace: create, rename, unread, note, archive, restore,
// delete (with the dirty/unmerged confirmations) and extra terminals.
import { atLeast } from '../core/role.js';
import * as store from '../core/store.js';
import { get, post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { agentMark } from '../agents/index.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { fail, toast } from '../ui/toast.js';
import { agentsFor, machineOf } from '../machines/index.js';
import * as wb from '../workbench/index.js';

// `branchHint` names the optimistic row when the server is left to pick the branch.
export async function createWorkspace(params, { branchHint } = {}) {
  const machine = params.machine || machineOf(params.projectId);
  const id = 'tmp-' + Math.random().toString(36).slice(2, 8) + (machine ? '@' + machine : '');
  const kind = params.kind || (params.projectId ? 'worktree' : 'dir');
  const previous = wb.currentKey();
  store.addTemp({
    id, projectId: params.projectId || null, name: params.name || store.agentName(params.agent), kind, loose: !!params.loose, path: params.path || null,
    branch: kind === 'worktree' ? params.branch || branchHint || null : null, base: kind === 'worktree' ? params.base : null,
    parentId: params.parentId || null, groupId: null, agent: params.agent && params.agent !== 'shell' ? params.agent : null,
    status: 'creating', step: kind === 'worktree' ? 'fetch' : 'agent',
    error: null, created: Date.now(), lastActive: Date.now(), unread: false, note: '', git: null,
  });
  wb.markCreated(id);
  wb.select(id, { focus: false });
  try {
    const ws = await post('workspaces/create', params, { timeout: 60000 });
    store.adopt(id, ws);
    refresh('sessions');
    return { ok: true, workspace: ws };
  } catch (error) {
    if (wb.currentKey() === id) wb.select(previous, { focus: false });
    store.dropTemp(id);
    return { ok: false, error };
  }
}

export async function createTerminal(workspaceId, agent, { groupId, prompt, permission, model, resume } = {}) {
  try {
    const { session } = await post('workspaces/terminal', { id: workspaceId, agent, prompt, permission, model, resume }, { timeout: 30000 });
    wb.adoptSession(workspaceId, session, agent, groupId);
    refresh('sessions');
    return true;
  } catch (e) {
    explain(e, workspaceId);
    return false;
  }
}

// Refusals the server explains with a flag, said in the user's language with a way out.
function explain(e, workspaceId) {
  if (e.status !== 409) return fail(e);
  if (e.archived) return toast(t('termArchived'), 'error', { action: t('restore'), onAction: () => restore(workspaceId) });
  if (e.creating) return toast(t('termCreating'), 'error');
  if (e.missing) return toast(t('termMissing'), 'error');
  const other = e.id && store.workspace(e.id);
  if (other) return toast(t('folderTaken'), 'error', { action: t('openNamed', { name: other.name }), onAction: () => wb.select(other.id) });
  return fail(e);
}

// The workspace's own agent first, then the others, then a plain shell.
export function terminalItems(workspaceId, groupId) {
  const ws = store.workspace(workspaceId);
  const agents = agentsFor(workspaceId).filter((a) => a.available);
  const list = agents.length ? agents : [{ id: 'shell', name: 'Shell' }];
  const ordered = [...list].sort((a, b) => (a.id === ws?.agent ? -1 : b.id === ws?.agent ? 1 : a.id === 'shell' ? 1 : b.id === 'shell' ? -1 : 0));
  const items = ordered.map((a) => ({
    label: a.id === 'shell' ? t('shellTerminal') : a.name,
    ...(a.id === 'shell' ? { icon: 'terminal' } : { lead: agentMark(a.id) }),
    action: () => createTerminal(workspaceId, a.id, { groupId }),
  }));
  const own = agents.find((a) => a.id === ws?.agent && a.resumeArgs);
  if (own) items.push('-', { label: t('resumeAgent', { agent: own.name }), icon: 'restore', action: () => createTerminal(workspaceId, own.id, { groupId, resume: true }) });
  return items;
}

export function terminalMenu(workspaceId, anchor, groupId) {
  openMenu(terminalItems(workspaceId, groupId), anchor);
}

export async function rename(id, name) {
  const next = name.trim().slice(0, 60);
  if (!next || store.isTemp(id) || next === store.workspace(id)?.name) return;
  const change = store.optimistic(id, { name: next });
  try {
    change.commit(await post('workspaces/update', { id, name: next }));
  } catch (e) {
    change.rollback();
    fail(e);
  }
}

export async function setUnread(id, unread) {
  // Refused at once for a Viewer, and taking it back would lead here again, without end.
  if (!atLeast('editor')) return;
  if (store.isTemp(id) || !store.workspace(id) || store.workspace(id).unread === unread) return;
  const change = store.optimistic(id, { unread });
  try {
    change.commit(await post('workspaces/update', { id, unread }));
  } catch (e) {
    change.rollback();
  }
}

export async function setNote(id, note) {
  const change = store.optimistic(id, { note });
  try {
    change.commit(await post('workspaces/update', { id, note }));
    return true;
  } catch (e) {
    change.rollback();
    fail(e);
    return false;
  }
}

export async function archive(id) {
  const ws = store.workspace(id);
  if (!ws || store.isTemp(id)) return;
  const running = store.sessionsOf(id).length;
  if (running) {
    const ok = await askDialog({
      title: t('archiveTitle', { name: ws.name }),
      body: t(running === 1 ? 'archiveBodyOne' : 'archiveBody', { n: running }),
      okLabel: t('archiveWorkspace'),
    });
    if (!ok) return;
  }
  const change = store.optimistic(id, { status: 'archived' });
  wb.suspendWorkspace(id);
  try {
    change.commit(await post('workspaces/archive', { id }, { timeout: 30000 }));
    for (const s of store.sessionsOf(id)) store.dropSession(s.name);
    refresh('sessions');
    toast(t('archivedToast', { name: ws.name }), 'info', { action: t('undo'), onAction: () => restore(id) });
  } catch (e) {
    change.rollback();
    wb.resumeWorkspace(id);
    fail(e);
  }
}

export async function restore(id) {
  const change = store.optimistic(id, { status: 'ready' });
  try {
    change.commit(await post('workspaces/restore', { id }, { timeout: 60000 }));
    wb.resumeWorkspace(id);
    wb.select(id);
    refresh('workspaces');
  } catch (e) {
    change.rollback();
    explain(e, id);
  }
}

// Branches the server never deletes: the base and the usual default ones.
function isBaseBranch(ws) {
  const project = store.project(ws.projectId);
  return [ws.base, project?.defaultBase, 'main', 'master'].some((b) => b && (b === ws.branch || b === 'origin/' + ws.branch));
}

// How many files a forced delete would discard, counted as the server counts them.
async function uncommittedFiles(ws) {
  try {
    const status = await get('git/status', { ws: ws.id, fresh: 1 }, { timeout: 15000 });
    return status.totals?.files || 0;
  } catch (e) {
    return ws.git?.changed || 0;
  }
}

// The server refuses to lose work. One dialog says everything that would be lost.
async function askToForce(ws, e) {
  const submodules = !!e.dirty && /submodule/i.test(e.message);
  const files = e.dirty && !submodules ? await uncommittedFiles(ws) : 0;
  const reasons = [
    submodules && t('submodulesReason'),
    e.dirty && !submodules && (files ? t(files === 1 ? 'discardFileOne' : 'discardFiles', { n: files }) : t('discardChanges')),
    e.unmerged && t(e.commits === 1 ? 'loseCommitOne' : 'loseCommits', { n: e.commits }),
  ].filter(Boolean);
  const okKey = e.dirty && e.unmerged ? 'discardAllAndDelete' : submodules ? 'deleteWorktree' : e.dirty ? 'discardAndDelete' : 'deleteUnmerged';
  return askDialog({
    title: t('forceTitle', { name: ws.name }),
    body: reasons.join(' ') + ' ' + t('forceWarning'),
    okLabel: t(okKey),
    danger: true,
  });
}

// Posts the delete, explaining a refusal and going on only when the user agrees.
// `force` discards uncommitted changes; `forceUnmerged` deletes commits found nowhere else.
async function destroy(ws, deleteBranch) {
  const agreed = { force: false, forceUnmerged: false };
  for (;;) {
    wb.suspendWorkspace(ws.id);
    try {
      await post('workspaces/delete', { id: ws.id, deleteBranch, ...agreed }, { timeout: 60000 });
      break;
    } catch (e) {
      wb.resumeWorkspace(ws.id);
      if (e.status === 409 && e.locked) {
        toast(t('worktreeLocked', { path: ws.path }), 'error');
        return false;
      }
      if (e.status === 409 && e.protected && deleteBranch) {
        const ok = await askDialog({ title: t('protectedTitle', { branch: ws.branch }), body: t('protectedBody'), okLabel: t('keepBranchDelete') });
        if (!ok) return false;
        deleteBranch = false;
        continue;
      }
      if (e.status === 409 && ((e.dirty && !agreed.force) || (e.unmerged && !agreed.forceUnmerged))) {
        if (!await askToForce(ws, e)) return false;
        agreed.force = agreed.force || !!e.dirty;
        agreed.forceUnmerged = agreed.forceUnmerged || !!e.unmerged;
        continue;
      }
      fail(e);
      return false;
    }
  }
  for (const s of store.sessionsOf(ws.id)) store.dropSession(s.name);
  store.removeWorkspace(ws.id);
  refresh('sessions');
  refresh('workspaces', 300);
  return true;
}

export async function remove(id) {
  const ws = store.workspace(id);
  if (!ws || store.isTemp(id)) return;
  if (ws.loose) { // to the user a session, not a workspace
    if (await askDialog({ title: t('killTitle', { name: ws.name }), body: t('killBody'), okLabel: t('killSession'), danger: true })) await destroy(ws, false);
    return;
  }
  if (ws.kind && ws.kind !== 'worktree') {
    const ok = await askDialog({ title: t('forgetTitle', { name: ws.name }), body: t('forgetBody'), okLabel: t('forgetWorkspace'), danger: true });
    if (ok) await destroy(ws, false);
    return;
  }
  const result = await askDialog({
    title: t('deleteTitle', { name: ws.name }),
    body: t('deleteBody'),
    okLabel: t('deleteWorktree'),
    danger: true,
    checkbox: ws.branch && !isBaseBranch(ws) ? {
      label: t('alsoDeleteBranch', { branch: ws.branch }),
      checked: false,
      onChange: (on, button) => { button.textContent = t(on ? 'deleteWorktreeAndBranch' : 'deleteWorktree'); },
    } : undefined,
  });
  if (result) await destroy(ws, !!result.checked);
}

// The server runs the creation again with what it was asked for.
export async function retry(id) {
  const ws = store.workspace(id);
  if (!ws || store.isTemp(id)) return;
  const change = store.optimistic(id, { status: 'creating', step: 'queued', error: null });
  try {
    change.commit(await post('workspaces/retry', { id }, { timeout: 60000 }));
    refresh('sessions');
  } catch (e) {
    change.rollback();
    fail(e);
  }
}
