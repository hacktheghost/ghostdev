// What an agent is and can do, for every view. Pure: runs under node (test/model.test.js).
// The facts come from the server (GET /agents: `provider`, `capabilities`); only names, marks
// and colours live here. This is the single place to change how an agent looks.

// Per CLI: a file to show (`img`, the same as in ui/service-mark.js), or its letters without one.
export const MARKS = {
  claude: { img: 'brand/services/claude.svg', letters: 'Cl', color: '#d97757' },
  antigravity: { img: 'brand/services/antigravity.svg', letters: 'Ag', color: '#5b9cf5' },
  codex: { img: 'brand/services/openai.svg', letters: 'Cx', color: '#74c7a5' },
  gemini: { img: 'brand/services/gemini.svg', letters: 'Ge', color: '#8ab4f8' },
  opencode: { img: 'brand/services/opencode.svg', letters: 'Oc', color: '#c9b8a8' },
  copilot: { img: 'brand/services/github.svg', letters: 'Co', color: '#a5a2f0' },
  qwen: { img: 'brand/services/qwen.svg', letters: 'Qw', color: '#a78bfa' },
  kiro: { img: 'brand/services/kiro.svg', letters: 'Ki', color: '#c084fc' },
  pi: { img: 'brand/services/pi.svg', letters: 'Pi', color: '#94a3b8' },
  // Model providers: by the `provider` of the agent, whichever CLI drives it.
  deepseek: { img: 'brand/services/deepseek.svg', letters: 'De', color: '#4d6bfe' },
  shell: { letters: '>_', color: '#8d919a' },
};
const NAMES = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', antigravity: 'Antigravity CLI', opencode: 'opencode', copilot: 'GitHub Copilot CLI', qwen: 'Qwen Code', kiro: 'Kiro CLI', pi: 'Pi', shell: 'Shell' };

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export const nameOf = (agents, id) => (!id ? '' : agents.find((a) => a.id === id)?.name || (has(NAMES, id) ? NAMES[id] : id));

/** { img?, letters, color } of an agent; a custom one takes the mark of the CLI it runs. */
export function markOf(agent, id = agent?.id) {
  if (agent?.modelProvider && has(MARKS, agent.provider)) return MARKS[agent.provider];
  const family = agent?.modelProvider ? null : agent?.capabilities?.family;
  if (family && has(MARKS, family)) return MARKS[family];
  if (id && has(MARKS, id)) return MARKS[id];
  const letters = String(agent?.name || id || '?').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2) || '?';
  return { letters: letters[0].toUpperCase() + letters.slice(1).toLowerCase(), color: '#94a3b8' };
}

/**
 * Whether an agent can do something, and if not, the string that says why:
 * { ok, why } with `why` a key of agents/i18n.js.
 */
export function can(agent, what) {
  const c = agent?.capabilities;
  const no = (why) => ({ ok: false, why });
  if (!c) return no('ag_whyUnknown');
  if (what === 'chat') return c.chat ? { ok: true } : no(c.family === 'opencode' ? 'ag_whyChatServer' : 'ag_whyChat');
  if (what === 'model') return c.model ? { ok: true } : no(c.modelSwitch ? 'ag_whyModelInside' : 'ag_whyModel');
  if (what === 'modelSwitch') return c.modelSwitch ? { ok: true } : no('ag_whySwitch');
  if (what === 'prompt') return c.prompt ? { ok: true } : no('ag_whyPrompt');
  if (what === 'approvals') return c.approvals === 'cards' ? { ok: true } : no('ag_whyApprovals');
  return no('ag_whyUnknown');
}

/** How a model reads: the name its agent gives it, or the id made readable. */
export function modelName(id, models = []) {
  if (!id) return '';
  const found = models.find((m) => m.id === id);
  if (found) return found.name;
  const m = /^(?:[a-z.]+\.)?(?:anthropic\.)?claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  return m ? m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '') + (m[4] ? ' (1M)' : '') : id;
}

export const contextText = (n) => (!n ? '' : n >= 1e6 ? n / 1e6 + 'M' : Math.round(n / 1000) + 'k');

/**
 * What a model can do, as strings of agents/i18n.js: [{ key, vars }], only what is known. The
 * fields are those of server/lib/model-facts.js. `context: false` leaves the window out.
 */
export function modelFacts(m, { context = true } = {}) {
  if (!m) return [];
  const say = (key, vars = {}) => ({ key, vars });
  const levels = m.efforts || [];
  return [
    context && m.context && say('ag_mContext', { n: contextText(m.context) }),
    m.maxOutput && say('ag_mOutput', { n: contextText(m.maxOutput) }),
    typeof m.vision === 'boolean' && say(m.vision ? 'ag_mImages' : 'ag_mNoImages'),
    typeof m.tools === 'boolean' && say(m.tools ? 'ag_mTools' : 'ag_mNoTools'),
    m.effort ? say('ag_mEffort', { level: m.effort }) : levels.length > 0 && say('ag_mEfforts', { from: levels[0], to: levels[levels.length - 1] }),
    m.speed && has(SPEEDS, m.speed) && say(SPEEDS[m.speed]),
    m.free ? say('ag_mFree') : m.price && (typeof m.price.cached === 'number' ? say('ag_mPriceOwn', { in: m.price.in, cached: m.price.cached, out: m.price.out }) : say('ag_mPrice', { in: m.price.in, out: m.price.out })),
    m.price && typeof m.offPeak === 'number' && say('ag_mOffPeak', { pct: Math.round(m.offPeak * 100) }),
    m.bucket && has(BUCKETS, m.bucket) && say(BUCKETS[m.bucket]),
  ].filter(Boolean);
}
const SPEEDS = { fastest: 'ag_mFastest', fast: 'ag_mFast', moderate: 'ag_mModerate' };
const BUCKETS = { model: 'ag_mOwnLimit', gemini: 'ag_mGeminiLimit', other: 'ag_mOtherLimit' }; // 'account' is the usual one

/** What an agent's CLI can do: { yes, no, unknown }, each a list of keys; null when nothing is known. */
export function featureLists(agent) {
  const f = agent?.capabilities?.features;
  if (!f || !Object.values(f).some((v) => typeof v === 'boolean')) return null;
  const pick = (test) => Object.keys(FEATURES).filter((k) => test(f[k])).map((k) => FEATURES[k]);
  return { yes: pick((v) => v === true), no: pick((v) => v === false), unknown: pick((v) => typeof v !== 'boolean') };
}
const FEATURES = { images: 'ag_fImages', mcp: 'ag_fMcp', subagents: 'ag_fSubagents', plan: 'ag_fPlan', sandbox: 'ag_fSandbox', webSearch: 'ag_fWebSearch', imageGeneration: 'ag_fImageGeneration' };

/** What a quota says: { key, vars, level } or null when nothing is known. */
export function quotaText(quota) {
  if (!quota) return null;
  if (quota.exhausted) return { key: 'ag_quotaOut', vars: {}, level: 'high' };
  return { key: 'ag_quota', vars: { pct: quota.pct }, level: quota.pct >= 85 ? 'high' : quota.pct >= 65 ? 'mid' : 'ok' };
}

/** Where a review stands, from its record and the session that writes it. */
export function reviewState(record, session) {
  if (record.kind !== 'review') return null;
  if (record.feed) return record.feed.deliveredAt ? 'sent' : 'sending';
  if (!session || session.state === 'shell' || session.state === 'done') return 'ready';
  if (session.state === 'perms') return 'asks';
  if (session.state === 'error') return 'failed';
  return session.state === 'input' && session.attention === 'finished' ? 'ready' : 'working';
}

/** What to say over a session: its limit first, then the newest review it is part of. */
export function noticeFor(session, records, sessionNamed, dismissed = new Set()) {
  if (!session) return null;
  if (session.limit && !dismissed.has('limit:' + session.name + ':' + session.since)) {
    const next = records.find((r) => r.kind === 'continue' && r.from.s === session.name && r.createdAt >= session.since);
    if (!next) return { kind: 'limit', id: 'limit:' + session.name + ':' + session.since, resetsAt: session.limit.resetsAt || null, resetsDay: !!session.limit.resetsDay, model: session.limit.exhausted && session.limit.model || null };
  }
  const review = records.find((r) => r.kind === 'review' && (r.from.s === session.name || r.to.s === session.name));
  if (!review) return null;
  const state = reviewState(review, sessionNamed(review.to.s));
  const id = 'review:' + review.id + ':' + state;
  return dismissed.has(id) || state === 'sent' ? null : { kind: 'review', id, record: review, state };
}
