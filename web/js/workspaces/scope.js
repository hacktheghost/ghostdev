// Whose a workspace is: the user's, a crew mission's or a company's, or no workspace to the user but
// a session of an agent (`loose`) (docs/design/scopes.md).
// The one place that says so; the sidebar, the palette, the overview, all sessions, the inbox
// and the top bar ask here. The server writes `origin`; `adopted` is the user's word over it.
import { t } from '../i18n/index.js';
import { machineOf } from '../machines/ids.js';
import { missions } from '../orch/crews/data.js';
import { companies } from '../orch/company/data.js';

export const SCOPES = ['workspaces', 'sessions', 'missions', 'companies'];
export const scopeOf = (ws) => (ws?.loose ? 'sessions' : !ws?.origin || ws.adopted ? 'workspaces' : ws.origin.company ? 'companies' : 'missions');
export const isUsers = (ws) => scopeOf(ws) === 'workspaces';
/** Made for a mission or a company. */
export const isAgents = (ws) => !!ws?.origin && !isUsers(ws);

/** What opens the page of a mission or a company; its module fills it in. */
export const openers = { mission: null, company: null };

/**
 * What made a workspace, or null when the user did: { icon, name, title, open }. `name` says it in
 * a few words, `title` in full, and `open` goes there (null when it is no longer there to open).
 */
export function partOf(ws) {
  const o = ws?.origin;
  if (!o) return null;
  const here = !machineOf(ws.id);
  const mission = here ? missions.get(o.mission) : null;
  const company = here && o.company ? companies.get(o.company.id) : null;
  const title = mission?.title || o.title || '';
  const toMission = mission && openers.mission ? () => openers.mission(mission.id) : null;
  const toCompany = company && openers.company ? () => openers.company(company.id) : null;
  if (!o.company) {
    const crew = mission?.crewName || o.crewName;
    return { icon: 'flag', name: title, title: [t('scp_ofMission', { title }), crew].filter(Boolean).join(' · '), open: toMission };
  }
  const chief = o.role === 'chief';
  const whose = company?.name || o.company.name || t('scp_aCompany');
  const cycle = o.company.n ? t('scp_cycle', { n: o.company.n }) : null;
  return {
    icon: 'or-company', name: chief || !title ? [whose, cycle].filter(Boolean).join(' · ') : `${whose} · ${title}`,
    title: [whose, cycle, !chief && title && t('scp_ofMission', { title })].filter(Boolean).join(' · '),
    open: chief ? toCompany : toMission || toCompany,
  };
}

/** Where a workspace lives, for a line under its name in a list of everything: '' for the user's. */
export const whereOf = (ws) => (isAgents(ws) ? partOf(ws).title : '');
