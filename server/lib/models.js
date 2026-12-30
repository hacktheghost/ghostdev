'use strict';
// The models each agent can be started with: what a picker offers and what other parts ask about
// a model. The agent's own listing wins (`modelList` in agents.js: `codex debug models`,
// `agy models`, `opencode models`; none sends a prompt); where there is none, or it fails, the
// table below, which says when it was last checked. Any other name can still be typed.
//
//   list(agentId, { refresh })  -> { agent, provider, source, verified, checkedAt, models, custom, change }
//   describe(agentId, model)    -> { id, name, family, context, vision, provider, known }  (never null)
//   quota(agentId, model, { account }) -> { pct, resetsAt, exhausted, model?, resetsDay? } or null
//                                  when nothing is known; `model` when it is that model's own limit
//   offer(agentId, { refresh }) -> list() with the `quota` of each model, as
//   GET /agents/models?agent=ID[&refresh=1] answers it
//
// `family` joins a model with the limits a provider counts per family (Claude: fable, opus,
// sonnet, haiku; Antigravity: gemini, other). null means not known, not zero. FAMILIES is the only
// table of them: list() sends it along, for names somebody types (web/js/topbar/limits-model.js).
const { run } = require('./exec');
const { HttpError } = require('./http');

const KEEP_MS = 6 * 60 * 60 * 1000;
const FAILED_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 15000;
const MAX = 400;

const M = 1000000;
const TABLES = {
  // https://code.claude.com/docs/en/model-config: aliases, and what each resolves to.
  claude: {
    verified: '2026-12-29',
    models: [
      { id: 'opus', name: 'Opus (latest)', family: 'opus', context: M, vision: true },
      { id: 'sonnet', name: 'Sonnet (latest)', family: 'sonnet', context: M, vision: true },
      { id: 'fable', name: 'Fable (latest)', family: 'fable', context: M, vision: true },
      { id: 'haiku', name: 'Haiku (latest)', family: 'haiku', context: null, vision: true },
      { id: 'opusplan', name: 'Opus to plan, Sonnet to build', family: 'opus', context: null, vision: true },
      { id: 'claude-opus-5-5', name: 'Opus 5.5', family: 'opus', context: M, vision: true },
      { id: 'claude-fable-5-2', name: 'Fable 5.2', family: 'fable', context: M, vision: true },
      { id: 'claude-haiku-5-5', name: 'Haiku 5.5', family: 'haiku', context: null, vision: true }
    ]
  },
  // The catalogue bundled with the CLI: codex-rs/models-manager/models.json at github.com/openai/codex.
  codex: {
    verified: '2026-12-29',
    models: [['gpt-6.3-astra', 'GPT-6.3-Astra', 272000], ['gpt-6.2-sol', 'GPT-6.2-Sol', 500000], ['gpt-6.2-astra', 'GPT-6.2-Astra', 272000],
      ['gpt-6.1-terra', 'GPT-6.1 Terra', 500000], ['gpt-6.1-sol', 'GPT-6.1-Sol', 500000], ['gpt-6-astra', 'GPT-6-Astra', 272000],
      ['gpt-6-sol', 'GPT-6-Sol', 272000], ['gpt-6-luna', 'GPT-6-Luna', 272000], ['gpt-5.6-sol', 'GPT-5.6-Sol', 272000],
      ['gpt-5.6-terra', 'GPT-5.6-Terra', 272000], ['gpt-5.6-luna', 'GPT-5.6-Luna', 272000], ['gpt-5.5', 'GPT-5.5', 272000]]
      .map(([id, name, context]) => ({ id, name, family: 'gpt', context, vision: true }))
  }
};

const entry = (m) => Object.assign({ family: null, context: null, vision: null }, m);
// family -> what the name of its models has in it, tried in this order.
const CLAUDE = { fable: 'fable', opus: 'opus', sonnet: 'sonnet', haiku: 'haiku' };
const FAMILIES = {
  claude: CLAUDE,
  antigravity: { gemini: 'gemini', other: [...Object.values(CLAUDE), 'claude', 'gpt', 'oss'].join('|') },
  any: Object.assign({}, CLAUDE, { gpt: '^gpt|/gpt', gemini: 'gemini' })
};
const familiesOf = (agent) => FAMILIES[agent] || FAMILIES.any;
const familyOf = (agent, id) => (Object.entries(familiesOf(agent)).find(([, has]) => new RegExp(has, 'i').test(String(id))) || [null])[0];
const plain = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

// `codex debug models`: { models: [{ slug, display_name, visibility, context_window, input_modalities, priority }] }.
function parseCodex(text) {
  let data;
  try { data = JSON.parse(text); } catch (e) { return null; }
  const list = Array.isArray(data && data.models) ? data.models : null;
  return list && list.filter((m) => m && typeof m.slug === 'string' && m.visibility !== 'hide')
    .sort((a, b) => (a.priority || 0) - (b.priority || 0))
    .map((m) => ({
      id: m.slug, name: m.display_name || m.slug, context: Number.isFinite(m.context_window) ? m.context_window : null,
      vision: Array.isArray(m.input_modalities) ? m.input_modalities.includes('image') : null
    }));
}

// One model per line: a name alone, or an id and a name apart by a tab or several spaces.
function parseLines(text) {
  const out = [];
  for (const raw of String(text).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const l = raw.replace(/^\s*[*•>-]\s+/, '').trim();
    if (!l || /:$/.test(l) || l.length > 200) continue;
    const [id, name] = l.split(/\t+|\s{2,}/).map((s) => s.trim());
    if (/^[A-Za-z0-9][A-Za-z0-9 ._:/[\]()@#+-]{0,100}$/.test(id)) out.push({ id, name: name || id });
  }
  return out;
}

function createModels({ cfg, agents, resolvePath, usage = null, agentLogs = null, runCmd = run, now = Date.now }) {
  const asking = /^(off|false|0)$/i.test(String((cfg.env && cfg.env.GHOSTDEV_AGENT_MODELS) || '').trim()) ? false : true;
  const cache = new Map(); // agent id -> { at, models, ok }
  const busy = new Map();

  const familyId = (def) => { const base = agents.traits.family(def); return base ? base.id : null; };

  async function fromCli(def) {
    const args = agents.traits.trait(def, 'modelList');
    if (!args || !asking) return null;
    const path = await agents.locate(def.command);
    if (!path) return null;
    const res = await runCmd(path, args, { timeout: TIMEOUT_MS, maxBuffer: 8 << 20, env: { PATH: await resolvePath(), NO_COLOR: '1' }, baseEnv: cfg.env });
    if (res.code !== 0) return null;
    const base = familyId(def);
    const list = base === 'codex' ? parseCodex(res.stdout) : parseLines(res.stdout);
    return list && list.length ? list.slice(0, MAX).map((m) => entry(Object.assign({ family: familyOf(base, `${m.id} ${m.name}`) }, m))) : null;
  }

  async function ask(def, refresh) {
    const hit = cache.get(def.id);
    if (hit && !refresh && now() - hit.at < (hit.models ? KEEP_MS : FAILED_MS)) return hit;
    if (!busy.has(def.id)) {
      busy.set(def.id, fromCli(def).catch(() => null).then((models) => {
        const fresh = { at: now(), models };
        cache.set(def.id, fresh);
        return fresh;
      }).finally(() => busy.delete(def.id)));
    }
    return busy.get(def.id);
  }

  const require_ = (id) => {
    const def = typeof id === 'string' ? agents.get(id) : null;
    if (!def) throw new HttpError(404, 'no such agent', { code: 'agent.notFound', params: {} });
    return def;
  };

  async function list(id, { refresh = false } = {}) {
    const def = require_(id);
    const can = agents.traits.capabilities(def);
    const table = TABLES[familyId(def)] || null;
    const own = await ask(def, refresh);
    return {
      agent: def.id, provider: agents.traits.trait(def, 'provider'),
      source: own.models ? 'cli' : table ? 'table' : 'none',
      verified: own.models || !table ? null : table.verified, checkedAt: own.models ? own.at : null,
      models: own.models || (table ? table.models.map(entry) : []),
      service: familyId(def), families: familiesOf(familyId(def)),
      custom: can.model, change: can.modelSwitch, saved: can.modelSaved
    };
  }

  function describe(id, model) {
    const def = agents.get(id);
    const base = def ? familyId(def) : null;
    const hit = def && cache.get(def.id);
    const all = (hit && hit.models) || (TABLES[base] && TABLES[base].models) || [];
    const wanted = String(model || '');
    const found = all.find((m) => m.id === wanted) || all.find((m) => m.name === wanted);
    return Object.assign(entry({ id: wanted, name: wanted, family: familyOf(base, wanted) }), found,
      { provider: def ? agents.traits.trait(def, 'provider') : null, known: !!found });
  }

  // The limits known of the account in use, or of `account`; [] when nothing is.
  function limitsOf(base, account) {
    const known = ((usage && usage.get().services) || []).filter((s) => s.id === base);
    const mine = account ? known.find((s) => (s.account ? s.account.id : 'default') === account) : known.find((s) => s.active);
    if (mine) return mine.limits;
    // Codex also writes them down in its sessions, which is all there is until it was asked.
    const log = base === 'codex' && agentLogs ? agentLogs.limits('codex') : null;
    return log ? [log.primary, log.secondary].filter(Boolean).map((w) => ({ scope: 'window', pct: w.pct, resetsAt: w.resetsAt, state: w.pct >= 100 ? 'reached' : 'ok' })) : [];
  }

  // Whether `limit` stops `model`. launchWarning() in web/js/topbar/limits-model.js answers the
  // same question for the dialogs; test/models.test.js holds the two together.
  function counts(limit, id, base, model) {
    const family = model ? describe(id, model).family : null;
    if (limit.scope === 'model' && limit.model) {
      if (!model) return false; // which one the default is, nobody says
      const own = familyOf(base, limit.model);
      return own ? own === family : plain(model).includes(plain(limit.model));
    }
    // Antigravity starts with a Gemini model.
    if (limit.family) return (model ? family : 'gemini') === limit.family;
    return !limit.bucket || (!!model && plain(model).includes(plain(limit.bucket)));
  }

  // How much of the limit that `model` draws on is used: a reached one, else the fullest. One
  // that stops every model goes before the model's own.
  const weight = (l) => (l.state === 'reached' ? 1000 + (l.scope === 'model' ? 0 : 1) : l.pct);
  function quota(id, model, { account = null } = {}) {
    const def = agents.get(id);
    const base = def ? familyId(def) : null;
    if (!base) return null;
    const chosen = /^(best|default)$/i.test(model || '') ? null : model;
    const live = limitsOf(base, account).filter((l) => (l.state === 'reached' || typeof l.pct === 'number')
      && !(l.resetsAt && (l.resetsAt + (l.resetsDay ? 86400 : 0)) * 1000 < now()) && counts(l, id, base, chosen));
    if (!live.length) return null;
    const top = live.reduce((a, b) => (weight(b) > weight(a) ? b : a));
    const exhausted = top.state === 'reached';
    return Object.assign({ pct: exhausted ? 100 : Math.round(top.pct), resetsAt: top.resetsAt || null, exhausted },
      top.scope === 'model' ? { model: top.model } : {}, top.resetsDay ? { resetsDay: true } : {});
  }

  // For a picker: each model with what is left of the limit it draws on.
  async function offer(id, options) {
    const out = await list(id, options);
    return Object.assign(out, { quota: quota(id), models: out.models.map((m) => Object.assign({}, m, { quota: quota(id, m.id) })) });
  }

  return { list, describe, quota, offer };
}

module.exports = { createModels, parseCodex, parseLines, TABLES };
