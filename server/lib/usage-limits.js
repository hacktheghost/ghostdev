'use strict';
// The one shape every service's limits are shown in, and what can be read from the sentence
// Claude Code prints when a limit stops it. Pure.
//
//   { id, label, scope: 'window'|'weekly'|'model', model?, bucket?, pct?, windowMins?, resetsAt?,
//     resetsDay?, resetEstimated?, seenAt?, checkedAt?, family?, state: 'ok'|'near'|'reached', source }
//
// pct is what the service reported (0-100); null means nobody told: the limit is only known to
// be reached. resetsAt is in epoch seconds; resetsDay marks one of which only the day is known.
// seenAt (ms): when a session was stopped by it. checkedAt (ms): when this one was read, where
// that is not when the rest of the service was. family: the models a bucket holds (models.js).
const NEAR = 85;
const WEEK = 7 * 24 * 60;

const stateOf = (pct, reached) => (reached || (pct !== null && pct >= 100) ? 'reached' : pct !== null && pct >= NEAR ? 'near' : 'ok');

function limit({ id, label, scope, pct = null, resetsAt = null, reached = false, source, ...extra }) {
  return Object.assign({ id, label, scope, pct, resetsAt, state: stateOf(pct, reached), source }, extra);
}

function windowLabel(minutes) {
  if (!minutes) return 'Limit';
  if (minutes === WEEK) return 'Weekly limit';
  return minutes % 1440 === 0 ? `${minutes / 1440}-day limit` : minutes % 60 === 0 ? `${minutes / 60}-hour limit` : `${minutes}-minute limit`;
}
const windowScope = (minutes) => (minutes >= WEEK ? 'weekly' : 'window');

// ---- "You've hit your Fable limit · resets Jan 4" ------------------------------
// The sentences are listed in Claude Code's error reference ("You've hit your session limit").
// "session", "weekly" and a model family; spend limits read "monthly spend limit" and are not
// plan windows, so they are left alone (their amount comes with the status line).
const HIT = /You(?:'|\u2019)ve hit your (session|weekly|[A-Z][A-Za-z0-9.]*(?: [A-Z0-9][A-Za-z0-9.]*){0,2}) limit\b([^\n]*)/;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// "3:45pm", "Mon 12:00am", "Jan 4", "Jan 4, 5pm": in the time zone of this machine, which is the
// one Claude Code runs on. A zone named in parentheses that is another one: not guessed.
function parseReset(text, now = Date.now(), zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const m = /\bresets?(?: at| on)? (?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*,? ?)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (\d{1,2})(?:, (\d{4}))?(?:,| at)? ?)?(?:(\d{1,2})(?::(\d{2}))? ?(am|pm))?(?: \(([A-Za-z_]+(?:\/[A-Za-z_+\-0-9]+)*)\))?/i.exec(text);
  if (!m || (!m[1] && !m[2] && !m[5])) return { resetsAt: null, resetsDay: false };
  if (m[8] && m[8] !== zone) return { resetsAt: null, resetsDay: false };
  const at = new Date(now);
  const timed = !!m[5];
  if (timed) at.setHours((Number(m[5]) % 12) + (m[7].toLowerCase() === 'pm' ? 12 : 0), Number(m[6] || 0), 0, 0);
  else at.setHours(0, 0, 0, 0);
  if (m[2]) {
    at.setMonth(MONTHS.indexOf(m[2].toLowerCase()), Number(m[3]));
    if (m[4]) at.setFullYear(Number(m[4]));
    // "Jan 4" said in December is next year's.
    else if (at.getTime() < now - 2 * 86400000) at.setFullYear(at.getFullYear() + 1);
  } else if (m[1]) {
    at.setDate(at.getDate() + ((DAYS.indexOf(m[1].toLowerCase()) - at.getDay() + 7) % 7));
    if (timed && at.getTime() <= now) at.setDate(at.getDate() + 7);
  } else if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return { resetsAt: Math.floor(at.getTime() / 1000), resetsDay: !timed };
}

// { kind: 'session'|'weekly'|'model', model, resetsAt, resetsDay } or null.
function parseLimitHit(text, now = Date.now()) {
  const m = typeof text === 'string' ? HIT.exec(text.slice(0, 4000)) : null;
  if (!m) return null;
  const kind = m[1] === 'session' || m[1] === 'weekly' ? m[1] : 'model';
  return Object.assign({ kind, model: kind === 'model' ? m[1] : null }, parseReset(m[2], now));
}

// ---- the lists -------------------------------------------------------------------

const STATUS = 'claude-statusline', ERROR = 'claude-error';

// windows: { fiveHour, sevenDay, spend }; hits: what parseLimitHit found and still holds.
function claudeLimits(windows, hits) {
  const hit = (kind) => hits.find((h) => h.kind === kind);
  const out = [];
  const add = (key, kind, id, label, scope, windowMins) => {
    const w = windows[key], h = hit(kind);
    if (!w && !h) return;
    out.push(limit({ id, label, scope, windowMins, pct: w ? w.pct : null, resetsAt: (w && w.resetsAt) || (h && h.resetsAt) || null, reached: !!h, source: w ? STATUS : ERROR, ...(h && h.at ? { seenAt: h.at } : {}) }));
  };
  add('fiveHour', 'session', 'five_hour', '5-hour limit', 'window', 300);
  add('sevenDay', 'weekly', 'seven_day', 'Weekly limit', 'weekly', WEEK);
  for (const h of hits) {
    if (h.kind === 'model') out.push(limit({ id: `model:${h.model.toLowerCase()}`, label: `${h.model} limit`, scope: 'model', model: h.model, resetsAt: h.resetsAt, resetsDay: h.resetsDay, reached: true, source: ERROR, ...(h.at ? { seenAt: h.at } : {}) }));
  }
  if (windows.spend) out.push(limit(Object.assign({ id: 'spend_limit', label: 'Spend limit', scope: 'window', source: STATUS }, windows.spend)));
  return out;
}

const AGY = [['gemini', 'Gemini models'], ['other', 'Claude and GPT models']];
function antigravityLimits(usage) {
  if (!usage) return [];
  return AGY.flatMap(([key, bucket]) => [['fiveHour', '5h', 300], ['sevenDay', 'weekly', WEEK]].flatMap(([win, id, windowMins]) => {
    const w = usage[key] && usage[key][win];
    return w ? [limit({ id: `${key}:${id}`, label: windowLabel(windowMins), bucket, family: key, scope: windowScope(windowMins), windowMins, pct: w.pct, resetsAt: w.resetsAt, source: 'agy-usage' })] : [];
  }));
}

function codexLimits(buckets) {
  return (buckets || []).flatMap((b) => b.windows.map((w) => limit({
    id: `${b.id}:${w.slot}`, label: windowLabel(w.minutes), ...(b.name ? { bucket: b.name } : {}), scope: windowScope(w.minutes || 0), windowMins: w.minutes,
    // The service says that a bucket is exhausted, not by which window: the fuller one it is.
    reached: b.reached && w.pct === Math.max(...b.windows.map((x) => x.pct)), pct: w.pct, resetsAt: w.resetsAt, source: 'codex-app-server'
  })));
}

// ---- Qwen Code ---------------------------------------------------------------------
// plan: the weekly limit its /usage screen shows; windows: what its CLI recorded from the service's answers (usage-qwen.js); counted: the
// requests and tokens of today read from its local ledger; hits: the quota stops its
// sessions printed. The counted rows are labelled as counted here, not reported.
const QWEN_PLAN = 'qwen-usage-screen', QWEN_REPORTED = 'qwen-quota-windows', QWEN_COUNTED = 'qwen-counted', QWEN_ERROR = 'qwen-error';
const QWEN_MINUTES = { '5h': 300, '7d': WEEK, daily: 1440, weekly: WEEK, monthly: 30 * 1440 };

function qwenLimits({ plan = null, windows = [], counted = null, hits = [] } = {}) {
  const out = [];
  if (plan) {
    // A stop on the weekly quota after the reading: reached. The screen says the same week as a
    // recorded weekly window, and an earlier stop is answered by a later reading.
    const weekly = (w) => !w.model && (w.window === 'weekly' || w.window === '7d');
    const stop = hits.find((h) => weekly(h) && h.at > plan.at);
    out.push(limit({ id: 'qwen:plan', label: windowLabel(WEEK), scope: 'weekly', windowMins: WEEK, pct: plan.pct, resetsAt: plan.resetsAt || (stop && stop.resetsAt) || null,
      reached: !!stop, source: QWEN_PLAN, checkedAt: plan.at, ...(plan.estimated ? { resetEstimated: true } : {}), ...(stop ? { seenAt: stop.at } : {}) }));
    windows = windows.filter((w) => !weekly(w));
    hits = hits.filter((h) => !weekly(h) && !(h.window === null && plan.pct >= 100));
  }
  for (const w of windows) {
    const minutes = QWEN_MINUTES[w.window] || null;
    const reached = w.status === 'exhausted' || w.status === 'throttled';
    out.push(limit({
      id: `qwen:${w.window}${w.model ? `:${w.model.toLowerCase()}` : ''}`,
      label: w.window === 'cooldown' ? 'Rate limit cooldown' : minutes ? windowLabel(minutes) : w.label || 'Limit',
      scope: w.model ? 'model' : windowScope(minutes || 0), ...(w.model ? { model: w.model } : {}),
      windowMins: minutes, pct: w.pct, resetsAt: w.resetsAt, reached, source: QWEN_REPORTED
    }));
  }
  if (counted) {
    // A reported daily window already says what the counted day would estimate.
    if (!windows.some((w) => w.window === 'daily')) {
      const pct = counted.quota ? Math.round((counted.requests / counted.quota) * 100) : null;
      out.push(limit({ id: 'qwen:today', label: 'Requests today', scope: 'window', windowMins: 1440, pct, resetsAt: counted.midnight, source: QWEN_COUNTED, count: counted.requests, unit: 'requests', quota: counted.quota }));
    }
    out.push(limit({ id: 'qwen:tokens', label: 'Tokens today', scope: 'window', windowMins: 1440, pct: null, resetsAt: counted.midnight, source: QWEN_COUNTED, count: counted.tokens, unit: 'tokens' }));
  }
  for (const h of hits) {
    const key = h.window || 'quota';
    if (windows.some((w) => w.window === h.window && (w.status === 'exhausted' || w.status === 'throttled'))) continue;
    const minutes = QWEN_MINUTES[h.window] || null;
    out.push(limit({
      id: `qwen:hit:${key}`, label: h.window ? windowLabel(minutes) : 'Quota', scope: h.model ? 'model' : 'window', ...(h.model ? { model: h.model } : {}),
      windowMins: minutes, pct: null, resetsAt: h.resetsAt, reached: true, source: QWEN_ERROR, ...(h.at ? { seenAt: h.at } : {})
    }));
  }
  return out;
}

module.exports = { limit, parseReset, parseLimitHit, claudeLimits, antigravityLimits, codexLimits, qwenLimits, NEAR };
