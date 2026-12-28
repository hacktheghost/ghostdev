// The crew tabs, remembered so that a view can close or retitle its own.
import { openView } from '../ui.js';

const handles = new Map();

export function openCrewView(options) {
  const handle = openView(options);
  if (handle) handles.set(options.key, handle);
}
export const closeView = (key) => { handles.get(key)?.close(); handles.delete(key); };
export const retitle = (key, title) => handles.get(key)?.setTitle(title);
