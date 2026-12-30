// Which view of the workbench a tab about one project belongs in. Pure: no DOM, no store.
import { SESSIONS } from './persist.js';

/*
 * { projectId, current: the view on screen, workspaces, recent: ids of workspaces, last looked
 *   at first, holds(id): whether that workspace has the tab open already }
 * The view on screen, unless that is a workspace of another project: then the tab goes where it
 * is open, to the workspace of its project the user was in last, or to the first one that is
 * there. A project without workspaces has the loose sessions, which are no project's.
 */
export function placeFor({ projectId, current, workspaces, recent = [], holds = () => false }) {
  const here = workspaces.find((w) => w.id === current);
  if (!here || !here.projectId || !projectId || here.projectId === projectId) return current;
  const own = workspaces.filter((w) => w.projectId === projectId && w.status !== 'archived');
  const at = (w) => { const i = recent.indexOf(w.id); return i < 0 ? recent.length : i; };
  own.sort((a, b) => Number(holds(b.id)) - Number(holds(a.id)) || at(a) - at(b)
    || Number(b.status === 'ready') - Number(a.status === 'ready') || (a.created || 0) - (b.created || 0));
  return own[0]?.id || SESSIONS;
}
