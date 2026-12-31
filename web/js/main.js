// The app. The shell renders from what the browser remembers, then the server fills it.
// Loaded by start.js, once the sign-in (when the server has one) is behind.
import { $ } from './core/dom.js';
import { post } from './core/api.js';
import * as store from './core/store.js';
import { startLive } from './core/live.js';
import { applyI18n, onLang } from './i18n/index.js';
import { initBackground } from './core/background.js';
import { initTheme } from './core/theme.js';
import { initFx } from './fx/index.js';
import { initExternalLinks } from './core/external.js';
import { closeMenu, closePopovers, initMenus, releaseFrame, setTerminalFocus } from './ui/menu.js';
import { fail } from './ui/toast.js';
import { initKeybar, onStickyInput, onStickyKey, showKeybarFor } from './terminal/keybar.js';
import * as wb from './workbench/index.js';
import { covered } from './terminal/frames.js';
import * as sidebar from './sidebar/index.js';
import * as sideTools from './sidebar/tools.js';
import * as topbar from './topbar/index.js';
import * as inbox from './topbar/inbox.js';
import * as panels from './panels/host.js';
import * as sessions from './sessions/actions.js';
import * as workspaces from './workspaces/actions.js';
import { openNewSession, startable } from './workspaces/new-session.js';
import { openNewWorkspace, setAddProject } from './workspaces/new-dialog.js';
import { openAddProject, openFolder } from './workspaces/projects.js';
import * as shell from './app/shell.js';
import * as attention from './app/attention.js';
import * as restore from './app/restore.js';
import { relabelStopped, stoppedNote, stoppedView } from './sessions/stopped.js';
import { initResume } from './settings/resume.js';
import * as commands from './app/commands.js';
import * as controls from './settings/controls.js';
import { initSetupCard } from './settings/setup-card.js';
import { onShortcut } from './app/keys.js';
import { openPalette, remember } from './palette/index.js';
import { registerServiceWorker } from './app/pwa.js';
import * as auth from './app/auth.js';
import * as people from './settings/people.js';
import * as machines from './machines/index.js';
import { initUpdate } from './app/update.js';
import { initSetup, openSetup } from './setup/index.js';

applyI18n();
initTheme();
initBackground();
initFx();
initMenus();
initExternalLinks();
setTerminalFocus(() => wb.focusTerminal());
setAddProject(openAddProject);

// Keys typed on the on-screen bar go to the focused terminal, or through the API when its
// frame is not reachable yet.
initKeybar(() => {
  const session = wb.activeSession();
  if (!session) return null;
  return {
    term: wb.activeTerm(),
    send: (payload) => post('sessions/send', { s: session, ...payload }).catch(fail),
  };
});

wb.init({
  actions: {
    terminalMenu: workspaces.terminalMenu,
    createTerminal: workspaces.createTerminal,
    retry: workspaces.retry,
    remove: workspaces.remove,
    restore: workspaces.restore,
    renameSession: sessions.renameSession,
    killSession: sessions.killSession,
    peek: sessions.peek,
    stoppedView,
    stoppedNote,
    allSessions: sessions.allSessions,
    newWorkspace: () => openNewWorkspace(),
    newSession: () => openNewSession(),
    canStartAgent: () => startable().length > 0,
    addProject: openAddProject,
    setup: openSetup,
    openFolder: () => openFolder({ onAdded: (p) => openNewWorkspace({ projectId: p.id }) }),
    palette: openPalette,
  },
  terminalHooks: {
    key: onShortcut,
    stickyKey: onStickyKey,
    stickyInput: onStickyInput,
    // A click inside a terminal does not reach this document's handlers.
    pointerDown: () => {
      closeMenu();
      closePopovers();
      shell.closeDrawer();
      attention.unlockSound();
    },
  },
});

shell.init();
commands.init();
sidebar.init({ onNavigate: shell.closeDrawer });
sideTools.init({ onNavigate: shell.closeDrawer });
inbox.init();
panels.init({ onChange: () => topbar.renderChrome() });
topbar.init();
controls.init({ shortcutList: commands.shortcutList, onFontSize: () => wb.applyFontSize() });
initResume();
attention.init();
restore.init();
people.init();
auth.init();
initSetupCard();

document.addEventListener('keydown', onShortcut, true);

for (const event of ['rendered', 'select', 'focus']) wb.onWorkbench(event, () => showKeybarFor(!!wb.activeSession() && !store.lost(wb.activeSession()) && !covered(wb.activeTab().id)));

// Remember where the user goes, so the palette lists it first.
wb.onWorkbench('select', (key) => { if (key !== wb.SESSIONS) remember('ws:' + key); });
wb.onWorkbench('focus', () => { const name = wb.activeSession(); if (name) remember('s:' + name); });

// An open popover holds the keyboard (Escape must close it, never reach a terminal behind);
// closed by a terminal click or Escape, it gives the keyboard back to the terminal.
for (const pop of document.querySelectorAll('.pop')) {
  pop.tabIndex = -1;
  pop.addEventListener('beforetoggle', (e) => { if (e.newState === 'open') releaseFrame(); });
  pop.addEventListener('toggle', (e) => {
    if (e.newState === 'open') {
      if (!pop.contains(document.activeElement)) pop.focus({ preventScroll: true });
      return;
    }
    const at = document.activeElement;
    // With nothing to restore, focus can still be inside the popover that just hid.
    if (at === document.body || pop.contains(at) || at?.matches('[popovertarget]')) wb.focusTerminal();
  });
}

onLang(() => {
  wb.relabel();
  sidebar.render();
  sideTools.render();
  topbar.relabel();
  panels.relabel();
  inbox.renderBadge();
  restore.relabel();
  relabelStopped();
  controls.syncSettings();
});

store.on('agents', () => topbar.renderChrome());
startLive();
machines.init();
initUpdate();
initSetup();
registerServiceWorker();
document.documentElement.dataset.ready = 'true';
$('boot-error')?.remove();
setTimeout(() => $('boot-splash')?.remove(), 400);
