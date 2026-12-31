// Per-browser preferences, in localStorage. Keys from ghostdev 2 are kept as they were.
import { createEmitter } from './emitter.js';

const KEY = 'ghost.dev.settings';

export function readStore(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (e) {
    return fallback; // storage blocked or corrupt: start fresh
  }
}
export function writeStore(key, value) {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (e) { /* storage blocked or full */ }
}

export const settings = {
  fontSize: null, notifications: false, notifyFinished: false, sound: false, keybar: null, keybarKeys: null, haptics: true, showHidden: false,
  sidebarOpen: true, sidebarWidth: 264, rightOpen: null, rightWidth: 380, rightPanel: null, panelOrder: null,
  passCtrlK: false, lastProject: null, lastAgent: null, lastFolder: '', lastPermission: 'manual', panels: {},
  background: 'deep-field-webb', translucency: null, backgroundDim: 0, layoutDefault: 'auto', lastLayout: 'tiles',
  fxLevel: null, theme: null,
};
Object.assign(settings, readStore(KEY, {}) || {});

const changes = createEmitter();
export const onSetting = (key, fn) => changes.on(key, fn);
export function saveSetting(key, value) {
  settings[key] = value;
  writeStore(KEY, settings);
  changes.emit(key, value);
}

// Settings a panel author can use, namespaced by panel id.
export function panelSettings(id) {
  return {
    get: (key, fallback = null) => {
      const value = settings.panels?.[id]?.[key];
      return value === undefined ? fallback : value;
    },
    set: (key, value) => {
      saveSetting('panels', { ...settings.panels, [id]: { ...settings.panels?.[id], [key]: value } });
    },
  };
}
