'use strict';
// Model providers as part of ghostdev (docs/providers.md): the ones the user added, their key,
// what they cost and the limits on it, and the agent each of them is in every list of agents.
//
// An agent of a provider is the CLI that drives it (drivers.js) with another name, other models
// and another environment: `agent(id)` spreads the definition of agents.js, so permission modes,
// hooks, resuming and crews work as they do for that CLI, by the same code.
//
// The key: <state>/secrets/provider-<id>.json (account-keys.js). It leaves this module as the
// environment of the provider's own sessions and as the header of client.js, and as nothing else.
const fs = require('fs');
const P = require('path');
const { HttpError, readJson } = require('../http');
const { createAccountKeys } = require('../account-keys');
const { protect } = require('../paths');
const { logLimited } = require('../util');
const { PRESETS, presetOf, cleanProvider, ID_RE } = require('./catalog');
const { autoModeOf } = require('./auto-mode');
const { DRIVERS, driversFor, SECRETS, modelIn } = require('./drivers');
const { createLedger, report, byDay, csv } = require('./ledger');
const { createMeter } = require('./meter');
const { testMessage, readBalance } = require('./client');
const { isPeak, nextChange, modelOf, costOf, dayKey, monthKey, startOfDay, startOfMonth, endOfDay, endOfMonth } = require('./pricing');

const fsp = fs.promises;
const MINUTE = 60000, DAY = 86400000;
const WARN_AT = 0.8;
const READ_DELAY_MS = 1200;       // after a hook: the transcript is written a moment later
const LAST_READ_MS = 4000;        // and once more after the end of a turn
const BALANCE_MS = 15 * MINUTE;   // while a page is open
const BALANCE_IDLE_MS = 60 * MINUTE; // with none open, and only after something was spent
const BALANCE_MIN_MS = 10000;     // two people pressing refresh
const TICK_MS = MINUTE;
const MAX = 20;
const METERED = new Set(['PostToolUse', 'PostToolUseFailure', 'SubagentStop', 'Stop', 'StopFailure', 'Interrupt', 'SessionEnd']);

const missing = () => new HttpError(404, 'no such provider', { code: 'provider.notFound', params: {} });
const round = (n) => Math.round(n * 1e6) / 1e6;

// missionOf(workspaceId) -> { id, title } or null (the orchestration module says).
// catalogOrigin: tests and scripts/ui-stack.sh only: the presets point there, never at the real ones.
function createProviders({ cfg, store, events, notices, launches, workspaces, agents, now = Date.now, fetchImpl, readDelayMs = READ_DELAY_MS }) {
  const root = P.join(cfg.stateDir, 'providers');
  protect(root);
  const origin = (cfg.env.GHOSTDEV_PROVIDERS_ORIGIN || '').replace(/\/+$/, '');
  const keyStores = new Map(), ledgers = new Map(), meters = new Map(), balances = new Map();
  const timers = new Map(); // session -> timer of a reading to come
  let missionOf = () => null;
  let stopped = false;

  const all = () => store.get('providers') || {};
  const get = (id) => (typeof id === 'string' && Object.prototype.hasOwnProperty.call(all(), id) ? all()[id] : null);
  const need = (id) => get(id) || (() => { throw missing(); })();
  const ids = () => Object.keys(all());
  const home = (id, driver) => P.join(root, id, driver);
  const once = (map, id, make) => { if (!map.has(id)) map.set(id, make()); return map.get(id); };
  const keysOf = (id) => once(keyStores, id, () => createAccountKeys({ stateDir: cfg.stateDir, name: `provider-${id}.json` }));
  const ledgerOf = (id) => once(ledgers, id, () => createLedger({ dir: P.join(root, id), now }));
  const presetFor = (p) => presetOf(p.preset) || presetOf('other');
  const isFree = (p) => presetFor(p).local;
  const redirected = (preset) => (origin && !preset.local && preset.id !== 'other'
    ? Object.assign({}, preset, { api: Object.fromEntries(Object.entries(preset.api).map(([k, url]) => [k, url && origin + new URL(url).pathname.replace(/\/$/, '')])) }) : preset);

  // ---- drivers and the agent ---------------------------------------------------------

  // Which CLI drives it: the user's choice, else the first that is installed, else the first.
  const installed = new Map(); // driver -> bool, as last looked up
  function driverOf(p) {
    const can = driversFor(p);
    if (p.driver && can.includes(p.driver)) return p.driver;
    return can.find((id) => installed.get(id)) || can[0];
  }
  async function lookUp() {
    await Promise.all(Object.keys(DRIVERS).map(async (id) => { installed.set(id, !!(await agents().locate(DRIVERS[id].id))); }));
  }

  const seesImages = (p) => { const known = p.models.map((m) => m.vision); return known.includes(true) ? true : known.every((v) => v === false) ? false : null; };

  const autoOf = (p) => autoModeOf(driverOf(p), presetFor(p), p, now());
  const editsOnly = (p) => { const auto = autoOf(p); return !!auto && !auto.real; };

  // What of the CLI does not work, or works otherwise, with this endpoint: said before starting.
  function notesOf(p, driver) {
    const codes = presetFor(p).limits.filter((c) => driver === 'claude' || !['mcpServers', 'cacheControl', 'toolChoice'].includes(c));
    const blind = p.models.filter((m) => m.vision === false).map((m) => m.name);
    return codes.filter((c) => c !== 'imagesByModel').map((code) => ({ code, params: {} }))
      .concat(blind.length ? [{ code: 'noImages', params: { models: blind.join(', ') } }] : [])
      .concat(driver === 'qwen' ? [{ code: 'qwenMeter', params: {} }] : [])
      .concat(editsOnly(p) ? [{ code: autoOf(p).ended ? 'autoModeEnded' : 'autoMode', params: { date: new Date(autoOf(p).ends).toISOString().slice(0, 10) } }] : []);
  }

  // The definition agents.js starts, or null.
  function agent(id) {
    const p = get(id);
    if (!p || !p.enabled) return null;
    const driver = DRIVERS[driverOf(p)];
    const base = agents().builtin(driver.id);
    if (!base) return null;
    const { setup, modelList, usage, ...rest } = base;
    return Object.assign(rest, {
      id, name: p.name, builtin: false, provider: p.preset === 'other' ? id : p.preset, usage: null, modelList: null, account: null,
      features: Object.assign({}, base.features, { images: seesImages(p), imageGeneration: false }),
      permissionModes: editsOnly(p) ? Object.assign({}, base.permissionModes, driver.editsOnly.modes) : base.permissionModes,
      modelSwitch: base.modelSwitch ? Object.assign({}, base.modelSwitch, { savesDefault: false }) : null,
      modelNames: Object.fromEntries(p.models.map((m) => [m.id, driver.modelArg(m)])),
      modelProvider: { id, driver: driver.id, driverName: base.name, model: p.model, local: isFree(p), autoMode: autoOf(p), notes: notesOf(p, driver.id) }
    });
  }

  // What a session of it is started with; `launch` is { model, trustedDir }. A function of the
  // record alone when `launch` is missing: where its conversations are (restore.js).
  function envFor(id, launch = {}) {
    const p = get(id);
    if (!p) return {};
    const driver = DRIVERS[driverOf(p)];
    return driver.env({ provider: p, preset: presetFor(p), key: keysOf(id).reveal(id), home: home(id, driver.id), model: launch.model || null });
  }
  async function forSession(id, launch = {}) {
    const p = need(id);
    const driver = DRIVERS[driverOf(p)];
    const dir = home(id, driver.id);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await driver.prepare(dir, Object.assign({}, launch, { provider: p }));
    return { account: null, env: envFor(id, launch), settings: editsOnly(p) ? structuredClone(driver.editsOnly.settings) : null };
  }

  // The launch folder of a running session holds its environment: a key that was replaced or
  // removed does not stay there (as accounts.js does).
  async function scrub(id) {
    await Promise.all(launches.all().filter((r) => r.agent === id).flatMap((r) => SECRETS.map((name) => fsp.rm(P.join(launches.runDir(r.session), 'env', name), { force: true }).catch(() => {}))));
  }

  // ---- money ---------------------------------------------------------------------------

  function record(id, e) {
    const p = get(id);
    if (!p) return false;
    const ledger = ledgerOf(id);
    const before = ledger.get(e.id);
    if (!(e.hit + e.miss + e.out) && !before) return false;
    const at = before ? before.t : e.at;
    const model = modelOf(p, e.model, presetFor(p).aliases);
    const usd = costOf(model, e, { peak: p.peak, at, free: isFree(p) });
    const entry = { i: e.id, t: at, m: model ? model.id : e.model.replace(/\[1m\]$/i, '').slice(0, 100), h: e.hit, n: e.miss, o: e.out, u: usd === null ? null : round(usd), p: isPeak(p.peak, at) ? 1 : 0, x: e.source };
    if (e.requests !== undefined) entry.r = e.requests;
    if (e.conversation) entry.c = e.conversation;
    // Where it was spent stays as it was first told: a workspace can be gone by now.
    const where = before || e.where || {};
    for (const key of ['s', 'w', 'wn', 'k', 'kn']) if (where[key]) entry[key] = where[key];
    return ledger.put(entry);
  }

  const whereOf = (r) => {
    if (!r) return {};
    const ws = workspaces().get(r.workspaceId);
    let mission = null;
    try { mission = missionOf(r.workspaceId); } catch (e) { logLimited('provider-mission', e); }
    return { s: r.session, w: r.workspaceId, wn: ws ? ws.name : undefined, k: mission ? mission.id : undefined, kn: mission ? mission.title : undefined };
  };

  function meterOf(id, driver) {
    return once(meters, `${id}/${driver}`, () => {
      let current = {}; // where the reading under way belongs
      const meter = createMeter({
        home: home(id, driver),
        known(conversation) {
          const out = {};
          for (const e of ledgerOf(id).all()) {
            if (e.c !== conversation || e.x === 'rest') continue;
            const sum = out[e.m] || (out[e.m] = { hit: 0, miss: 0, out: 0 });
            sum.hit += e.h; sum.miss += e.n; sum.out += e.o;
          }
          return out;
        },
        add(e) {
          const own = driver === 'qwen' ? launches.all().find((r) => r.agent === id && r.claudeSessionId === e.conversation) : null;
          if (record(id, Object.assign({}, e, { where: own ? whereOf(own) : current }))) changedBy.add(id);
        }
      });
      let tail = Promise.resolve(); // one at a time: two readings would share the offsets
      const run = (task) => { const next = tail.then(task); tail = next.catch((e) => logLimited('provider-meter', e)); return tail; };
      return {
        claude: (path, r) => run(async () => { current = whereOf(r); await meter.claude(path); }),
        qwen: () => run(async () => { current = {}; await meter.qwen(); })
      };
    });
  }
  const changedBy = new Set(); // providers with something new in their ledger

  async function readSession(r, path) {
    const p = get(r.agent);
    if (!p) return;
    // The CLI that runs there may not be the one chosen now.
    if (path) await meterOf(r.agent, 'claude').claude(path, r);
    else await meterOf(r.agent, 'qwen').qwen();
    settle(r.agent);
  }
  // Something was spent, or a limit moved: everybody is told once.
  function settle(id) {
    if (!changedBy.delete(id)) return;
    const b = balances.get(id);
    if (b) b.spentSince = true;
    watchBudget(id);
    announce();
  }
  const announce = () => { events.emit('providers', {}); if (onChange) onChange(); };
  let onChange = null;

  // A hook event of any session; those of other agents are none of ours.
  function observe({ session, agent: id }, event) {
    if (!event || !METERED.has(event.hook_event_name) || !get(id) || typeof event.transcript_path !== 'string') return;
    const r = launches.get(session);
    if (!r) return;
    const ends = event.hook_event_name !== 'PostToolUse';
    const later = (ms) => {
      clearTimeout(timers.get(session));
      const timer = setTimeout(() => {
        timers.delete(session);
        readSession(r, event.transcript_path).catch((e) => logLimited('provider-meter', e));
        if (ends && ms === readDelayMs && !stopped) later(LAST_READ_MS);
      }, ms);
      timer.unref();
      timers.set(session, timer);
    };
    if (!timers.has(session) || ends) later(readDelayMs);
  }

  // The status line prices every model as if it were Anthropic's, and would report no limits of
  // an account that is not in use: the numbers of a provider's session are replaced by ours.
  function statusline(r, data) {
    if (!get(r.agent)) return data;
    const out = Object.assign({}, data);
    delete out.rate_limits;
    const spent = sessionCost(r.agent, r.session);
    out.cost = Object.assign({}, data.cost, { total_cost_usd: spent });
    const name = (v) => (typeof v === 'string' ? v.replace(/\[1m\]$/i, '') : v);
    if (data.model) out.model = Object.assign({}, data.model, { id: name(data.model.id), display_name: name(data.model.display_name) });
    return out;
  }
  function sessionCost(id, session) {
    if (!get(id)) return null;
    const sum = ledgerOf(id).sum(0, Infinity, (e) => e.s === session);
    return sum.unpriced ? null : round(sum.usd);
  }

  // ---- the budget ------------------------------------------------------------------------

  // What anybody who starts agents has to know. state: 'ok' | 'warn' (80 %) | 'reached' | 'none'
  // (no cap, or no price to hold against one).
  function budget(id) {
    const p = get(id);
    if (!p) return null;
    const at = now();
    const ledger = ledgerOf(id);
    const day = ledger.sum(startOfDay(at)), month = ledger.sum(startOfMonth(at));
    const part = (sum, cap, resetsAt) => ({ spent: round(sum.usd), cap, pct: cap === null ? null : cap === 0 ? 100 : Math.round((sum.usd / cap) * 100), resetsAt, unpriced: sum.unpriced });
    const parts = { day: part(day, p.caps.day, endOfDay(at)), month: part(month, p.caps.month, endOfMonth(at)) };
    // Prices nobody filled in: a cap in money cannot hold.
    const priced = isFree(p) || p.models.some((m) => m.price);
    const capped = priced ? Object.entries(parts).filter(([, x]) => x.cap !== null) : [];
    const reached = capped.filter(([, x]) => x.spent >= x.cap).sort((a, b) => b[1].resetsAt - a[1].resetsAt)[0];
    const near = capped.filter(([, x]) => x.spent >= x.cap * WARN_AT).sort((a, b) => b[1].pct - a[1].pct)[0];
    const by = (reached || near || [null])[0];
    return {
      id, name: p.name, currency: 'USD', state: reached ? 'reached' : near ? 'warn' : capped.length ? 'ok' : 'none', by, priced, free: isFree(p), enabled: p.enabled,
      day: parts.day, month: parts.month, resetsAt: by ? parts[by].resetsAt : null,
      peak: p.peak ? { now: isPeak(p.peak, at), changesAt: nextChange(p.peak, at), factor: p.peak.factor } : null
    };
  }

  const usd = (n) => `$${Number(n).toFixed(2)}`;
  // Throws the reason why no new session may start on `id`.
  function admit(id) {
    const b = budget(id);
    if (!b) return;
    if (!keysOf(id).describe(id) && !presetFor(get(id)).token && !isFree(get(id)) && get(id).preset !== 'other') {
      throw new HttpError(400, `${b.name} has no API key yet: Settings > Model providers`, { code: 'provider.noKey', params: { provider: b.name } });
    }
    if (b.state !== 'reached') return;
    const { spent, cap, resetsAt } = b[b.by];
    throw new HttpError(409, `${b.name} has reached its ${b.by === 'day' ? 'daily' : 'monthly'} cap: ${usd(spent)} of ${usd(cap)}. No new session starts on it until ${new Date(resetsAt).toISOString()}, or until the cap is raised in Settings > Model providers`,
      { code: b.by === 'day' ? 'provider.capDay' : 'provider.capMonth', params: { provider: b.name, spent, cap, resetsAt } });
  }

  // Told once per day or month and step, also across restarts.
  const listeners = new Set();
  function watchBudget(id) {
    const b = budget(id);
    if (!b || (b.state !== 'warn' && b.state !== 'reached')) return;
    const key = `${b.by}:${b.by === 'day' ? dayKey(now()) : monthKey(now())}:${b.state}:${b[b.by].cap}`;
    const told = (store.get('providersTold') || {})[id] || [];
    if (told.includes(key)) return;
    store.update('providersTold', (t = {}) => { t[id] = told.concat(key).slice(-20); return t; });
    const { spent, cap, resetsAt } = b[b.by];
    const params = { provider: b.name, spent, cap, resetsAt, period: b.by };
    if (b.state === 'reached') {
      notices.add({ level: 'attention', title: b.name, body: `${b.name} has reached its ${b.by === 'day' ? 'daily' : 'monthly'} cap: ${usd(spent)} of ${usd(cap)}. Running sessions go on; no new one starts on it.`, code: 'provider.capReached', params });
    } else {
      notices.add({ level: 'attention', title: b.name, body: `${b.name} has used ${usd(spent)} of its ${b.by === 'day' ? 'daily' : 'monthly'} cap of ${usd(cap)}.`, code: 'provider.capNear', params });
    }
    for (const fn of listeners) { try { fn(b); } catch (e) { logLimited('provider-budget', e); } }
  }

  // ---- the balance --------------------------------------------------------------------------

  const balanceUrl = (p) => {
    const how = presetFor(p).balance;
    return how && p.api[how.base] ? p.api[how.base] + how.path : null;
  };
  const kept = (id) => once(balances, id, () => Object.assign({ list: null, usable: null, readAt: null, error: null, triedAt: 0, spentSince: false }, (store.get('providersBalance') || {})[id]));

  async function refreshBalance(id, { force = false } = {}) {
    const p = need(id);
    const b = kept(id);
    const url = balanceUrl(p);
    const key = keysOf(id).reveal(id);
    if (!url || !key) return balance(id);
    if (b.pending) return b.pending;
    if (now() - b.triedAt < (force ? BALANCE_MIN_MS : BALANCE_MS)) return balance(id);
    b.triedAt = now();
    b.pending = readBalance({ kind: presetFor(p).balance.kind, url, key, fetchImpl }).then((r) => {
      if (!get(id) || balances.get(id) !== b) return null;
      b.spentSince = false;
      // What was read before stays, with its own time: an old number is said to be old.
      if (r.ok) Object.assign(b, { list: r.list, usable: r.usable, readAt: now(), error: null });
      else b.error = { code: r.code, detail: r.detail, at: now() };
      store.update('providersBalance', (s = {}) => { s[id] = { list: b.list, usable: b.usable, readAt: b.readAt, error: b.error }; return s; });
      watchBalance(id);
      announce();
      return balance(id);
    }).finally(() => { b.pending = null; });
    return b.pending;
  }

  // Of the money the caps are in, else of whatever it reports.
  const mainOf = (list) => (list && list.length ? list.find((x) => x.currency === 'USD') || list[0] : null);

  function balance(id) {
    const p = need(id);
    const supported = !!presetFor(p).balance;
    const b = kept(id);
    const main = mainOf(b.list);
    return {
      supported, list: b.list, usable: b.usable, readAt: b.readAt, error: b.error, threshold: p.lowBalance,
      state: !supported ? 'unsupported' : !keysOf(id).describe(id) ? 'noKey' : !balanceUrl(p) ? 'noAddress' : b.error ? b.error.code : b.list ? 'ok' : 'unread',
      low: !!main && p.lowBalance !== null && main.total <= p.lowBalance, runway: runway(id, main)
    };
  }

  // How long it lasts at the pace of the last seven days, or since the first spending if that is
  // less than a week ago. null when nothing can be told: another currency, nothing spent, no price.
  function runway(id, main) {
    if (!main || main.currency !== 'USD' || main.total <= 0) return null;
    const at = now(), from = startOfDay(at, 6);
    const recent = ledgerOf(id).all().filter((e) => e.t >= from);
    const spent = recent.reduce((n, e) => n + (e.u || 0), 0);
    if (!(spent > 0)) return null;
    const days = Math.max(1, Math.ceil((at - Math.min(...recent.map((e) => e.t))) / DAY));
    const perDay = spent / days;
    return { days: Math.floor(main.total / perDay), perDay: round(perDay), over: days, unpriced: recent.some((e) => e.u === null) };
  }

  function watchBalance(id) {
    const p = get(id);
    const b = balance(id);
    const main = mainOf(b.list);
    if (!main || b.error) return;
    const told = (store.get('providersLow') || {})[id] || false;
    if (b.low === told) return;
    store.update('providersLow', (t = {}) => { t[id] = b.low; return t; });
    if (!b.low) return;
    notices.add({ level: 'attention', title: p.name, code: 'provider.lowBalance', params: { provider: p.name, left: main.total, currency: main.currency || '', threshold: p.lowBalance },
      body: `The balance of ${p.name} is ${main.total.toFixed(2)} ${main.currency || ''}, at or under your warning of ${p.lowBalance}.${presetFor(p).topUp ? ` Top up: ${presetFor(p).topUp}` : ''}` });
  }

  // ---- what the pages get --------------------------------------------------------------------

  function describe(id) {
    const p = need(id);
    const preset = presetFor(p);
    const can = driversFor(p);
    const driver = driverOf(p);
    return Object.assign(structuredClone(p), {
      id, mark: preset.mark, local: preset.local, checked: preset.checked, readOn: preset.readOn, token: undefined,
      links: { docs: preset.docs, pricing: preset.pricing, keys: preset.keys, topUp: preset.topUp, privacy: preset.privacy }, country: preset.country,
      key: keysOf(id).describe(id), needsKey: !preset.token && !preset.local && preset.id !== 'other',
      driver: p.driver, driverInUse: driver, drivers: can.map((d) => ({ id: d, name: agents().builtin(d).name, installed: !!installed.get(d) })),
      notes: notesOf(p, driver), budget: budget(id), balance: balance(id),
      sessions: launches.all().filter((r) => r.agent === id && r.exitCode === null).length
    });
  }
  async function view() {
    await lookUp();
    return {
      providers: ids().map(describe),
      catalog: PRESETS.map(redirected).map(({ test, token, aliases, env, ...p }) => Object.assign({ needsKey: !token && !p.local && p.id !== 'other', hasBalance: !!p.balance }, p)),
      drivers: Object.keys(DRIVERS).map((id) => ({ id, name: agents().builtin(id).name, installed: !!installed.get(id) }))
    };
  }

  function periods() {
    const at = now();
    return { today: startOfDay(at), week: startOfDay(at, 6), month: startOfMonth(at) };
  }
  function spend(id) {
    need(id);
    const entries = ledgerOf(id).all();
    const from = periods();
    return {
      id, name: get(id).name, currency: 'USD', at: now(), budget: budget(id), balance: balance(id),
      counted: 'ghostdev', // no provider here offers its usage per day to an ordinary key
      today: report(entries, from.today), week: report(entries, from.week), month: report(entries, from.month), days: byDay(entries, 30, now())
    };
  }

  // The service of GET /usage: the caps as limits, the balance beside them.
  function services() {
    return ids().map((id) => {
      const p = get(id);
      if (!p.enabled) return null;
      const b = budget(id);
      const limit = (key, label, windowMins) => {
        const x = b[key];
        const capped = b.priced && x.cap !== null;
        return { id: `provider:${key}`, label, scope: 'window', windowMins, pct: capped ? Math.min(100, x.pct) : null, resetsAt: Math.floor(x.resetsAt / 1000), state: capped && x.spent >= x.cap ? 'reached' : capped && x.spent >= x.cap * WARN_AT ? 'near' : 'ok',
          source: 'ghostdev-count', count: x.spent, unit: 'usd', quota: capped ? x.cap : null };
      };
      const bal = balance(id);
      const main = mainOf(bal.list);
      return {
        id, name: p.name, account: null, active: true, checkedAt: bal.readAt, kind: 'provider', mark: presetFor(p).mark,
        balance: main ? { total: main.total, currency: main.currency, readAt: bal.readAt, low: bal.low, stale: !!bal.error, days: bal.runway ? bal.runway.days : null } : null,
        limits: [limit('day', 'Spent today', 1440), limit('month', 'Spent this month', 43200)]
      };
    }).filter(Boolean);
  }

  // The models of the provider for a picker, in the shape models.js answers.
  function models(id) {
    const p = get(id);
    if (!p) return null;
    const preset = presetFor(p);
    return p.models.map((m) => ({
      id: m.id, name: m.name, context: m.context, maxOutput: m.maxOutput, vision: m.vision, tools: m.tools, thinking: m.thinking,
      price: isFree(p) ? { in: 0, out: 0, cached: 0 } : m.price ? { in: m.price.in, out: m.price.out, cached: m.price.cached } : null, free: isFree(p),
      offPeak: p.peak && m.price ? p.peak.factor : null, family: null, bucket: null, isDefault: m.id === p.model, verified: preset.readOn
    }));
  }
  function quota(id) {
    const b = budget(id);
    if (!b || b.state === 'none') return null;
    const top = b.by ? b[b.by] : [b.day, b.month].filter((x) => x.cap !== null).sort((x, y) => y.pct - x.pct)[0];
    return { pct: Math.min(100, top.pct), resetsAt: Math.floor(top.resetsAt / 1000), exhausted: b.state === 'reached' };
  }

  // One line for a crew lead: a cheap provider that is set up, has room and is not free of charge.
  function briefing() {
    return ids().map((id) => {
      const p = get(id), b = budget(id);
      if (!p.enabled || b.state === 'reached' || !b.priced || (!keysOf(id).describe(id) && !isFree(p))) return null;
      const m = modelIn(p, p.model);
      const price = isFree(p) ? 'runs on this machine, free' : m.price ? `${m.name} costs $${m.price.in} in / $${m.price.out} out per million tokens` : null;
      if (!price) return null;
      const left = [b.day, b.month].filter((x) => x.cap !== null).map((x) => x.cap - x.spent);
      return { id, name: p.name, state: b.state, text: `${p.name} (${price}${p.peak ? `, ${p.peak.factor * 100}% of that off-peak` : ''}${left.length ? `; ${usd(Math.max(0, Math.min(...left)))} left under the user's cap` : ''}${m.vision === false ? '; cannot see images' : ''}${editsOnly(p) ? '; its "auto" mode edits without asking but waits for the user before commands' : ''})` };
    }).filter(Boolean);
  }

  // Until when a scheduled run on `id` should wait for the lower price, in ms; null: go ahead.
  function deferUntil(id, at = now()) {
    const p = get(id);
    return p && p.offPeakAutomations && p.peak && isPeak(p.peak, at) ? nextChange(p.peak, at) : null;
  }

  // ---- changing them ---------------------------------------------------------------------------

  function freeId(wanted) {
    const base = (ID_RE.test(wanted) ? wanted : String(wanted).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)) || 'provider';
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!get(id) && !agents().taken(id)) return id;
    }
  }
  const hostsOf = (p) => Object.values(p.api).filter(Boolean).map((u) => new URL(u).origin);

  async function save(body) {
    if (body.key !== undefined && typeof body.key !== 'string') throw new HttpError(400, 'key is text', { code: 'provider.badField', params: { field: 'key' } });
    const before = body.id !== undefined ? need(body.id) : null;
    if (!before && ids().length >= MAX) throw new HttpError(400, 'too many providers', { code: 'provider.tooMany', params: { max: MAX } });
    let from = body;
    if (!before && origin) from = Object.assign({}, body, { api: Object.assign({}, redirected(presetOf(body.preset || 'other') || presetOf('other')).api, body.api) });
    const next = cleanProvider(from, before);
    const id = before ? body.id : freeId(next.preset === 'other' ? next.name : next.preset);
    const key = body.key && body.key.trim();
    // A key goes to the hosts it was given for: another one needs it typed again.
    if (before && !key && keysOf(id).describe(id) && hostsOf(next).some((o) => !hostsOf(before).includes(o))) {
      throw new HttpError(400, 'the address changed to another server: enter the key again', { code: 'provider.keyAgain', params: {} });
    }
    if (key) { keysOf(id).set(id, key); await scrub(id); }
    if (!before) next.createdAt = now();
    store.update('providers', (s = {}) => { s[id] = next; return s; });
    if (key || !before || hostsOf(next).join() !== hostsOf(before).join()) forgetBalance(id);
    await lookUp();
    watchBudget(id);
    watchBalance(id);
    announce();
    refreshBalance(id).catch((e) => logLimited('provider-balance', e));
    return describe(id);
  }
  function forgetBalance(id) {
    balances.delete(id);
    store.update('providersBalance', (s = {}) => { delete s[id]; return s; });
  }

  async function setKey({ id, key }) {
    need(id);
    keysOf(id).set(id, key);
    await scrub(id);
    forgetBalance(id);
    announce();
    refreshBalance(id).catch((e) => logLimited('provider-balance', e));
    return describe(id);
  }

  async function remove({ id }) {
    need(id);
    const used = launches.all().filter((r) => r.agent === id && r.exitCode === null).length;
    if (used) throw new HttpError(409, `${used} session(s) still run on this provider`, { code: 'provider.inUse', params: { count: used } });
    keysOf(id).remove(id);
    await scrub(id);
    for (const map of [keyStores, ledgers, balances]) map.delete(id);
    for (const key of [...meters.keys()]) if (key.startsWith(`${id}/`)) meters.delete(key);
    for (const name of ['providers', 'providersTold', 'providersBalance', 'providersLow']) store.update(name, (s = {}) => { delete s[id]; return s; });
    await fsp.rm(P.join(root, id), { recursive: true, force: true });
    announce();
    return { ok: true };
  }

  // One short message, only when asked for. What it cost is in the ledger like everything else.
  async function test({ id, model }) {
    const p = need(id);
    const preset = presetFor(p);
    const kind = DRIVERS[driverOf(p)].api;
    const chosen = modelIn(p, model);
    const key = keysOf(id).reveal(id) || preset.token;
    if (!key && preset.id !== 'other') admit(id);
    const r = await testMessage({ kind, base: p.api[kind], key, model: chosen.id, extra: kind === 'anthropic' ? preset.test : {}, fetchImpl });
    const at = now();
    const out = { ok: r.ok, at, model: chosen.id, kind, ms: r.ms, code: r.code, detail: r.detail, status: r.status, text: r.ok ? r.text : null, tokens: r.ok ? r.tokens : null, usd: null };
    if (r.ok) {
      out.usd = costOf(modelOf(p, r.model, preset.aliases) || chosen, r.tokens, { peak: p.peak, at, free: preset.local });
      if (record(id, Object.assign({ id: `test:${at}`, at, model: chosen.id, source: 'test' }, r.tokens))) changedBy.add(id);
    }
    if (get(id)) store.update('providers', (s) => { s[id].lastTest = { ok: out.ok, at, code: out.code, ms: out.ms, model: out.model }; return s; });
    settle(id);
    announce();
    return out;
  }

  // ---- the clock ---------------------------------------------------------------------------------

  const running = new Set();
  async function tick() {
    for (const id of ids()) {
      const p = get(id);
      if (!p || !p.enabled) continue;
      // Qwen Code tells nobody that it wrote something down: looked at while it runs, and once after.
      const runs = driverOf(p) === 'qwen' && launches.all().some((r) => r.agent === id && r.exitCode === null);
      if (runs || running.has(id)) { await meterOf(id, 'qwen').qwen(); settle(id); }
      if (runs) running.add(id); else running.delete(id);
      const b = kept(id);
      const open = events.clientCount() > 0;
      const due = now() - Math.max(b.triedAt, (b.error && b.error.at) || b.readAt || 0) >= (open ? BALANCE_MS : BALANCE_IDLE_MS);
      if (due && (open || b.spentSince)) await refreshBalance(id);
    }
  }
  const clock = setInterval(() => { tick().catch((e) => logLimited('provider-tick', e)); }, TICK_MS);
  clock.unref();

  return {
    get, ids, agent, admit, budget, briefing, deferUntil, observe, statusline, sessionCost, services, models, quota, envFor, forSession, spend, balance, refreshBalance, view, save, setKey, remove, test, tick,
    has: (id) => !!get(id),
    home: (id, driver) => home(id, driver),
    // After a page opened: the balance, if it is due.
    touch: () => { tick().catch((e) => logLimited('provider-tick', e)); },
    setMissionOf: (fn) => { missionOf = fn; },
    onChange: (fn) => { onChange = fn; },
    onBudget: (fn) => { listeners.add(fn); },
    lookUp,
    routes(route) {
      const post = (path, fn) => route('POST', path, async (req) => fn(await readJson(req)));
      route('GET', '/providers', () => view());
      route('GET', '/providers/spend', (req, res, query) => spend(query.get('id')));
      route('GET', '/providers/export', (req, res, query) => {
        const id = query.get('id');
        need(id);
        const from = periods()[query.get('period') || 'month'];
        if (from === undefined) throw new HttpError(400, 'period is today, week or month', { code: 'provider.badField', params: { field: 'period' } });
        const text = csv(ledgerOf(id).all(), from);
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${id}-${dayKey(now())}.csv"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(text);
      });
      post('/providers/save', save);
      post('/providers/key', setKey);
      post('/providers/test', test);
      post('/providers/balance', ({ id }) => refreshBalance(id, { force: true }));
      post('/providers/remove', remove);
    },
    stop() {
      stopped = true;
      clearInterval(clock);
      for (const timer of timers.values()) clearTimeout(timer);
    }
  };
}

module.exports = { createProviders, WARN_AT };
