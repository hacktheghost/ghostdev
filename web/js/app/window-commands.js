// The palette commands and shortcuts of windows mode, and the switch between panes and
// windows. Most only apply while windows are shown, and then only take their keys.
import { keyLabel } from '../core/platform.js';
import { t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';

const any = () => wb.windows.any();
const has = () => wb.windows.has();
const own = (command) => ({ passthrough: true, ...command, hint: command.keys && keyLabel(command.keys) });

// Snapping is on Ctrl+Alt+arrows, which keys.js matches itself (`arrow`).
const snap = (dir, arrow, title, icon) => own({ id: 'win.snap.' + dir, title: () => t(title), icon, arrow: dir, keys: 'Ctrl+Alt+' + arrow, run: () => wb.windows.snap(dir), when: has });

export const windowCommands = [
  {
    id: 'view.mode', key: { code: 'KeyW', shift: true }, hint: keyLabel('Alt+Shift+W'), icon: 'windows',
    title: () => t(wb.layoutMode() === 'windows' ? 'win_toTiles' : 'win_toWindows'),
    run: () => wb.toggleMode(), when: () => wb.canUseWindows(),
  },
  snap('left', 'Left', 'win_snapLeft', 'left'),
  snap('right', 'Right', 'win_snapRight', 'right'),
  snap('up', 'Up', 'win_snapUp', 'win-max'),
  snap('down', 'Down', 'win_snapDown', 'win-min'),
  own({ id: 'win.next', key: { code: 'Backquote' }, keys: 'Alt+Backquote', title: () => t('win_next'), icon: 'windows', run: () => wb.windows.cycle(1), when: any }),
  own({ id: 'win.prev', key: { code: 'Backquote', shift: true }, keys: 'Alt+Shift+Backquote', title: () => t('win_prev'), icon: 'windows', run: () => wb.windows.cycle(-1), when: any }),
  own({ id: 'win.desktop', key: { code: 'KeyD', shift: true }, keys: 'Alt+Shift+D', title: () => t('win_showDesktop'), icon: 'desktop', run: () => wb.windows.showDesktop(), when: any }),
  own({ id: 'win.cascade', key: { code: 'KeyC', shift: true }, keys: 'Alt+Shift+C', title: () => t('win_cascade'), icon: 'windows', run: () => wb.windows.cascade(), when: any }),
  own({ id: 'win.grid', key: { code: 'KeyG', shift: true }, keys: 'Alt+Shift+G', title: () => t('win_grid'), icon: 'tiles', run: () => wb.windows.grid(), when: any }),
  own({ id: 'win.close', key: { code: 'KeyX', shift: true }, keys: 'Alt+Shift+X', title: () => t('win_close'), icon: 'x', run: () => wb.windows.close(), when: has }),
  own({ id: 'win.menu', key: { code: 'KeyM', shift: true }, keys: 'Alt+Shift+M', title: () => t('win_menu'), icon: 'dots', run: () => wb.windows.menu(), when: has }),
  own({ id: 'win.minimize', title: () => t('win_minimize'), icon: 'win-min', run: () => wb.windows.minimize(), when: has }),
  own({ id: 'win.move', title: () => t('win_move'), icon: 'blank', run: () => wb.windows.move(), when: has }),
  own({ id: 'win.resize', title: () => t('win_resize'), icon: 'blank', run: () => wb.windows.resize(), when: has }),
];
