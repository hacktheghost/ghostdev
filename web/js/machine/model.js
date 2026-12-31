// What the resource guard says, as things to show. No DOM and no language of its own: `x` brings
// { t, has }, so this runs under node.

export const LEVELS = ['normal', 'warning', 'contain', 'emergency'];
export const rank = (level) => Math.max(0, LEVELS.indexOf(level));
const GB = 1073741824;

/** "3.1", or "?" where the system does not say. */
export const gb = (bytes) => (bytes === null || bytes === undefined ? '?' : (bytes / GB).toFixed(bytes >= 100 * GB ? 0 : 1));

// A session or a program may be small: megabytes below one.
export const size = (bytes, x) => (bytes < GB ? x.t('ma_unitMb', { n: Math.round(bytes / 1048576) }) : x.t('ma_unitGb', { n: gb(bytes) }));

// The server's reasons ({ code, params }) in the user's words; one it does not know is left out.
export function reasonText(reason, x) {
  const key = 'ma_r_' + reason.code;
  if (!x.has(key)) return '';
  const p = { ...reason.params };
  if (reason.code === 'disk') p.disk = x.t(p.disk === 'worktrees' ? 'ma_diskWorktrees' : 'ma_diskState');
  return x.t(key, p);
}
export const reasonsText = (reasons, x, max = 3) => (reasons || []).slice(0, max).map((r) => reasonText(r, x)).filter(Boolean).join(' · ');

// Whether the bar has something to say about it, and how loud.
export function chipOf(summary) {
  if (!summary || summary.mode === 'off') return null;
  if (summary.level === 'normal' && !summary.frozen) return null;
  return { level: summary.level, frozen: summary.frozen || 0, watch: summary.mode === 'watch' };
}

/** What the guard is doing at this level, as a string key. */
export function doingKey({ mode, level, frozen }) {
  if (mode === 'off') return 'ma_doOff';
  if (mode === 'watch') return level === 'normal' ? 'ma_doWatchCalm' : 'ma_doWatch';
  if (level === 'normal' && frozen) return 'ma_doThawing';
  return { normal: 'ma_doNormal', warning: 'ma_doWarning', contain: 'ma_doContain', emergency: 'ma_doEmergency' }[level] || 'ma_doNormal';
}

// Refusals of the server: { code, params } -> text, or null when it is none of ours.
export function refusalText(err, x) {
  const code = err?.code || err?.data?.code;
  if (!/^machine\./.test(code || '')) return null;
  const key = 'ma_e_' + code.slice(8);
  if (!x.has(key)) return null;
  const p = err.params || err.data?.params || {};
  const why = reasonsText(p.reasons, x);
  return x.t(key, { ...p, what: x.t('ma_k_' + p.kind) === 'ma_k_' + p.kind ? x.t('ma_k_agent') : x.t('ma_k_' + p.kind) }) + (why && code !== 'machine.memory' ? ' ' + why + '.' : '');
}
/** Whether "start anyway" is an answer to this refusal. */
export const mayForce = (err) => /^machine\.(contain|memory)$/.test(err?.data?.code || '') && !!err.data?.machine?.force;

export function noticeOf(notice, x) {
  const code = /^machine\.(\w+)$/.exec(notice.code || '')?.[1];
  const p = notice.params || {};
  if (!code || !x.has('ma_n_' + code)) return null;
  const key = code === 'unclean' && p.what === 'server' ? 'uncleanServer' : code;
  const why = reasonsText(p.reasons, x);
  const vars = { name: p.name || '', at: p.at ? x.when(p.at) : '', available: p.available ?? '?', load: p.load ?? '?' };
  return { title: x.t('ma_n_' + key, vars), body: [why && code !== 'recovered' ? why + '.' : '', x.t('ma_nb_' + key, vars)].filter(Boolean).join(' ') };
}

// One incident action as a sentence; null for what only fills the log.
export function actionText(a, x) {
  const name = a.name || a.session || '';
  switch (a.type) {
    case 'level': return x.t('ma_a_level', { from: x.t('ma_l_' + a.from), to: x.t('ma_l_' + a.to) });
    case 'freeze': return x.t(a.by === 'user' ? 'ma_a_freezeUser' : 'ma_a_freeze', { name });
    case 'thaw': return x.t(a.by === 'user' ? 'ma_a_thawUser' : 'ma_a_thaw', { name });
    case 'sleep': case 'close': case 'favour': case 'unfavour': return x.t('ma_a_' + a.type, { name });
    case 'forced': return x.t('ma_a_forced', { what: x.has('ma_k_' + a.kind) ? x.t('ma_k_' + a.kind) : x.t('ma_k_agent') });
    default: return null;
  }
}

/*
 * A line for a small chart: values over time as an SVG path in a w by h box, and where a mark
 * at `limit` would be. Gaps (nothing read) break the line. The scale always starts at zero.
 */
export function line(points, { w, h, max }) {
  const known = points.filter((p) => p.v !== null && p.v !== undefined);
  if (known.length < 2) return '';
  const from = points[0].at, span = Math.max(1, points[points.length - 1].at - from);
  let d = '', pen = false;
  for (const p of points) {
    if (p.v === null || p.v === undefined) { pen = false; continue; }
    const at = `${((p.at - from) / span * w).toFixed(1)} ${(h - Math.min(1, p.v / (max || 1)) * h).toFixed(1)}`;
    d += (pen ? 'L' : 'M') + at;
    pen = true;
  }
  return d;
}

// What the form of the settings sends: only what differs from this machine's own values.
export function limitsPatch(values, defaults) {
  const out = {};
  for (const [key, value] of Object.entries(values)) out[key] = value === defaults[key] ? null : value;
  return out;
}

/** What may be done to a session of the list. */
export const actionsOf = (s) => ({ freeze: s.freezable && !s.frozen, thaw: !!s.frozen, close: !!s.agent, expendable: !!s.agent, pause: !!s.crewId });
