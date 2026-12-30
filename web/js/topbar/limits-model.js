// The usage limits of every service, without DOM or strings: which one matters most, whether
// it will last until its reset, and whether it stops the model somebody is about to choose.
//
// A service: { id, name, account: {id, name}|null, active, checkedAt, limits: [limit] }
// A limit:   { id, label, scope: 'window'|'weekly'|'model', model, bucket, pct, windowMins,
//              resetsAt, resetsDay, state: 'ok'|'near'|'reached', source, seenAt,
//              count, unit, quota }   times in ms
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
    id: l.id, label: text(l.label) || l.id, scope: SCOPES.includes(l.scope) ? l.scope : 'window', model: text(l.model), bucket: text(l.bucket),
    pct: pct === null ? null : Math.max(0, Math.min(100, Math.round(pct))), windowMins: number(l.windowMins), resetsAt: toMs(l.resetsAt), resetsDay: !!l.resetsDay,
    state, source: text(l.source), seenAt: toMs(l.seenAt),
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
    { id: 'antigravity', limits: [...both(raw?.antigravity?.gemini, 'gemini:', { bucket: 'Gemini models', source: 'agy-usage' }), ...both(raw?.antigravity?.other, 'other:', { bucket: 'Claude and GPT models', source: 'agy-usage' })] },
  ];
}

export function pickServices(raw) {
  const list = Array.isArray(raw?.services) ? raw.services : legacyServices(raw);
  return list.filter((s) => s && text(s.id)).map((s) => ({
    id: s.id, name: text(s.name) || SERVICES[s.id] || s.id,
    account: s.account && text(s.account.id) ? { id: s.account.id, name: text(s.account.name) || s.account.id } : null,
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

// The aliases Claude Code takes for --model, the most able first.
const CLAUDE_MODELS = ['fable', 'opus', 'sonnet', 'haiku'];
const BUCKETS = [[/gemini/i, /gemini/i], [/claude|gpt/i, /claude|gpt|oss/i]];

const serviceFor = (services, agentId) => services.filter((s) => s.id === agentId).find((s) => s.active) || null;

// What to know before starting `agentId` with `model` ('' for its default):
// null, or { kind, limit, suggestions }
//   'model'    the chosen model's own limit is reached
//   'all'      a limit of every model is reached
//   'default'  no model was chosen and some model is out: the default may be that one
export function launchWarning(services, agentId, model, now = Date.now()) {
  const service = serviceFor(services, agentId);
  if (!service) return null;
  const reached = current(service.limits, now).filter((l) => l.state === 'reached');
  if (!reached.length) return null;
  const chosen = String(model || '').trim().toLowerCase();
  const out = reached.filter((l) => l.scope === 'model' && l.model);
  const family = (name) => out.find((l) => name.includes(l.model.toLowerCase()) || l.model.toLowerCase().includes(name));
  const suggestions = agentId === 'claude' ? CLAUDE_MODELS.filter((m) => !family(m)) : [];

  // Buckets hold several models each: which one stops the chosen model depends on its name.
  const wide = reached.filter((l) => l.scope !== 'model');
  const whole = wide.find((l) => !l.bucket);
  if (whole) return { kind: 'all', limit: whole, suggestions: [] };
  const bucketed = wide.filter((l) => BUCKETS.some(([bucket, name]) => bucket.test(l.bucket) && (!chosen || name.test(chosen))));
  if (bucketed.length) {
    const buckets = new Set(service.limits.map((l) => l.bucket).filter(Boolean));
    const full = new Set(wide.map((l) => l.bucket));
    if (!chosen && [...buckets].every((b) => full.has(b))) return { kind: 'all', limit: bucketed[0], suggestions: [] };
    return { kind: chosen ? 'model' : 'default', limit: bucketed[0], suggestions: [] };
  }
  if (!out.length) return null;
  if (!chosen || chosen === 'best' || chosen === 'default') return { kind: 'default', limit: out[0], suggestions };
  const hit = family(chosen);
  return hit ? { kind: 'model', limit: hit, suggestions } : null;
}
