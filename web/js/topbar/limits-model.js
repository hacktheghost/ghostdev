// The usage limits of every service, without DOM or strings: which one matters most, whether
// it will last until its reset, and whether it stops the model somebody is about to choose.
//
// A service: { id, name, account: {id, name}|null, active, checkedAt, limits: [limit] }
// A limit:   { id, label, scope: 'window'|'weekly'|'model', model, bucket, family, pct, windowMins,
//              resetsAt, resetsDay, resetEstimated, checkedAt, state: 'ok'|'near'|'reached', source, seenAt,
//              count, unit, quota }   times in ms
// checkedAt is only there for a limit read at another time than the rest of its service.
// pct is null when the service told no percentage: only that the limit was reached, or a
// count taken here (count/unit/quota: Qwen's ledger, quota null when no allowance is published).
const WEEK = 7 * 24 * 60;
const SCOPES = ['window', 'weekly', 'model'];
const SERVICES = { claude: 'Claude', antigravity: 'Antigravity', codex: 'Codex', qwen: 'Qwen Code' };

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const toMs = (v) => (number(v) ? (v < 1e12 ? v * 1000 : v) : 0);
const text = (v) => (typeof v === 'string' && v ? v : null);

function pickLimit(l) {
  if (!l || typeof l !== 'object' || !text(l.id)) return null;
  const pct = number(l.pct);
  const count = number(l.count);
  const state = ['ok', 'near', 'reached'].includes(l.state) ? l.state : 'ok';
  // A percentage, a reached mark, or a count taken here (Qwen's ledger): anything else is nothing.
  if (pct === null && count === null && state !== 'reached') return null;
  return {
    id: l.id, label: text(l.label) || l.id, scope: SCOPES.includes(l.scope) ? l.scope : 'window', model: text(l.model), bucket: text(l.bucket), family: text(l.family),
    pct: pct === null ? null : Math.max(0, Math.min(100, Math.round(pct))), windowMins: number(l.windowMins), resetsAt: toMs(l.resetsAt), resetsDay: !!l.resetsDay,
    state, source: text(l.source), seenAt: toMs(l.seenAt), checkedAt: toMs(l.checkedAt), resetEstimated: !!l.resetEstimated,
    count, unit: text(l.unit), quota: number(l.quota),
  };
}

// A server of before the list said fiveHour, sevenDay and antigravity only.
function legacyServices(raw) {
  const window = (w, id, windowMins, extra) => (w && number(w.pct) !== null
    ? [{ id, windowMins, scope: windowMins === WEEK ? 'weekly' : 'window', pct: w.pct, resetsAt: w.resetsAt, state: w.pct >= 100 ? 'reached' : w.pct >= 85 ? 'near' : 'ok', ...extra }] : []);
  const both = (group, prefix, extra) => [...window(group?.fiveHour, prefix + '5h', 300, extra), ...window(group?.sevenDay, prefix + 'weekly', WEEK, extra)];
  return [
    { id: 'claude', limits: both(raw, '', { source: 'claude-statusline' }) },
    { id: 'antigravity', limits: [...both(raw?.antigravity?.gemini, 'gemini:', { bucket: 'Gemini models', family: 'gemini', source: 'agy-usage' }), ...both(raw?.antigravity?.other, 'other:', { bucket: 'Claude and GPT models', family: 'other', source: 'agy-usage' })] },
  ];
}

export function pickServices(raw) {
  const list = Array.isArray(raw?.services) ? raw.services : legacyServices(raw);
  return list.filter((s) => s && text(s.id)).map((s) => ({
    id: s.id, name: text(s.name) || SERVICES[s.id] || s.id,
    account: s.account && text(s.account.id) ? { id: s.account.id, name: text(s.account.name) || s.account.id } : null,
    // A model provider (settings/providers.js): its mark, and the balance it reports.
    ...(s.kind === 'provider' ? { kind: 'provider', mark: text(s.mark), balance: s.balance && number(s.balance.total) !== null ? { total: s.balance.total, currency: text(s.balance.currency), low: !!s.balance.low, stale: !!s.balance.stale, days: number(s.balance.days), readAt: toMs(s.balance.readAt) } : null } : {}),
    active: s.active !== false, checkedAt: toMs(s.checkedAt),
    limits: (Array.isArray(s.limits) ? s.limits : []).map(pickLimit).filter(Boolean),
  })).filter((s) => s.limits.length);
}

// A limit whose reset has passed since it was told says nothing any more.
const DAY = 86400000;
export const current = (limits, now = Date.now()) => limits.filter((l) => !l.resetsAt || l.resetsAt + (l.resetsDay ? DAY : 0) > now);

// The limit that will stop you first: a reached one, else the fullest. Of several reached, one
// that stops everything before one that stops a model. A count without a percentage stands
// last: it says what was used, not what will stop you.
const weight = (l) => (l.state === 'reached' ? 1000 + (l.scope === 'model' ? 0 : 1) : l.pct === null ? -1 : l.pct);
export const mostConstraining = (limits) => limits.reduce((top, l) => (!top || weight(l) > weight(top) ? l : top), null);

// A reading this old may be behind: Qwen's plan is read every 10 to 30 minutes while the page is open.
const STALE_MS = 45 * 60000;
export const isStale = (l, now = Date.now()) => !!l.checkedAt && now - l.checkedAt > STALE_MS;

export const level = (l) => (l.state === 'reached' || l.pct >= 85 ? 'high' : l.pct >= 65 ? 'mid' : 'ok');

// When the limit runs out at the pace of its window so far, in ms, if that is before its reset;
// else null. Nothing is said early in a window or about a few percent: any pace fits those.
export function runsOutAt(l, checkedAt, now = Date.now()) {
  if (l.state === 'reached' || !l.pct || l.pct < 10 || !l.windowMins || !l.resetsAt || l.resetsDay) return null;
  const length = l.windowMins * 60000;
  const start = l.resetsAt - length;
  const elapsed = Math.min(checkedAt || now, now) - start;
  if (elapsed < length * .08 || elapsed > length) return null;
  const at = start + (elapsed * 100) / l.pct;
  return at > now && at < l.resetsAt - length * .02 ? at : null;
}

// ---- before starting an agent ---------------------------------------------------------

// The family of a model: as the agent's list says (GET /agents/models), or by its name, with the
// rules the server sends along. `registry` is that answer; without it nothing is known.
function familyOf(registry, name) {
  const listed = registry?.models?.find((m) => m.id.toLowerCase() === name || m.name?.toLowerCase() === name);
  if (listed?.family) return listed.family;
  return Object.entries(registry?.families || {}).find(([, has]) => new RegExp(has, 'i').test(name))?.[0] || null;
}
const plain = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// Whether `limit` stops the model `name`: what quota() in server/lib/models.js decides, for the
// percentages of this moment.
function stops(limit, registry, name) {
  const family = familyOf(registry, name);
  if (limit.scope === 'model' && limit.model) {
    const own = familyOf(registry, limit.model.toLowerCase());
    return own ? own === family : plain(name).includes(plain(limit.model));
  }
  if (limit.family) return limit.family === family;
  return !limit.bucket || plain(name).includes(plain(limit.bucket));
}

// What to know before starting `agentId` with `model` ('' for its default):
// null, or { kind, limit, suggestions }
//   'model'    the chosen model's own limit is reached
//   'all'      a limit of every model is reached
//   'default'  no model was chosen and some model is out: the default may be that one
// `registry`: the agent's models as GET /agents/models lists them, or null while not loaded.
export function launchWarning(services, agentId, model, registry = null, now = Date.now()) {
  const id = registry?.service || agentId;
  const service = services.find((s) => s.id === id && s.active);
  if (!service) return null;
  const limits = current(service.limits, now);
  const reached = limits.filter((l) => l.state === 'reached');
  const partial = (l) => (l.scope === 'model' && l.model) || l.family || l.bucket;
  const whole = reached.find((l) => !partial(l));
  if (whole) return { kind: 'all', limit: whole, suggestions: [] };
  if (!reached.length) return null;

  const name = String(model || '').trim().toLowerCase();
  const chosen = !!name && name !== 'best' && name !== 'default';
  const limit = chosen ? reached.find((l) => stops(l, registry, name)) : reached[0];
  if (!limit) return null;
  if (!chosen && limits.every((l) => l.family) && limits.every((l) => reached.some((r) => r.family === l.family))) return { kind: 'all', limit, suggestions: [] };
  // The names that always mean the newest of a family ("opus"), of the families that have room.
  const aliases = (registry?.models || []).filter((m) => m.id === m.family).map((m) => m.id);
  return { kind: chosen ? 'model' : 'default', limit, suggestions: aliases.filter((m) => !reached.some((l) => stops(l, registry, m))) };
}
