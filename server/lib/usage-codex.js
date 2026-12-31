'use strict';
// Codex CLI's account and limits, through the interface OpenAI documents for programs that embed
// it: `codex app-server` (JSON lines on stdin and stdout), methods account/read and
// account/rateLimits/read. No thread is started, so nothing is sent to a model. Codex itself
// talks to its service; ghostdev never sees a token.
// Field names: https://learn.chatgpt.com/docs/app-server ("Auth endpoints", "Rate limits").
const os = require('os');
const { spawn } = require('child_process');
const { spawnPlan, contained, cleanEnv, killTree } = require('./exec');

const TIMEOUT_MS = 15000;
const INTERVAL_MS = 5 * 60 * 1000;
const IDLE_MS = 30 * 60 * 1000;
const MAX_OUTPUT = 512 * 1024;

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

// Asks `methods` ([method, params]) of a fresh app-server and resolves with their results, null
// for one that answered with an error. Rejects when the server cannot be used at all.
function askAppServer(bin, methods, { env = process.env, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = cleanEnv(env);
    const plan = contained(spawnPlan(bin, ['app-server']), { env: childEnv });
    const child = spawn(plan.file, plan.args, Object.assign({ cwd: os.tmpdir(), env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] },
      process.platform === 'win32' ? { windowsHide: true } : { detached: true }, plan.options));
    const results = methods.map(() => undefined);
    let buffer = '', size = 0, over = false;
    const end = (fn, value) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      killTree(child);
      fn(value);
    };
    const timer = setTimeout(() => end(reject, new Error('codex app-server timed out')), timeout);
    const say = (message) => child.stdin.write(JSON.stringify(message) + '\n');
    child.on('error', (e) => end(reject, e));
    child.on('close', () => end(reject, new Error('codex app-server ended early')));
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) return end(reject, new Error('codex app-server said too much'));
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        let m;
        try { m = JSON.parse(line); } catch (e) { continue; }
        if (!m || typeof m !== 'object' || m.method) continue; // a notification, or a request of its own
        if (m.id === 0) {
          if (m.error) return end(reject, new Error('codex app-server refused to start'));
          say({ method: 'initialized', params: {} });
          methods.forEach(([method, params], i) => say({ method, id: i + 1, params }));
        } else if (Number.isInteger(m.id) && m.id >= 1 && m.id <= methods.length) {
          results[m.id - 1] = m.error ? null : m.result || null;
          if (results.every((r) => r !== undefined)) return end(resolve, results);
        }
      }
      return undefined;
    });
    say({ method: 'initialize', id: 0, params: { clientInfo: { name: 'ghostdev', title: 'GHOST.dev', version: '1' } } });
  });
}

// account/read -> { label, plan } of a ChatGPT sign-in; {} for anything else.
function parseAccount(result) {
  const a = result && result.account;
  return a && a.type === 'chatgpt' ? { label: text(a.email, 120), plan: text(a.planType, 40) } : {};
}

// account/rateLimits/read -> [{ id, name, reached, windows: [{ slot, pct, minutes, resetsAt }] }]
function parseRateLimits(result) {
  if (!result || typeof result !== 'object') return null;
  const byId = result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object' ? result.rateLimitsByLimitId : null;
  const buckets = byId && Object.keys(byId).length ? Object.entries(byId) : result.rateLimits ? [[result.rateLimits.limitId || 'codex', result.rateLimits]] : [];
  const out = [];
  for (const [id, b] of buckets.slice(0, 12)) {
    if (!b || typeof b !== 'object') continue;
    const windows = ['primary', 'secondary'].map((slot) => {
      const w = b[slot];
      const pct = w && number(w.usedPercent);
      return pct === null || pct === undefined ? null : { slot, pct, minutes: number(w.windowDurationMins), resetsAt: number(w.resetsAt) };
    }).filter(Boolean);
    if (windows.length) out.push({ id: String(id).slice(0, 60), name: text(b.limitName, 60), reached: !!b.rateLimitReachedType, windows });
  }
  return out.length ? out : null;
}

// Reads the limits every `intervalMs` at most, and only while somebody looks (an event stream is
// open, or touch() was called within `idleMs`), as usage-antigravity.js does.
function createCodexUsage({ cfg, agents, resolvePath, homeEnv = () => ({}), clients = () => 0, onChange = () => {}, ask = askAppServer,
  intervalMs = INTERVAL_MS, idleMs = IDLE_MS, now = Date.now, log = console.error }) {
  const off = String(cfg.env.GHOSTDEV_CODEX_USAGE || '').trim().toLowerCase() === 'off';
  let value = null, at = null, seen = -Infinity, last = -Infinity, busy = null, timer = null, stopped = false, told = false;
  const watched = () => clients() > 0 || now() - seen < idleMs;
  const envFor = async (extra) => Object.assign({}, cfg.env, { PATH: await resolvePath() }, extra);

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
    busy = (async () => {
      let next = null;
      try {
        const bin = await agents.locate('codex');
        if (bin) next = parseRateLimits((await ask(bin, [['account/rateLimits/read', {}]], { env: await envFor(homeEnv()) }))[0]);
        if (next) at = now();
      } catch (e) {
        if (!told) log(`[usage-codex] ${(e && e.message) || e}`);
        told = true;
      }
      busy = null;
      if (JSON.stringify(next) !== JSON.stringify(value)) {
        value = next;
        if (!stopped) onChange();
      }
      if (watched()) schedule(intervalMs);
      return value;
    })();
    return busy;
  }

  return {
    get: () => value,
    checkedAt: () => at,
    poll,
    touch() {
      if (off || stopped) return;
      seen = now();
      if (busy) return;
      if (now() - last >= intervalMs) poll();
      else schedule(intervalMs - (now() - last));
    },
    // Another account: what is known belongs to the previous one.
    reset() { value = null; at = null; last = -Infinity; if (watched()) this.touch(); },
    // { label, plan } of the account in `extra` (its CODEX_HOME), for accounts.js.
    async account(extra) {
      const bin = await agents.locate('codex');
      return bin ? parseAccount((await ask(bin, [['account/read', { refreshToken: false }]], { env: await envFor(extra) }))[0]) : {};
    },
    stop() { stopped = true; clearTimeout(timer); }
  };
}

module.exports = { askAppServer, parseAccount, parseRateLimits, createCodexUsage };
