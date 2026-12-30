'use strict';
// Antigravity CLI (`agy usage`) account quota: pure parser and a lazy poller.
const { run, which } = require('./exec');

const POLL_INTERVAL_MS = 5 * 60 * 1000;
const IDLE_STOP_MS = 30 * 60 * 1000;
const TIMEOUT_MS = 15000;
const MAX_BUFFER = 64 * 1024;

const GROUPS = {
  'gemini models': 'gemini',
  'claude and gpt models': 'other'
};
const WINDOWS = {
  'five hour limit remaining': 'fiveHour',
  'weekly limit remaining': 'sevenDay'
};

// Parse the tab-separated output of `agy usage`. Percentages in the output are remaining;
// returned percentages are used (0..100). Unknown lines are ignored. Never throws.
function parseAntigravityUsage(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const out = {
    gemini: { fiveHour: null, sevenDay: null },
    other: { fiveHour: null, sevenDay: null }
  };
  let matched = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = rawLine.split('\t');
    if (cols.length < 3) continue;
    const group = GROUPS[cols[0].trim().toLowerCase()];
    const win = WINDOWS[cols[1].trim().toLowerCase()];
    if (!group || !win) continue;
    const m = /^(\d+(?:\.\d+)?)\s*%$/.exec(cols[2].trim());
    if (!m) continue;
    const remaining = Number(m[1]);
    if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;
    const pct = Math.max(0, Math.min(100, Math.round((100 - remaining) * 100) / 100));
    const rawReset = cols[3] ? cols[3].trim() : '';
    let resetsAt = null;
    if (rawReset) {
      const ms = Date.parse(rawReset);
      if (Number.isFinite(ms)) resetsAt = Math.floor(ms / 1000);
    }
    out[group][win] = { pct, resetsAt };
    matched++;
  }
  return matched ? out : null;
}

function isDisabled(cfg) {
  const raw = cfg && cfg.env && cfg.env.GHOSTDEV_ANTIGRAVITY_USAGE;
  return String(raw || '').trim().toLowerCase() === 'off';
}

// Polls `agy usage` at most once every `intervalMs` while someone is watching: either an
// event-stream client is connected (`clients() > 0`) or `touch()` was called within `idleMs`.
function createAntigravityUsage({
  cfg,
  resolvePath,
  clients = () => 0,
  onChange = () => {},
  run: runCmd = run,
  which: whichCmd = which,
  intervalMs = POLL_INTERVAL_MS,
  idleMs = IDLE_STOP_MS,
  timeoutMs = TIMEOUT_MS,
  maxBuffer = MAX_BUFFER,
  now = () => Date.now(),
  log = console.error
}) {
  if (isDisabled(cfg)) {
    return { get: () => null, checkedAt: () => null, touch: () => {}, stop: () => {}, poll: async () => null };
  }

  let value = null;
  let readAt = null; // when `agy` last answered (ms)
  let lastSeen = -Infinity;
  let lastPollAt = -Infinity;
  let inFlight = null;
  let timer = null;
  let stopped = false;
  let errorLogged = false;

  const watched = () => clients() > 0 || (lastSeen !== -Infinity && now() - lastSeen < idleMs);

  function set(next) {
    if (JSON.stringify(next) === JSON.stringify(value)) return;
    value = next;
    if (!stopped) onChange(value);
  }

  function logOnce(message) {
    if (errorLogged) return;
    errorLogged = true;
    log(`[usage-antigravity] ${message}`);
  }

  function schedule(delay) {
    if (stopped || timer || !watched()) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped || !watched()) return;
      poll();
    }, Math.max(0, delay));
    if (timer.unref) timer.unref();
  }

  function poll() {
    if (stopped) return Promise.resolve(null);
    if (inFlight) return inFlight;
    clearTimeout(timer);
    timer = null;
    lastPollAt = now();
    inFlight = (async () => {
      try {
        const pathVar = await resolvePath();
        const bin = await whichCmd('agy', pathVar);
        if (!bin) {
          set(null);
          return null;
        }
        const res = await runCmd(bin, ['usage'], {
          baseEnv: cfg && cfg.env ? cfg.env : process.env,
          env: { PATH: pathVar },
          timeout: timeoutMs,
          maxBuffer
        });
        if (res.code !== 0) {
          const detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/)[0];
          logOnce(`agy usage exited with code ${res.code}${detail ? ': ' + detail : ''}`);
          set(null);
          return null;
        }
        const parsed = parseAntigravityUsage(res.stdout);
        if (!parsed) {
          const detail = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0];
          logOnce(`could not parse agy usage output${detail ? ': ' + detail : ''}`);
          set(null);
          return null;
        }
        errorLogged = false;
        readAt = now();
        set(parsed);
        return parsed;
      } catch (e) {
        logOnce((e && e.message) || String(e));
        set(null);
        return null;
      } finally {
        inFlight = null;
        if (!stopped && watched()) schedule(intervalMs);
      }
    })();
    return inFlight;
  }

  function touch() {
    if (stopped) return;
    lastSeen = now();
    if (inFlight) return;
    const elapsed = lastPollAt === -Infinity ? Infinity : now() - lastPollAt;
    if (elapsed >= intervalMs) poll();
    else schedule(intervalMs - elapsed);
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    timer = null;
  }

  return { get: () => value, checkedAt: () => readAt, touch, stop, poll };
}

module.exports = { parseAntigravityUsage, createAntigravityUsage, POLL_INTERVAL_MS, IDLE_STOP_MS };
