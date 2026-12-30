// The crew tabs, remembered so that a view can close or retitle its own. Each is open once:
// asked for from another workspace it moves there, or closing it (a crew that was saved, a
// mission that was removed) would leave a stale copy behind in the first one.
import * as wb from '../../workbench/index.js';
import { openView } from '../ui.js';

const open = new Map(); // view key -> { handle, at: the workbench view it is in }

export function openCrewView(options) {
  const at = options.where || (options.project ? wb.placeOf(options.project, 'orch:' + options.key) : wb.currentKey());
  if (open.has(options.key) && open.get(options.key).at !== at) closeView(options.key);
  const handle = openView({ ...options, where: at });
  if (handle) open.set(options.key, { handle, at });
}
export const closeView = (key) => { open.get(key)?.handle.close(); open.delete(key); };
export const retitle = (key, title) => open.get(key)?.handle.setTitle(title);
