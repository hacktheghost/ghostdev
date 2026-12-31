// What a session is doing and what it asks of the user, from the server's facts. `state` is
// what was observed; `attention` says what that means: a dialog or question ('needs-you'), a
// turn that ended ('finished'), a failure ('error') or nothing (null). Pure: runs under node.

/** The key a session is drawn and named by: perms, error, done, busy, input (idle), shell, unknown. */
export function sessionStatus(info) {
  if (!info) return 'unknown';
  if (info.attention === 'needs-you') return 'perms';
  if (info.attention === 'error') return 'error';
  if (info.attention === 'finished') return 'done';
  return info.state || info.claude || 'unknown';
}

/** What its agent is doing, for a message box: waiting for files it asked for is work, not a dialog. */
export const activity = (info) => (info?.waitingFor ? info.state : sessionStatus(info));

/**
 * What a workspace is doing: its most telling session. One that stopped or finished after its
 * work went to another agent says nothing about the workspace any more.
 */
export function statusOfSessions(sessions) {
  const live = sessions.filter((s) => !(s.handedOver && s.state !== 'busy' && s.attention !== 'needs-you'));
  return aggregate((live.length ? live : sessions).map(sessionStatus)) || 'idle';
}
/** The agent at work in a workspace: the one it was made with, until another took over. */
export function agentAtWork(ws, sessions) {
  if (!sessions.some((s) => s.handedOver && s.agent === ws.agent)) return ws.agent;
  const next = sessions.filter((s) => !s.handedOver && s.agent && s.agent !== 'shell').pop();
  return next ? next.agent : ws.agent;
}

/** Cannot go on without the user. A finished turn or an idle agent does not. */
export const needsYou = (info) => info?.attention === 'needs-you';
export const failed = (info) => sessionStatus(info) === 'error';

// The most telling state among several: what needs the user, what broke, what works.
const RANK = { perms: 6, error: 5, busy: 4, done: 3, input: 2, shell: 1, stopped: 0.5, unknown: 0 };
export const rank = (status) => RANK[status] ?? 0;
export function aggregate(statuses) {
  let best = null;
  for (const s of statuses) if (best === null || rank(s) > rank(best)) best = s;
  return best;
}

const FINISH_NOTICES = new Set(['session.finished', 'mission.done']);

/**
 * Whether an inbox notice may interrupt (browser notification, sound, badge count). Info
 * notices stay quiet, except finished work when the user asked to hear about it.
 */
export function alerts(notice, alsoFinished = false) {
  if (notice?.level === 'attention' || notice?.level === 'error') return true;
  return !!alsoFinished && FINISH_NOTICES.has(notice?.code);
}

/** A notice still needs the user while it asked for them and its session still waits. */
export const stillOpen = (notice, info) => notice.level === 'attention' && needsYou(info);

/** The sessions on screen, as reported to the server: none unless the page is being looked at. */
export const lookedAt = (visible, { hidden, focused }) => (hidden || !focused ? [] : [...new Set(visible)].sort().slice(0, 50));
