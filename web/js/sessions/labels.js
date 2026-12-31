// Names and one-line descriptions of sessions, used everywhere a session is shown.
import * as store from '../core/store.js';
import { duration } from '../core/format.js';
import { t } from '../i18n/index.js';
import { readStore } from '../core/settings.js';
import { modelName } from '../agents/index.js';
import { localId } from '../machines/ids.js';
import { partOf } from '../workspaces/scope.js';

export const displayName = (session) => localId(session).replace(/^g-/, '') || session;

export function slug(name) {
  return name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9_]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 24);
}
// Sessions created by the web UI carry a g- prefix; sessions made elsewhere keep their style.
export function sessionNameFor(name, current) {
  const s = slug(name);
  if (!s) return '';
  return !current || current.startsWith('g-') ? 'g-' + s.replace(/^g-/, '') : s;
}

// The name a user gave an open loose tab (stored with the sessions layout).
let tabNames = () => null;
export const setTabNameSource = (fn) => { tabNames = fn; };
export function looseName(session) {
  return tabNames(session) || (readStore('ghost.dev.tabs')?.tabs || []).find((x) => x.session === session)?.name || displayName(session);
}

export const workspaceOf = (name, info = store.session(name)) => (info?.workspaceId ? store.workspace(info.workspaceId) : null);

export const agentOf = (info) => (info?.agent ? info.agent : info?.state === 'shell' ? 'shell' : info?.workspaceId ? 'shell' : 'claude');

// "Claude Code", "Claude Code 2", "Shell": the title of a terminal inside its workspace.
export function terminalLabel(name, info = store.session(name)) {
  const agent = info?.agent || 'shell';
  const label = store.agentName(agent);
  if (!info?.workspaceId) return label;
  const peers = store.sessionsOf(info.workspaceId).filter((s) => (s.agent || 'shell') === agent);
  const i = peers.findIndex((s) => s.name === name);
  return peers.length > 1 && i >= 0 ? label + ' ' + (i + 1) : label;
}

export function sessionLabel(name, info = store.session(name)) {
  const ws = workspaceOf(name, info);
  return ws ? ws.name + ' · ' + terminalLabel(name, info) : looseName(name);
}

const AGENT_FALLBACK = 'Claude';
function subject(info) {
  if (!info?.workspaceId) return AGENT_FALLBACK; // loose sessions are Claude Code (screen detector)
  return store.agentName(info.agent || 'shell');
}

export function stateName(state, info) {
  if (state === 'perms' && info?.waitingFor === 'files') return t('drop_waitingFor', { agent: subject(info) });
  if (state === 'perms' && info?.notice) return t('st_notice', { agent: subject(info) }); // of its CLI, not a permission
  if (info?.frozen) return t('st_frozen', { agent: subject(info) }); // lib/guard: stopped, not lost
  // A workspace's plain shell has no agent to talk about.
  if (state === 'shell' && info?.workspaceId && (!info.agent || info.agent === 'shell')) return t('st_shellPlain');
  return t('st_' + state, { agent: subject(info) });
}
// Commands an agent left running after finishing its turn: worth knowing, not an alarm.
export const backgroundText = (info) => (info?.background > 0 ? t('inBackground', { n: info.background }) : '');

export function stateText(info, { since = true, background = true } = {}) {
  if (!info) return t('st_unknown');
  const label = stateName(store.sessionStatus(info), info);
  const timed = since && info.since ? label + ' · ' + t('forTime', { time: duration(Date.now() - info.since) }) : label;
  return background && info.background > 0 ? timed + ' · ' + backgroundText(info) : timed;
}

export function contextPct(info) {
  const pct = info?.usage?.contextPct;
  return typeof pct === 'number' ? Math.round(pct) : null;
}

export function sessionTooltip(name, info = store.session(name)) {
  const lines = [sessionLabel(name, info) + ': ' + stateText(info)];
  if (info?.detail) lines.push(info.detail);
  const ctx = contextPct(info);
  if (ctx !== null) lines.push(t('contextUsed', { pct: ctx }) + (info.usage.model ? ' · ' + modelName(info.agent, info.usage.model) : ''));
  const part = partOf(workspaceOf(name, info));
  if (part) lines.push(t('scp_partOf', { name: part.title }));
  return lines.join('\n');
}
