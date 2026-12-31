// Rename, kill and peek, for both loose sessions and workspace terminals.
import * as store from '../core/store.js';
import { post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import * as wb from '../workbench/index.js';
import { looseName, sessionLabel, sessionNameFor } from './labels.js';
import { openPeek, peekNextWaiting } from './peek.js';
import { forgetSessions } from './stopped.js';
import { closeSessionsSheet, openSessionsSheet } from './sheet.js';

export async function renameSession(session, newName, originTabId) {
  const to = sessionNameFor(newName, session);
  if (!to) {
    toast(t('badName'), 'error');
    return;
  }
  try {
    let actual = to;
    if (to !== session) {
      wb.renaming(session);
      try {
        actual = (await post('sessions/rename', { s: session, to })).name;
      } catch (e) {
        // A tab that never attached has no session yet; renaming it locally is enough.
        if (e.status !== 404) throw e;
      }
    }
    wb.renameSession(session, actual, newName, originTabId);
    store.renameSessionLocally(session, actual);
    refresh('sessions');
  } catch (e) {
    fail(e);
  }
  wb.focusTerminal();
}

export async function renameSessionDialog(session) {
  const current = looseName(session);
  const next = await askDialog({ title: t('rename'), field: current, okLabel: t('rename') });
  if (next && next !== current) await renameSession(session, next);
}

export async function killSession(session) {
  if (store.lost(session)) { await forgetSessions([session]); return; } // nothing runs there
  const ok = await askDialog({
    title: t('killTitle', { name: sessionLabel(session) }),
    body: t('killBody'),
    okLabel: t('killSession'),
    danger: true,
  });
  if (!ok) return;
  // Close the tab first: an attached terminal would offer to reconnect and recreate the session.
  wb.closeSession(session);
  try {
    await post('sessions/kill', { s: session });
  } catch (e) {
    // A tab that never attached has no session to kill.
    if (e.status !== 404) fail(e);
  }
  store.dropSession(session);
  refresh('sessions');
}

export const peek = (session) => openPeek(session, { onOpen: (name) => wb.openSession(name) });

export const nextWaiting = () => peekNextWaiting(wb.activeSession(), (name) => wb.openSession(name));

export function allSessions() {
  openSessionsSheet({
    open: (name) => wb.openSession(name),
    isOpen: wb.isOpen,
    peek,
    rename: renameSessionDialog,
    kill: killSession,
  });
}

export const closeSessions = closeSessionsSheet;
