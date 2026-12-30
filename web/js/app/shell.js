// The frame around the workbench: sidebar (a drawer on small screens), resizable columns and
// the visual viewport, so the on-screen keyboard never covers the terminal.
import { $ } from '../core/dom.js';
import { readStore, settings, saveSetting, writeStore } from '../core/settings.js';
import * as store from '../core/store.js';
import { anyDialogOpen } from '../ui/dialog.js';
import { coarsePointer, narrow } from '../terminal/keybar.js';
import { resizer } from '../ui/resizer.js';
import * as sidebar from '../sidebar/index.js';
import * as wb from '../workbench/index.js';

const SIDEBAR = [208, 440];
const RIGHT_MIN = 280;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const FIRST_KEY = 'ghost.dev.firstSteps';
let drawer = false;

const setVar = (name, px) => document.documentElement.style.setProperty(name, Math.round(px) + 'px');

function applySidebar() {
  const open = narrow.matches ? drawer : settings.sidebarOpen;
  document.body.classList.toggle('sidebar-open', open);
  document.body.classList.toggle('drawer-open', narrow.matches && drawer);
  $('sidebar').inert = !open;
  $('nav-toggle').setAttribute('aria-expanded', String(open));
  $('scrim').hidden = !(narrow.matches && drawer);
  $('center').inert = (narrow.matches && drawer) || document.body.classList.contains('sheet-open');
  $('sidebar-resize').hidden = narrow.matches || !open;
  requestAnimationFrame(() => wb.render());
}

export function toggleSidebar() {
  if (narrow.matches) {
    drawer = !drawer;
    applySidebar();
    if (drawer) sidebar.focus();
    else $('nav-toggle').focus({ preventScroll: true });
    return;
  }
  const open = !settings.sidebarOpen;
  const hadFocus = $('sidebar').contains(document.activeElement);
  saveSetting('sidebarOpen', open);
  applySidebar();
  if (!open && hadFocus) wb.focusTerminal();
}

export function closeDrawer() {
  if (!drawer) return;
  const hadFocus = $('sidebar').contains(document.activeElement);
  drawer = false;
  applySidebar();
  if (hadFocus) $('nav-toggle').focus({ preventScroll: true });
}

export function revealSidebar() {
  if (narrow.matches ? !drawer : !settings.sidebarOpen) toggleSidebar();
  else sidebar.focus();
}

const maxRight = () => Math.max(RIGHT_MIN, window.innerWidth * 0.6);

// The app is as big as the part of the screen that can be seen. While a keyboard slides in the
// browser may report every step: one change per frame, so a terminal is not laid out (and its
// program not told) more often than that is shown.
const tallest = new Map(); // by width: the height without a keyboard
let fitting = 0;
export function fitViewport() {
  const vv = window.visualViewport;
  if (!vv || vv.scale > 1.01) return;
  const root = document.documentElement;
  const height = Math.round(vv.height), width = Math.round(vv.width);
  tallest.set(width, Math.max(height, tallest.get(width) || 0));
  root.style.setProperty('--app-height', vv.height + 'px');
  root.style.setProperty('--app-top', vv.offsetTop + 'px');
  // Browser bars come and go by some 60 px; no keyboard is under 120.
  root.classList.toggle('keyboard-open', coarsePointer.matches && tallest.get(width) - height > 120);
}
const fitSoon = () => { if (!fitting) fitting = requestAnimationFrame(() => { fitting = 0; fitViewport(); }); };

export function init() {
  setVar('--sidebar-width', clamp(settings.sidebarWidth, ...SIDEBAR));
  setVar('--right-width', clamp(settings.rightWidth, RIGHT_MIN, maxRight()));
  $('nav-toggle').addEventListener('click', toggleSidebar);
  // On phones the workspace name in the bar is a second way into the drawer.
  $('nav-title').addEventListener('click', toggleSidebar);
  $('skip').addEventListener('click', (e) => { e.preventDefault(); wb.focusTerminal(); });
  $('scrim').addEventListener('click', closeDrawer);
  $('sidebar').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawer && !e.defaultPrevented) { e.preventDefault(); closeDrawer(); $('nav-toggle').focus(); }
  });

  let sidebarWidth = settings.sidebarWidth;
  resizer($('sidebar-resize'), {
    onMove: (e) => { sidebarWidth = clamp(e.clientX - $('sidebar').getBoundingClientRect().left, ...SIDEBAR); setVar('--sidebar-width', sidebarWidth); },
    onEnd: () => saveSetting('sidebarWidth', sidebarWidth),
    onStep: (n) => { sidebarWidth = clamp($('sidebar').offsetWidth + n * 16, ...SIDEBAR); setVar('--sidebar-width', sidebarWidth); },
    onReset: () => { sidebarWidth = 264; setVar('--sidebar-width', sidebarWidth); saveSetting('sidebarWidth', sidebarWidth); },
  });
  let rightWidth = settings.rightWidth;
  const setRight = (px) => { rightWidth = clamp(px, RIGHT_MIN, maxRight()); setVar('--right-width', rightWidth); };
  resizer($('right-resize'), {
    onMove: (e) => setRight($('right').getBoundingClientRect().right - e.clientX),
    onEnd: () => saveSetting('rightWidth', rightWidth),
    // The panel is on the right, so the left arrow makes it wider.
    onStep: (n) => setRight($('right').offsetWidth - n * 16),
    onReset: () => { setRight(380); saveSetting('rightWidth', rightWidth); },
  });

  narrow.addEventListener('change', () => { drawer = false; applySidebar(); });
  applySidebar();
  // Nothing to work on yet: the first steps are in the drawer, and a phone would only show an
  // empty shell. Once per browser; whoever wants just the shell closes it.
  const offerFirst = () => {
    const { loaded, workspaces, supported } = store.data;
    if (!loaded.workspaces || !loaded.projects) return;
    for (const stop of waiting) stop();
    if (!supported || workspaces.size || !narrow.matches || readStore(FIRST_KEY)) return;
    writeStore(FIRST_KEY, true);
    if (!drawer && !anyDialogOpen()) toggleSidebar();
  };
  const waiting = [store.on('workspaces', offerFirst), store.on('projects', offerFirst)];

  fitViewport();
  window.visualViewport?.addEventListener('resize', fitSoon);
  window.visualViewport?.addEventListener('scroll', fitSoon);
}
