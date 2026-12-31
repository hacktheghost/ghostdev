'use strict';
// Qwen Code's usage (docs/research/qwen-usage.md): the weekly limit of the plan, which its own
// /usage screen shows (usage-qwen-screen.js), the quota windows its CLI recorded from the service's
// answers, the requests and tokens counted from its local ledger, and the quota stop a session's
// screen shows. The files are usage records, never credentials; the service is never asked here.
const fsp = require('fs').promises;
const os = require('os');
const P = require('path');

const INTERVAL_MS = 60 * 1000; // the ledger grows while a session works
const IDLE_MS = 30 * 60 * 1000;
// The plan: every 10 minutes while requests are being made, else every 30 (it is shared with other
// programs and machines). A CLI is started each time, so failures wait longer, up to an hour.
const PLAN_MS = 10 * 60 * 1000;
const PLAN_QUIET_MS = 30 * 60 * 1000;
const PLAN_MAX_MS = 60 * 60 * 1000;
const MAX_HIT_MS = 24 * 3600 * 1000; // a stop without a known reset is not believed longer
const DAY_S = 86400;
// The free tier published with the CLI in 2025, discontinued 2026-04-15: an estimate only,
// and only for records still filed under the legacy free-tier sign-in.
const FREE_DAILY = 2000;

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The local day, as the CLI files its records under it.
function localDate(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const STATUSES = ['normal', 'warning', 'critical', 'throttled', 'exhausted'];

// quota-windows.json -> the windows still active: until their reset, or 24h from observation
// when none was given. Utilization is a fraction; pct is what the meters show (0-100).
function parseQuotaWindows(raw, now = Date.now()) {
  let data;
  try { data = JSON.parse(raw); } catch (e) { return []; }
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.windows)) return [];
  const out = [];
  for (const w of data.windows.slice(0, 64)) {
    if (!w || typeof w.window !== 'string' || typeof w.observedAt !== 'string') continue;
    const observed = Date.parse(w.observedAt);
    if (!Number.isFinite(observed)) continue;
    const reset = typeof w.resetAt === 'string' ? Date.parse(w.resetAt) : NaN;
    const resetsAt = Number.isFinite(reset) ? Math.floor(reset / 1000) : null;
    if (resetsAt !== null ? resetsAt * 1000 <= now : now - observed > MAX_HIT_MS) continue;
    const util = number(w.utilization);
    const limit = number(w.limit), remaining = number(w.remaining);
    const pct = util !== null ? Math.round(util * 100) : limit && remaining !== null && remaining <= limit ? Math.round(((limit - remaining) / limit) * 100) : null;
    out.push({
      id: typeof w.id === 'string' ? w.id.slice(0, 120) : `qwen|${w.window}`,
      window: w.window.slice(0, 20), label: typeof w.label === 'string' ? w.label.slice(0, 40) : null,
      model: typeof w.model === 'string' && w.model ? w.model.slice(0, 80) : null,
      pct: pct === null ? null : Math.max(0, Math.min(100, pct)),
      remaining, limit, unit: w.unit === 'requests' || w.unit === 'tokens' ? w.unit : null,
      status: STATUSES.includes(w.status) ? w.status : 'normal',
      resetsAt, observedAt: observed, source: typeof w.source === 'string' ? w.source.slice(0, 30) : null
    });
  }
  return out;
}

// One JSON line per API request; today's are counted. `at` is the newest request today: a
// request after a quota stop proves the quota is available again.
function countLedger(text, now = Date.now()) {
  const today = localDate(now);
  let requests = 0, tokens = 0, lastMinute = 0, at = null, authType = null;
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch (e) { continue; }
    if (!r || r.localDate !== today || typeof r.timestamp !== 'string') continue;
    const ms = Date.parse(r.timestamp);
    if (!Number.isFinite(ms)) continue;
    requests += 1;
    tokens += number(r.totalTokens) || 0;
    if (now - ms <= 60000) lastMinute += 1;
    if (at === null || ms > at) { at = ms; if (typeof r.authType === 'string') authType = r.authType; }
  }
  return { day: today, requests, tokens, lastMinute, at, authType, quota: authType === 'qwen-oauth' ? FREE_DAILY : null };
}

// ---- the sentence a quota stop prints -------------------------------------------------

const QUOTA_HIT = /quota exhausted|free tier has been discontinued|allocated quota exceeded|insufficient[_ ]quota|out of (?:credits|quota)|额度/i;
const RATE_HIT = /rate limit reached|requests rate limit exceeded|throttling\.ratequota|too many requests/i;

// { kind: 'quota'|'rate', window, resetsAt, resetsDay } or null. Resets come as an ISO time
// or "MM-DD HH:MM UTC", the forms the CLI's own messages use.
function parseQwenLimitHit(text, now = Date.now()) {
  if (typeof text !== 'string') return null;
  const t = text.slice(0, 4000);
  const quota = QUOTA_HIT.test(t);
  const rate = !quota && RATE_HIT.test(t);
  if (!quota && !rate) return null;
  const window = /\b(?:7-day|7d)\b/i.test(t) ? '7d'
    : /\b(?:1-week|weekly)\b/i.test(t) ? 'weekly'
    : /\b(?:5-hour|5h)\b/i.test(t) ? '5h'
    : /\b(?:daily|24-hour|1-day)\b/i.test(t) ? 'daily'
    : /\b(?:monthly|30-day)\b/i.test(t) ? 'monthly' : null;
  let resetsAt = null;
  const iso = /\bresets?(?: at)? (\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z| ?UTC|[+-]\d{2}:?\d{2}))/i.exec(t);
  const md = /\bresets?(?: at)? (\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))? UTC\b/i.exec(t);
  if (iso) {
    const ms = Date.parse(iso[1].replace(/ ?UTC$/i, 'Z').replace(' ', 'T'));
    if (Number.isFinite(ms)) resetsAt = Math.floor(ms / 1000);
  } else if (md) {
    const [m, d, h, min, s] = [Number(md[1]), Number(md[2]), Number(md[3]), Number(md[4]), Number(md[5] || 0)];
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && h <= 23 && min <= 59 && s <= 59) {
      const year = new Date(now).getUTCFullYear();
      let ms = Date.UTC(year, m - 1, d, h, min, s);
      if (ms < now - 180 * DAY_S * 1000) ms = Date.UTC(year + 1, m - 1, d, h, min, s);
      const check = new Date(ms);
      if (check.getUTCMonth() === m - 1 && check.getUTCDate() === d) resetsAt = Math.floor(ms / 1000);
    }
  }
  return { kind: quota ? 'quota' : 'rate', window, resetsAt, resetsDay: false };
}

// ---- the poller ------------------------------------------------------------------------

const readFile = async (path) => { try { return await fsp.readFile(path, 'utf8'); } catch (e) { return null; } };

// Reads the two records every `intervalMs` at most while somebody looks (an event stream is
// open, or touch() was called within `idleMs`), as usage-antigravity.js does. `hit(text)` is
// what a session's screen said when a quota stopped it. `readPlan()` answers { pct, resetsAt,
// estimated, plan } or null; `account()` and `homeEnv()` are those of the account in use.
function createQwenUsage({ cfg, home = () => process.env.HOME || os.homedir(), readPlan = null, account = () => 'default', homeEnv = () => ({}), clients = () => 0, onChange = () => {}, store = null,
  intervalMs = INTERVAL_MS, idleMs = IDLE_MS, now = Date.now, read = readFile, log = console.error }) {
  const mode = String((cfg && cfg.env && cfg.env.GHOSTDEV_QWEN_USAGE) || '').trim().toLowerCase();
  const off = mode === 'off';
  let windows = [], counted = null, at = null;
  let hits = (store && store.get('usageQwenHits')) || [];
  let seen = -Infinity, last = -Infinity, busy = null, timer = null, stopped = false, told = false;
  // The last reading of the plan, kept over a restart: { account, at, pct, resetsAt, estimated, plan }.
  let plan = (store && store.get('usageQwenPlan')) || null;
  let owner = null, planTried = -Infinity, planMisses = 0, planBusy = null, round = 0, planTold = false;
  const watched = () => clients() > 0 || now() - seen < idleMs;
  const dir = () => P.join(homeEnv().QWEN_HOME || (cfg && cfg.env && cfg.env.QWEN_HOME) || P.join(home(), '.qwen'), 'usage');

  const holds = (h) => (h.resetsAt ? (h.resetsAt + (h.resetsDay ? DAY_S : 0)) * 1000 > now() : now() - h.at < MAX_HIT_MS);
  // A request recorded after the stop: the quota answered again, so the mark is lifted.
  const liveHits = () => hits.filter((h) => holds(h) && !(counted && counted.at && counted.at > h.at));

  // The reading while it says something about the current week. An exhausted plan that answered a
  // request since is not exhausted any more.
  function livePlan() {
    if (!plan || plan.account !== account() || (plan.resetsAt && plan.resetsAt * 1000 <= now())) return null;
    if (!plan.resetsAt && now() - plan.at > MAX_HIT_MS) return null;
    return plan.pct >= 100 && counted && counted.at > plan.at ? null : plan;
  }
  function planDue() {
    if (!readPlan || off || mode === 'log' || planBusy || stopped) return false;
    const quiet = livePlan() && !(counted && counted.at > plan.at);
    const wait = planMisses ? Math.min(PLAN_MS * 2 ** (planMisses - 1), PLAN_MAX_MS) : quiet ? PLAN_QUIET_MS : PLAN_MS;
    return now() - planTried >= wait;
  }
  function pollPlan() {
    if (planBusy) return planBusy;
    planTried = now();
    const mine = round, who = account();
    planBusy = (async () => {
      let next = null, failed = false;
      try { next = await readPlan(); }
      catch (e) {
        failed = true;
        if (!planTold) log(`[usage-qwen] ${(e && e.message) || e}`);
        planTold = true;
      }
      planBusy = null;
      if (stopped || mine !== round) return; // another account by now
      planMisses = next ? 0 : planMisses + 1;
      if (failed) return; // what was read before stays, with its age
      if (!next && !plan) return;
      plan = next && Object.assign({ account: who, at: now() }, next);
      if (store) store.set('usageQwenPlan', plan);
      onChange();
    })();
    return planBusy;
  }

  function schedule(delay) {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = null; if (!stopped && watched()) poll(); }, Math.max(0, delay));
    timer.unref();
  }

  function poll() {
    if (off || stopped) return Promise.resolve(null);
    if (busy) return busy;
    clearTimeout(timer);
    timer = null;
    last = now();
    if (owner === null) owner = account();
    busy = (async () => {
      const before = JSON.stringify({ windows, counted, hits: liveHits() });
      try {
        const month = localDate(now()).slice(0, 7);
        const [wraw, lraw] = await Promise.all([read(P.join(dir(), 'quota-windows.json')), read(P.join(dir(), `token-usage-${month}.jsonl`))]);
        windows = wraw === null ? [] : parseQuotaWindows(wraw, now());
        counted = lraw === null ? null : Object.assign(countLedger(lraw, now()), { midnight: Math.floor(new Date(now()).setHours(24, 0, 0, 0) / 1000) });
        if (wraw !== null || lraw !== null) at = now();
      } catch (e) {
        if (!told) log(`[usage-qwen] ${(e && e.message) || e}`);
        told = true;
      }
      busy = null;
      if (JSON.stringify({ windows, counted, hits: liveHits() }) !== before) { if (!stopped) onChange(); }
      if (planDue()) pollPlan();
      if (watched()) schedule(intervalMs);
      return { windows, counted, hits: liveHits() };
    })();
    return busy;
  }

  return {
    get: () => ({ plan: livePlan(), windows, counted, hits: liveHits() }),
    checkedAt: () => at,
    poll,
    // The reading of the plan that is under way, if any.
    settled: () => planBusy || Promise.resolve(),
    touch() {
      if (off || stopped) return;
      seen = now();
      if (busy) return;
      if (now() - last >= intervalMs) poll();
      else schedule(intervalMs - (now() - last));
    },
    // A session stopped on a quota sentence: reached until its reset, or a later request.
    hit(text, model = null) {
      const h = parseQwenLimitHit(text, now());
      if (!h) return;
      const key = h.window || 'quota';
      hits = hits.filter((x) => (x.window || 'quota') !== key).concat(Object.assign(h, { model: model || null, at: now() })).slice(-8);
      if (store) store.set('usageQwenHits', hits);
      planTried = -Infinity; // the plan says which limit it was, and until when
      planMisses = 0;
      if (!stopped) onChange();
    },
    // Another account is in use, or this one signed in or out: what is known was the previous one's.
    reset() {
      round++;
      planTried = -Infinity;
      planMisses = 0;
      plan = null;
      if (store) store.set('usageQwenPlan', null);
      if (owner !== null && owner !== account()) {
        windows = []; counted = null; hits = []; at = null;
        if (store) store.set('usageQwenHits', hits);
      }
      owner = account();
      last = -Infinity;
      if (watched()) this.touch();
    },
    stop() { stopped = true; clearTimeout(timer); }
  };
}

module.exports = { createQwenUsage, parseQuotaWindows, countLedger, parseQwenLimitHit, localDate, FREE_DAILY };