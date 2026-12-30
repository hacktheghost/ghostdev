// What windows can do (minimise, maximise, snap, arrange, cycle, move tabs) and the menus
// that offer it. `host` is the workbench: its layout, desktop and tab operations.
import { keyLabel } from '../../core/platform.js';
import { t } from '../../i18n/index.js';
import { openMenu } from '../../ui/menu.js';
import * as W from '../../layout/windows.js';

export function createWindowActions(host) {
  const state = () => host.layout().win;
  const get = (id) => (id ? W.byId(state(), id) : W.top(state()));
  // An arrangement the user changed is what tiles are built from next time.
  const changed = () => { state().touched = true; host.commit(); };
  const done = () => { host.commit(); host.focusContent(); };

  function raise(id) {
    if (W.raise(state(), id)) host.commit();
  }

  function minimize(id) {
    const win = get(id);
    if (!win) return;
    win.min = true;
    done();
  }

  function restore(id) {
    const win = get(id);
    if (!win) return;
    win.min = false;
    W.raise(state(), win.id);
    done();
  }

  // A taskbar button: the focused window minimises, any other comes to the front.
  function toggle(id) {
    const win = get(id);
    if (win && !win.min && W.top(state()) === win) minimize(id);
    else restore(id);
  }

  function place(id, patch) {
    const win = get(id);
    if (!win) return;
    Object.assign(win, patch, { min: false });
    W.raise(state(), win.id);
    changed();
    host.focusContent();
  }

  const toggleMax = (id) => { const win = get(id); if (win) place(win.id, { max: !win.max }); };
  const snap = (zone, id) => place(id, zone === 'max' ? { max: true } : { snap: zone, max: false });

  // Win+arrow: left and right halves, quarters, maximise, restore, minimise.
  function snapKey(dir) {
    const win = get();
    if (!win) return;
    if (W.snapStep(win, dir) === 'min') minimize(win.id);
    else place(win.id, {});
  }

  function close(id) {
    const win = get(id);
    if (!win) return;
    for (const tab of [...win.tabs]) host.closeTab(tab);
    host.focusContent();
  }

  // Forwards raises the window at the bottom of the stack; backwards sends the top one there.
  function cycle(step) {
    const s = state();
    if (!s.z.length) return;
    if (step > 0) {
      W.raise(s, s.z[0]);
    } else {
      const top = W.top(s);
      if (top) W.lower(s, top.id);
    }
    const next = W.byId(s, s.z[s.z.length - 1]);
    next.min = false;
    done();
  }

  // Minimises everything; a second time brings back what it minimised.
  function showDesktop() {
    const s = state();
    const shown = s.list.filter((w) => !w.min);
    if (shown.length) {
      s.stashed = shown.map((w) => w.id);
      for (const win of shown) win.min = true;
    } else {
      const back = s.stashed?.length ? s.list.filter((w) => s.stashed.includes(w.id)) : s.list;
      for (const win of back.length ? back : s.list) win.min = false;
      s.stashed = null;
    }
    done();
  }

  const arrange = (how) => () => {
    if (!state().list.length) return;
    how(state(), host.desk());
    done();
  };

  function focusDirection(dir) {
    const from = get();
    const next = from && W.neighbour(state(), host.desk(), from.id, dir);
    if (!next) return false;
    W.raise(state(), next.id);
    done();
    return true;
  }

  function detach(tabId) {
    const win = W.byTab(state(), tabId);
    if (!win || win.tabs.length < 2) return;
    const desk = host.desk();
    const r = W.rectOf(win, desk);
    W.detachTab(state(), tabId, W.clampRect({ x: r.x + 32, y: r.y + 32, w: r.w, h: r.h }, desk));
    changed();
    host.focusContent();
  }

  function detachAt(tabId, rect) {
    const win = W.detachTab(state(), tabId, rect);
    changed();
    return win;
  }

  function merge(tabId, winId, index) {
    if (W.mergeTab(state(), tabId, winId, index)) changed();
  }

  function reorder(tabId, index) {
    const win = W.byTab(state(), tabId);
    if (win && W.moveWithin(win, tabId, index)) done();
  }

  function keyboard(kind, id) {
    const win = get(id);
    if (!win) return;
    if (win.min) restore(win.id);
    host.keyboard(win.id, kind);
  }

  // ---- menus ----
  function windowItems(id) {
    const win = get(id);
    if (!win) return [];
    const tab = host.tabItems(win.active);
    const zone = (to, label, glyph, keys) => ({ label, icon: glyph, hint: keys && keyLabel(keys), action: () => snap(to, win.id) });
    return [
      tab.rename,
      tab.peek,
      tab.attach,
      '-',
      tab.newHere && { label: t('win_newTerminalHere'), icon: 'plus', action: () => host.newTabIn(win.id) },
      win.tabs.length > 1 && { label: t('win_moveToNew'), icon: 'win-restore', action: () => detach(win.active) },
      '-',
      zone('left', t('win_snapLeft'), 'left', 'Ctrl+Alt+Left'),
      zone('right', t('win_snapRight'), 'right', 'Ctrl+Alt+Right'),
      zone('tl', t('win_snapTL'), 'blank'),
      zone('tr', t('win_snapTR'), 'blank'),
      zone('bl', t('win_snapBL'), 'blank'),
      zone('br', t('win_snapBR'), 'blank'),
      '-',
      { label: t(win.max ? 'win_restore' : 'win_maximize'), icon: win.max ? 'win-restore' : 'win-max', hint: keyLabel('Alt+Z'), action: () => toggleMax(win.id) },
      win.min
        ? { label: t('win_restore'), icon: 'win-restore', action: () => restore(win.id) }
        : { label: t('win_minimize'), icon: 'win-min', action: () => minimize(win.id) },
      { label: t('win_move'), icon: 'blank', action: () => keyboard('move', win.id) },
      { label: t('win_resize'), icon: 'blank', action: () => keyboard('resize', win.id) },
      '-',
      { label: t('win_showInTiles'), icon: 'tiles', action: () => host.showInTiles(win.active) },
      { label: t('win_close'), icon: 'x', hint: keyLabel('Alt+Shift+X'), action: () => close(win.id) },
      tab.kill,
    ];
  }

  const windowMenu = (id, ...at) => openMenu(windowItems(id), ...at);

  function tabMenu(tabId, ...at) {
    const win = W.byTab(state(), tabId);
    if (!win) return;
    if (win.tabs.length === 1) {
      windowMenu(win.id, ...at);
      return;
    }
    const tab = host.tabItems(tabId);
    const i = win.tabs.indexOf(tabId);
    openMenu([
      tab.rename,
      tab.peek,
      tab.attach,
      '-',
      { label: t('win_moveToNew'), icon: 'win-restore', action: () => detach(tabId) },
      i > 0 && { label: t('moveLeft'), icon: 'left', action: () => reorder(tabId, i - 1) },
      i < win.tabs.length - 1 && { label: t('moveRight'), icon: 'right', action: () => reorder(tabId, i + 1) },
      '-',
      { label: t(tab.kill ? 'closeTab' : 'closeTabShort'), icon: 'x', hint: keyLabel('Alt+W'), action: () => host.closeTab(tabId) },
      { label: t('closeOtherTabs'), icon: 'blank', action: () => win.tabs.filter((x) => x !== tabId).forEach((x) => host.closeTab(x)) },
      tab.kill,
    ], ...at);
  }

  return {
    raise, minimize, restore, toggle, toggleMax, snap, snapKey, close, cycle, showDesktop,
    cascade: arrange(W.cascade), grid: arrange(W.tileAll),
    focusDirection, detach, detachAt, merge, reorder, keyboard, windowMenu, tabMenu,
  };
}
