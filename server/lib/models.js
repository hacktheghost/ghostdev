'use strict';
// The models each agent can be started with: what a picker offers and what other parts ask about
// a model. The agent's own listing wins (`modelList` in agents.js, asked by model-listing.js; none
// sends a prompt); where there is none, or it fails, the table of model-facts.js, which says when
// it was last checked and adds what a listing leaves out. Any other name can still be typed.
//
//   list(agentId, { refresh })  -> { agent, provider, source, verified, checkedAt, models, custom, change }
//   describe(agentId, model)    -> { id, name, provider, known } and the fields of model-facts.js  (never null)
//   quota(agentId, model, { account }) -> { pct, resetsAt, exhausted, model?, resetsDay? } or null
//                                  when nothing is known; `model` when it is that model's own limit
//   offer(agentId, { refresh }) -> list() with the `quota` of each model, as
//   GET /agents/models?agent=ID[&refresh=1] answers it
//
// `family` joins a model with the limits a provider counts per family (Claude: fable, opus,
// sonnet, haiku; Antigravity: gemini, other). null means not known, not zero. FAMILIES is the only
// table of them: list() sends it along, for names somebody types (web/js/topbar/limits-model.js).
const { run } = require('./exec');
const { askModels, parseCodex, parseLines } = require('./model-listing');
const { FIELDS, TABLES, factsOf } = require('./model-facts');
const { HttpError } = require('./http');

const KEEP_MS = 6 * 60 * 60 * 1000;
const FAILED_MS = 5 * 60 * 1000;
const MAX = 400;

const entry = (m) => Object.assign({}, FIELDS, m);
// family -> what the name of its models has in it, tried in this order.
const CLAUDE = { fable: 'fable', opus: 'opus', sonnet: 'sonnet', haiku: 'haiku' };
const FAMILIES = {
  claude: CLAUDE,
  antigravity: { gemini: 'gemini', other: [...Object.values(CLAUDE), 'claude', 'gpt', 'oss'].join('|') },
  any: Object.assign({}, CLAUDE, { gpt: '^gpt|/gpt', gemini: 'gemini', qwen: 'qwen' })
};
const familiesOf = (agent) => FAMILIES[agent] || FAMILIES.any;
const familyOf = (agent, id) => (Object.entries(familiesOf(agent)).find(([, has]) => new RegExp(has, 'i').test(String(id))) || [null])[0];
const plain = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

function createModels({ cfg, agents, resolvePath, providers = null, usage = null, agentLogs = null, runCmd = run, now = Date.now }) {
  const asking = /^(off|false|0)$/i.test(String((cfg.env && cfg.env.GHOSTDEV_AGENT_MODELS) || '').trim()) ? false : true;
  const cache = new Map(); // agent id -> { at, models, ok }
  const busy = new Map();

  const familyId = (def) => { const base = agents.traits.family(def); return base ? base.id : null; };

  async function fromCli(def) {
    const how = agents.traits.trait(def, 'modelList');
    if (!how || !asking) return null;
    const path = await agents.locate(def.command);
    if (!path) return null;
    const models = await askModels(path, how, { runCmd, env: { PATH: await resolvePath(), NO_COLOR: '1' }, baseEnv: cfg.env });
    const base = familyId(def);
    // What the CLI says goes before what is written down here.
    return models && models.length ? models.slice(0, MAX).map(({ of, ...m }) => entry(Object.assign(
      { family: familyOf(base, `${m.id} ${m.name}`) }, factsOf(base, of || m.id), m, { available: how.account ? true : null }))) : null;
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

  // An agent of a model provider has the provider's models, not those of the CLI that drives it.
  const provided = (def) => (def && def.modelProvider && providers ? providers.models(def.id) : null);

  async function list(id, { refresh = false } = {}) {
    const def = require_(id);
    const can = agents.traits.capabilities(def);
    const theirs = provided(def);
    if (theirs) {
      return {
        agent: def.id, provider: def.provider, source: 'provider', verified: (theirs[0] || {}).verified || null, checkedAt: null,
        models: theirs.map(entry), service: def.id, families: {}, custom: can.model, change: can.modelSwitch, saved: false, driver: def.modelProvider.driverName, default: def.modelProvider.model
      };
    }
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
    const theirs = provided(def);
    if (theirs) {
      const name = String(model || '').replace(/\[1m\]$/i, '');
      const own = theirs.find((m) => m.id === name || m.name === name);
      return Object.assign(entry({ id: name, name }), own, { provider: def.provider, known: !!own });
    }
    const base = def ? familyId(def) : null;
    const hit = def && cache.get(def.id);
    // An alias the listing leaves out (`fable`) is still in the table.
    const all = [...((hit && hit.models) || []), ...((TABLES[base] && TABLES[base].models) || [])];
    const wanted = String(model || '');
    const found = all.find((m) => m.id === wanted) || all.find((m) => m.name === wanted);
    return Object.assign(entry(Object.assign({ family: familyOf(base, wanted) }, factsOf(base, wanted), { id: wanted, name: wanted })), found,
      { provider: def ? agents.traits.trait(def, 'provider') : null, known: !!found });
  }

  // The service of GET /usage whose limits an agent draws on. One that is
  // not there is not known: quota() answers null.
  const quotaService = (base) => base;

  // The limits known of the account in use, or of `account`; [] when nothing is.
  function limitsOf(base, account) {
    const known = ((usage && usage.get().services) || []).filter((s) => s.id === quotaService(base));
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
  function drawnOn(id, base, model, account) {
    const chosen = /^(best|default)$/i.test(model || '') ? null : model;
    return limitsOf(base, account).filter((l) => (l.state === 'reached' || typeof l.pct === 'number')
      && !(l.resetsAt && (l.resetsAt + (l.resetsDay ? 86400 : 0)) * 1000 < now()) && counts(l, id, base, chosen));
  }
  function quota(id, model, { account = null } = {}) {
    const def = agents.get(id);
    if (def && def.modelProvider && providers) return providers.quota(def.id); // what is left of its cap
    const base = def ? familyId(def) : null;
    if (!base) return null;
    const live = drawnOn(id, base, model, account);
    if (!live.length) return null;
    const top = live.reduce((a, b) => (weight(b) > weight(a) ? b : a));
    const exhausted = top.state === 'reached';
    return Object.assign({ pct: exhausted ? 100 : Math.round(top.pct), resetsAt: top.resetsAt || null, exhausted },
      top.scope === 'model' ? { model: top.model } : {}, top.resetsDay ? { resetsDay: true } : {});
  }

  // Every limit that `model` draws on, with the service it belongs to: { service, name, limits,
  // checkedAt, expired: windows that reset since they were read }. For whoever holds each one
  // against a ceiling of its own (modules/orchestration/company/brakes.js).
  function limits(id, model) {
    const def = agents.get(id);
    const base = def ? familyId(def) : null;
    if (!base) return { service: id, name: def ? def.name : id, limits: [], checkedAt: null, expired: [] };
    const known = ((usage && usage.get().services) || []).find((s) => s.id === quotaService(base) && s.active);
    const builtin = agents.get(base);
    return {
      service: base, name: known ? known.name : builtin ? builtin.name : def.name, limits: drawnOn(id, base, model, null),
      checkedAt: known ? known.checkedAt : null, expired: usage && usage.expired ? usage.expired(base) : []
    };
  }

  // For a picker: each model with what is left of the limit it draws on.
  async function offer(id, options) {
    const out = await list(id, options);
    return Object.assign(out, { quota: quota(id), models: out.models.map((m) => Object.assign({}, m, { quota: quota(id, m.id) })) });
  }

  return { list, describe, quota, limits, offer };
}

module.exports = { createModels, parseCodex, parseLines, TABLES };
