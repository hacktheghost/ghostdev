// Keyboard shortcuts, from the app and from inside the terminal frames alike.
import { settings } from '../core/settings.js';
import { closeMenu, closePopovers } from '../ui/menu.js';
import { IS_MAC, isMod } from '../core/platform.js';
import * as wb from '../workbench/index.js';
import { closePalette, openPalette, paletteOpen } from '../palette/index.js';
import { closeSessions } from '../sessions/actions.js';
import { COMMANDS } from './commands.js';

const ARROWS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };

// Shortcuts stay quiet while a dialog that needs an answer is open.
const blocked = () => !!document.querySelector('dialog[open]:not(#palette):not(#sessions):not(#peek)');

function consume(e) {
  e.preventDefault();
  e.stopPropagation();
}

function dismissTransient({ keepPeek } = {}) {
  closeMenu();
  closePopovers();
  closePalette();
  closeSessions();
  if (!keepPeek) document.getElementById('peek')?.close();
}

function openSwitcher(e) {
  if (blocked()) return;
  consume(e);
  if (paletteOpen()) { closePalette(); return; }
  dismissTransient();
  openPalette();
}

export function onShortcut(e) {
  if (e.isComposing) return;
  const inTerminal = e.target?.ownerDocument !== document;
  if (isMod(e) && !e.altKey && !e.shiftKey && e.code === 'KeyK') {
    // On other systems Ctrl+K is also "delete to end of line"; a setting gives it back.
    if (!IS_MAC && settings.passCtrlK && inTerminal) return;
    openSwitcher(e);
    return;
  }
  // Ctrl+Alt+arrows snaps the focused window; without one the keys go to the terminal.
  // (AltGr reads as Ctrl+Alt on Windows keyboards.)
  if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && ARROWS[e.key] && !e.getModifierState?.('AltGraph')) {
    const snap = COMMANDS.find((c) => c.arrow === ARROWS[e.key]);
    if (blocked() || !snap?.when()) return;
    consume(e);
    dismissTransient();
    snap.run();
    return;
  }
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  if (!e.shiftKey && e.code === 'KeyK') { openSwitcher(e); return; }
  if (blocked()) return;

  if (!e.shiftKey) {
    if (ARROWS[e.key]) {
      // Only taken when there is a pane that way; shells use Alt+arrows to jump words.
      if (wb.focusDirection(ARROWS[e.key])) consume(e);
      return;
    }
    const digit = /^Digit([1-9])$/.exec(e.code);
    if (digit) {
      consume(e);
      dismissTransient();
      wb.goto(Number(digit[1]));
      return;
    }
    if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
      consume(e);
      dismissTransient();
      wb.cycle(e.code === 'BracketLeft' ? -1 : 1);
      return;
    }
  }
  const code = e.code === 'IntlBackslash' ? 'Backslash' : e.code;
  const command = COMMANDS.find((c) => c.key && c.key.code === code && !!c.key.shift === e.shiftKey);
  if (!command || (command.passthrough && !command.when())) return;
  consume(e);
  if (command.when && !command.when()) return;
  dismissTransient({ keepPeek: command.id === 'sessions.next' });
  command.run();
}
