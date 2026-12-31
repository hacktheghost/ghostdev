// The one place that decides which platform the keys belong to, and how shortcuts read in
// menus, the palette, tooltips and the settings list.
const nav = globalThis.navigator;
export const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || '');

const MAC_MODS = { Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧' };
const NAMES = { Left: '←', Right: '→', Up: '↑', Down: '↓', Backslash: '\\', Minus: '-', Backquote: '`', Enter: IS_MAC ? '↩' : 'Enter' };

// 'Alt+Shift+N' reads "⌥⇧N" on a Mac and "Alt Shift N" elsewhere; 'Mod' is the command key.
export function keyLabel(spec) {
  const parts = spec.split('+');
  const key = parts.pop();
  const name = NAMES[key] || key;
  if (IS_MAC) return parts.map((m) => MAC_MODS[m] || m).join('') + name;
  return [...parts.map((m) => (m === 'Mod' ? 'Ctrl' : m)), name].join(' ');
}

// The command key alone: ⌘ on a Mac, Ctrl elsewhere.
export const isMod = (e) => (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
