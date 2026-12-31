// Machines as the sidebar and the settings show them. Pure: no DOM, no store.
import { FOLDERS, buildSidebar } from '../sidebar/model.js';
import { buildScopes } from '../sidebar/scopes.js';
import { isAgents, isUsers } from '../workspaces/scope.js';
import { fold } from '../core/format.js';
import { aggregate, sessionStatus } from '../core/status.js';
import { t } from '../i18n/index.js';
import { machineOf } from './ids.js';

/** Quiet colours that are told apart next to each other; never the ones that mean a state. */
const HUES = [205, 265, 320, 180, 235, 295];
export const hueOf = (index) => HUES[((index % HUES.length) + HUES.length) % HUES.length];
export const initialOf = (name) => (Array.from(String(name || '').trim())[0] || '?').toLocaleUpperCase();

/** The key of the sentence that says how a machine is. */
const REASONS = {
  offline: { timeout: 'timeout', silent: 'timeout', name: 'name', tls: 'tls', gateway: 'gateway' },
  refused: { closed: 'closed', other: 'other' },
  incompatible: { older: 'older', newer: 'newer' },
};
export function stateKey({ state, reason }) {
  if (state === 'online') return 'mc_online';
  if (state === 'blocked') return 'mc_blocked';
  if (state === 'attention') return 'mc_attention';
  if (state === 'connecting' || state === 'asleep') return 'mc_connecting';
  const table = REASONS[state];
  if (!table) return 'mc_offline';
  return table[reason] ? `mc_${state}_${table[reason]}` : state === 'incompatible' ? 'mc_incompatible_older' : `mc_${state}`;
}

/** Why ssh, or what it found there, did not lead to a machine: a sentence that says what to do. */
export const SSH_AS = { older: 'mc_incompatible_older', newer: 'mc_incompatible_newer', name: 'mc_offline_name', timeout: 'mc_offline_timeout', unreachable: 'mc_ssh_unreachable', lost: 'mc_ssh_unreachable' };
export const sshText = (reason, vars = {}) => t(SSH_AS[reason] || (reason === 'tooMany' ? 'mc_e_tooMany' : 'mc_ssh_' + reason), { max: vars.version, ...vars });

/** What is known of a machine that does not answer: its sessions exist, how they are is unknown. */
export const unknownSession = (s) => (s.state === 'unknown' && !s.attention ? s : { ...s, state: 'unknown', claude: 'unknown', attention: null, detail: '', background: 0 });

/** The rows of the other machines: each one with its projects, workspaces and sessions below. */
export function machineRows({ machines, projects, workspaces, sessionsOf, stoppedOf, roleText, loose, filter = '', selected, open }) {
  const query = fold(filter.trim());
  return machines.flatMap((m) => {
    const mine = (id) => machineOf(id) === m.id;
    const own = workspaces.filter((w) => mine(w.id));
    const sessions = loose.filter((s) => mine(s.name));
    const inner = (id) => `${id}@${m.id}`;
    const built = buildSidebar({
      projects: projects.filter((p) => mine(p.id)), workspaces: own.filter(isUsers), sessionsOf, stoppedOf, agents: own.filter((w) => w.loose), loose: sessions, filter, selected,
      open: { collapsed: { has: (id) => open.collapsed.has(id === FOLDERS ? inner(id) : id) }, groups: open.groups, parents: open.parents, archived: open.groups.has(inner('archived')) },
    });
    // Its missions and companies are known here by what their agents' workspaces say of them.
    const agents = buildScopes({ workspaces: own.filter(isAgents), known: false, sessionsOf, stoppedOf, roleText, filter, selected, folds: open.folds, suffix: '@' + m.id });
    const rows = [...built.workspaces, ...built.sessions, ...agents.missions.rows, ...agents.companies.rows, ...built.archived].map((r) => ({
      ...r, machine: m.id, level: r.level + 1,
      ...(r.id === FOLDERS ? { id: inner(FOLDERS), key: 'p:' + inner(FOLDERS) } : r.type === 'archived' && r.key === 'a' ? { key: 'a:' + m.id, mine: true } : {}),
    }));
    if (query && !rows.length && !fold(m.name).includes(query)) return [];
    const expanded = query !== '' || !open.collapsed.has(m.id);
    const active = own.filter((w) => w.status !== 'archived');
    const all = [...active.flatMap((w) => sessionsOf(w.id)), ...sessions.map((s) => s.info).filter(Boolean)];
    const head = {
      type: 'machine', key: 'm:' + m.id, id: m.id, name: m.name, machine: m.id, level: 1, expanded, count: active.length + sessions.length,
      link: m.state, note: m.state === 'online' ? null : stateKey(m), version: m.version, hue: m.hue,
      state: aggregate(all.map(sessionStatus)) || 'idle',
      unread: active.some((w) => w.unread), selected: !expanded && own.some((w) => w.id === selected),
    };
    return expanded ? [head, ...rows] : [head];
  });
}
