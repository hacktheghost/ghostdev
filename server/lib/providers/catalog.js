'use strict';
// Model providers: services that sell a model by the token and speak the API of somebody else, so
// that an agent CLI made for that API can work with their models. A preset holds what the
// provider's own documentation says, read on READ_ON; nothing here was run against a real one,
// which `checked` says: 'docs' (read there) and never more. Every value can be edited, because
// they change. docs/providers.md has the addresses and the table.
//
//   api         the base URLs: `anthropic` (the CLI adds /v1/messages), `openai` (/chat/completions)
//   models      id, name and the fields of model-facts.js; price: USD per million tokens,
//               { in, cached, out } at the full rate; null is not known, never free
//   roles       which model does the small jobs (`small`) and the subagents (`subagent`)
//   peak        { windows: [[from, to]] in minutes UTC, days: [0-6], factor } the hours at the full
//               price; outside them it is price * factor. null: one price all day
//   aliases     [prefix, model]: names the provider accepts and bills as one of its models
//   balance     { path, base: 'openai'|'anthropic', kind }: where it tells what is left (client.js)
//   limits      what its endpoint ignores or refuses of what the CLI could use: codes the interface
//               translates; docs/providers.md explains each
//   env         more variables its documentation asks for, per driver
//   serverChecks  whether it passes Claude Code's server-side auto mode check through (auto-mode.js):
//               true only where its documentation says so; null is not known, and counts as no
//   local       a program on the user's own machine: no key needed, nothing to pay
const { HttpError } = require('../http');

const READ_ON = '2026-12-30';
const K = 1000, M = 1000000;
const model = (id, name, facts = {}) => Object.assign({ id, name, context: null, maxOutput: null, vision: null, tools: true, thinking: null, price: null }, facts);

const PRESETS = [
  {
    id: 'deepseek', name: 'DeepSeek', mark: 'deepseek', checked: 'docs',
    docs: 'https://api-docs.deepseek.com/guides/anthropic_api', pricing: 'https://api-docs.deepseek.com/quick_start/pricing',
    keys: 'https://platform.deepseek.com/api_keys', topUp: 'https://platform.deepseek.com/top_up', privacy: 'https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html', country: 'CN',
    api: { anthropic: 'https://api.deepseek.com/anthropic', openai: 'https://api.deepseek.com' },
    models: [
      model('deepseek-flash', 'DeepSeek Flash', { context: M, maxOutput: 384 * K, vision: true, thinking: true, price: { in: 0.3, cached: 0.006, out: 1.2 } }),
      model('deepseek-v4-pro', 'DeepSeek V4 Pro', { context: M, maxOutput: 384 * K, vision: false, thinking: true, price: { in: 1.32, cached: 0.044, out: 3.96 } })
    ],
    model: 'deepseek-flash', roles: { small: 'deepseek-flash', subagent: 'deepseek-flash' }, effort: 'max', compactWindow: 786432,
    peak: { windows: [[60, 240], [360, 600]], days: [1, 2, 3, 4, 5], factor: 0.5 },
    aliases: [['claude-opus', 'deepseek-v4-pro'], ['claude', 'deepseek-flash'], ['deepseek-v4-flash', 'deepseek-flash']],
    balance: { path: '/user/balance', base: 'openai', kind: 'deepseek' },
    limits: ['mcpServers', 'cacheControl', 'toolChoice', 'imagesByModel'],
    serverChecks: false, // its Anthropic API ignores the anthropic-beta header the check travels with (read on 2026-12-31)
    test: { thinking: { type: 'disabled' } }, caps: { day: 2, month: 30 }, lowBalance: 2
  },
  {
    id: 'kimi', name: 'Kimi (Moonshot AI)', mark: null, checked: 'docs',
    docs: 'https://platform.kimi.ai/docs/guide/claude-code-kimi.md', pricing: 'https://platform.kimi.ai/docs/pricing/chat', keys: 'https://platform.kimi.ai/console/api-keys', topUp: 'https://platform.kimi.ai/console/pay', privacy: null, country: null,
    api: { anthropic: 'https://api.moonshot.ai/anthropic', openai: 'https://api.moonshot.ai/v1' },
    models: [model('kimi-k3', 'Kimi K3', { context: M })],
    model: 'kimi-k3', effort: 'max', compactWindow: M, balance: { path: '/users/me/balance', base: 'openai', kind: 'moonshot' }, limits: ['unknownLimits'], caps: { day: 2, month: 30 }, lowBalance: 2
  },
  {
    id: 'zai', name: 'Z.ai (GLM)', mark: null, checked: 'docs',
    docs: 'https://docs.z.ai/devpack/tool/claude', pricing: 'https://docs.z.ai/guides/overview/pricing', keys: 'https://z.ai/manage-apikey/apikey-list', topUp: null, privacy: null, country: null,
    api: { anthropic: 'https://api.z.ai/api/anthropic', openai: null },
    models: [model('glm-5.4', 'GLM-5.4', { context: M, price: { in: 1.4, cached: 0.26, out: 4.4 } }), model('glm-5.3-flash', 'GLM-5.3 Flash', { context: M, price: { in: 0.15, cached: 0.03, out: 0.5 } })],
    model: 'glm-5.4', roles: { small: 'glm-5.3-flash' }, compactWindow: M, env: { claude: { API_TIMEOUT_MS: '3000000' } }, limits: ['unknownLimits'], caps: { day: 2, month: 30 }
  },
  {
    id: 'openrouter', name: 'OpenRouter', mark: null, checked: 'docs',
    docs: 'https://openrouter.ai/docs/guides/coding-agents/claude-code-integration', pricing: 'https://openrouter.ai/models', keys: 'https://openrouter.ai/settings/keys', topUp: 'https://openrouter.ai/settings/credits', privacy: 'https://openrouter.ai/privacy', country: null,
    api: { anthropic: 'https://openrouter.ai/api', openai: 'https://openrouter.ai/api/v1' },
    models: [model('anthropic/claude-sonnet-5', 'Claude Sonnet 5', { context: M, vision: true }), model('anthropic/claude-opus-5.5', 'Claude Opus 5.5', { context: M, vision: true })],
    model: 'anthropic/claude-sonnet-5', balance: { path: '/credits', base: 'openai', kind: 'openrouter' }, limits: ['otherModels'], caps: { day: 2, month: 30 }, lowBalance: 2
  },
  {
    id: 'ollama', name: 'Ollama', mark: null, checked: 'docs', local: true,
    docs: 'https://docs.ollama.com/integrations/claude-code', pricing: null, keys: null, topUp: null, privacy: null, country: null,
    api: { anthropic: 'http://localhost:11434', openai: 'http://localhost:11434/v1' }, token: 'ollama', models: [], model: null, limits: ['localContext']
  },
  {
    id: 'lmstudio', name: 'LM Studio', mark: null, checked: 'docs', local: true,
    docs: 'https://lmstudio.ai/docs/integrations/claude-code', pricing: null, keys: null, topUp: null, privacy: null, country: null,
    api: { anthropic: 'http://localhost:1234', openai: 'http://localhost:1234/v1' }, token: 'lmstudio', env: { claude: { CLAUDE_CODE_ATTRIBUTION_HEADER: '0' } }, models: [], model: null, limits: ['localContext']
  },
  { id: 'other', name: 'Other', mark: null, checked: null, docs: null, pricing: null, keys: null, topUp: null, privacy: null, country: null, api: { anthropic: null, openai: null }, models: [], model: null, limits: ['unknownLimits'] }
].map((p) => Object.assign({ readOn: p.checked ? READ_ON : null, roles: {}, effort: null, compactWindow: null, peak: null, aliases: [], balance: null, env: {}, test: {}, token: null, serverChecks: null, local: false, caps: { day: null, month: null }, lowBalance: null }, p));

const presetOf = (id) => PRESETS.find((p) => p.id === id) || null;

// ---- what the user may write ----------------------------------------------------------

const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/[\]()@#+-]{0,100}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const bad = (field, message) => new HttpError(400, message, { code: 'provider.badField', params: { field } });

// This machine or a private network, where a model server without TLS is normal.
function isLocalHost(host) {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (name === 'localhost' || name === '::1' || name.endsWith('.local') || name.endsWith('.lan') || name.endsWith('.internal')) return true;
  return /^(127|10)\.\d+\.\d+\.\d+$|^192\.168\.\d+\.\d+$|^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$|^f[cd][0-9a-f]{2}:/.test(name);
}

function cleanUrl(value, field) {
  if (value === null || value === undefined || value === '') return null;
  let url;
  try { url = new URL(String(value).trim()); } catch (e) { throw bad(field, `${field} is not an address`); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.href.length > 300) throw bad(field, `${field} must be a plain http(s) address`);
  // A key must not travel in the clear over the internet.
  if (url.protocol === 'http:' && !isLocalHost(url.hostname)) throw new HttpError(400, `${field} must start with https:// (http is for this machine or a private network)`, { code: 'provider.insecureUrl', params: { field } });
  return url.href.replace(/\/+$/, '');
}

const amount = (value, field, max = 1000000) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (typeof value === 'boolean' || !Number.isFinite(n) || n < 0 || n > max) throw bad(field, `${field} must be a number between 0 and ${max}`);
  return n;
};
const flag = (value) => (typeof value === 'boolean' ? value : null);

function cleanModel(input) {
  if (!input || typeof input !== 'object' || typeof input.id !== 'string' || !MODEL_RE.test(input.id.trim())) throw bad('models', 'every model needs a valid name');
  const id = input.id.trim().replace(/\[1m\]$/i, '');
  const price = input.price && typeof input.price === 'object' ? { in: amount(input.price.in, 'price', 100000), cached: amount(input.price.cached, 'price', 100000), out: amount(input.price.out, 'price', 100000) } : null;
  return {
    id, name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : id,
    context: amount(input.context, 'context', 100 * M), maxOutput: amount(input.maxOutput, 'maxOutput', 100 * M),
    vision: flag(input.vision), tools: flag(input.tools), thinking: flag(input.thinking),
    // Half a price would be a wrong one.
    price: price && price.in !== null && price.out !== null ? price : null
  };
}

function cleanPeak(input) {
  if (input === null || input === undefined) return null;
  const { windows, days, factor } = input;
  const minute = (n) => Number.isInteger(n) && n >= 0 && n <= 1440;
  if (!Array.isArray(windows) || !windows.length || windows.length > 8 || !windows.every((w) => Array.isArray(w) && w.length === 2 && w.every(minute) && w[0] < w[1])) throw bad('peak', 'peak hours are pairs of minutes of the day, in UTC');
  if (!Array.isArray(days) || !days.length || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw bad('peak', 'peak days are numbers from 0 (Sunday) to 6');
  if (typeof factor !== 'number' || !(factor >= 0 && factor <= 1)) throw bad('peak', 'the off-peak factor is between 0 and 1');
  return { windows: windows.map((w) => w.slice()).sort((a, b) => a[0] - b[0]), days: [...new Set(days)].sort(), factor };
}

// The provider that `body` describes, on top of `before` (the stored one) or of its preset.
// Only what may be edited is taken; everything else comes from the preset.
function cleanProvider(body, before) {
  const preset = presetOf(before ? before.preset : body.preset || 'other');
  if (!preset) throw bad('preset', 'no such provider in the catalog');
  const base = before || Object.assign(structuredClone({ api: preset.api, models: preset.models, model: preset.model, roles: preset.roles, effort: preset.effort, compactWindow: preset.compactWindow, peak: preset.peak, caps: preset.caps, lowBalance: preset.lowBalance }),
    { preset: preset.id, name: preset.name === 'Other' ? '' : preset.name, driver: null, enabled: true, offPeakAutomations: false });
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
  const out = structuredClone(base);

  if (has('name')) out.name = typeof body.name === 'string' ? body.name.replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
  if (!out.name || out.name.length > 60) throw bad('name', 'name is required (at most 60 characters)');
  if (has('api')) {
    const api = body.api && typeof body.api === 'object' ? body.api : {};
    for (const kind of ['anthropic', 'openai']) if (api[kind] !== undefined) out.api[kind] = cleanUrl(api[kind], kind);
  }
  if (!out.api.anthropic && !out.api.openai) throw bad('api', 'give at least one address: Anthropic-compatible or OpenAI-compatible');
  if (has('models')) {
    if (!Array.isArray(body.models) || body.models.length > 40) throw bad('models', 'models is a list of at most 40');
    out.models = body.models.map(cleanModel);
    if (new Set(out.models.map((m) => m.id)).size !== out.models.length) throw bad('models', 'a model is there twice');
  }
  if (!out.models.length) throw bad('models', 'name at least one model');
  const known = (id) => out.models.some((m) => m.id === id);
  if (has('model')) out.model = body.model;
  if (!known(out.model)) { if (has('model') && body.model) throw bad('model', 'the default model is not in the list'); out.model = out.models[0].id; }
  if (has('roles')) out.roles = Object.assign({}, body.roles);
  out.roles = Object.fromEntries(['small', 'subagent'].filter((r) => known((out.roles || {})[r])).map((r) => [r, out.roles[r]]));
  if (has('effort')) { if (body.effort && !EFFORTS.includes(body.effort)) throw bad('effort', `effort is one of ${EFFORTS.join(', ')}`); out.effort = body.effort || null; }
  if (has('compactWindow')) { out.compactWindow = amount(body.compactWindow, 'compactWindow', 100 * M); if (out.compactWindow && out.compactWindow < 100000) throw bad('compactWindow', 'the compact window is at least 100000 tokens'); }
  if (has('peak')) out.peak = cleanPeak(body.peak);
  if (has('caps')) { const caps = body.caps || {}; out.caps = { day: caps.day === undefined ? out.caps.day : amount(caps.day, 'caps'), month: caps.month === undefined ? out.caps.month : amount(caps.month, 'caps') }; }
  if (has('lowBalance')) out.lowBalance = amount(body.lowBalance, 'lowBalance');
  if (has('driver')) { if (body.driver !== null && !['claude', 'qwen'].includes(body.driver)) throw bad('driver', 'driver is claude or qwen'); out.driver = body.driver; }
  for (const key of ['enabled', 'offPeakAutomations']) if (has(key)) { if (typeof body[key] !== 'boolean') throw bad(key, `${key} is true or false`); out[key] = body[key]; }
  return out;
}

module.exports = { PRESETS, presetOf, cleanProvider, cleanUrl, isLocalHost, ID_RE, READ_ON };
