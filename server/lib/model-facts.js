'use strict';
// What is known of each model, for models.js: the tables used where a CLI cannot list its models,
// and the facts added to a listing that has only names. Checked by hand on VERIFIED; each value
// has its source in docs/research/model-capabilities.md. null means not known, never "no".
//
//   context    the window in tokens, in that CLI where its vendor says so
//   maxOutput  the most tokens of one answer
//   vision     reads images          tools   can call tools
//   efforts    the thinking levels it takes    effort   the one its name stands for
//   speed      'fastest' | 'fast' | 'moderate', as its vendor compares its own models
//   price      { in, out }: USD per million tokens on the vendor's API. A plan does not charge
//              it; it tells how dear a model is next to the others. A model provider's does charge it
//              (lib/providers): `cached` is the price of input from its cache, `offPeak` the factor
//              outside its peak hours, `free` a model of this machine, `thinking` whether it reasons
//   bucket     the limit it draws on: 'account' (all models share it), 'model' (one of its own),
//              'gemini' or 'other' (the two of Antigravity)
//   available  true when the CLI listed it for the account in use; null: only listed here
const VERIFIED = '2026-12-29';
const FIELDS = { family: null, context: null, maxOutput: null, vision: null, tools: null, efforts: null, effort: null, speed: null, price: null, bucket: null, available: null };

const K = 1000, M = 1000000;
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const claude = (family, context, maxOutput, efforts, inUsd, outUsd, speed = null) => ({
  family, context, maxOutput, vision: true, tools: true, efforts, speed, price: { in: inUsd, out: outUsd }, bucket: family === 'fable' ? 'model' : 'account'
});
const OLDER = LEVELS.filter((l) => l !== 'xhigh');
// Opus and Sonnet 4.6 have 1M on the API, and in Claude Code only as `name[1m]`: not said here.
const CLAUDE = {
  'claude-fable-5-2': claude('fable', M, 128 * K, LEVELS, 8, 40, 'moderate'),
  'claude-fable-5-1': claude('fable', M, 128 * K, LEVELS, 10, 50),
  'claude-fable-5': claude('fable', M, 128 * K, LEVELS, 10, 50),
  'claude-opus-5-6': claude('opus', M, 128 * K, LEVELS, 4, 20, 'moderate'),
  'claude-opus-5-5': claude('opus', M, 128 * K, LEVELS, 4, 20),
  'claude-opus-5': claude('opus', M, 128 * K, LEVELS, 5, 25),
  'claude-opus-4-8': claude('opus', M, 128 * K, LEVELS, 5, 25),
  'claude-opus-4-7': claude('opus', M, 128 * K, LEVELS, 5, 25),
  'claude-opus-4-6': claude('opus', null, 128 * K, OLDER, 5, 25),
  'claude-sonnet-5-6': claude('sonnet', M, 128 * K, LEVELS, 2, 10, 'fast'),
  'claude-sonnet-5-5': claude('sonnet', M, 128 * K, LEVELS, 2, 10),
  'claude-sonnet-5': claude('sonnet', M, 128 * K, LEVELS, 2, 10),
  'claude-sonnet-4-6': claude('sonnet', null, 128 * K, OLDER, 3, 15),
  'claude-haiku-5-5': claude('haiku', M, 128 * K, LEVELS, 0.1, 0.5, 'fastest'),
  'claude-haiku-4-5': claude('haiku', 200 * K, 64 * K, null, 1, 5)
};
const named = (id, name, of) => Object.assign({ id, name }, CLAUDE[of || id]);

// Antigravity says how large the window is for two of them, and the largest answer for none; the
// API of the same models says 1M and 64k, which its CLI need not give.
const gemini = (context, inUsd, outUsd) => ({ family: 'gemini', context, vision: true, tools: true, price: { in: inUsd, out: outUsd }, bucket: 'gemini' });
const throughAgy = (id) => Object.assign({}, CLAUDE[id], { family: 'other', bucket: 'other', context: null, maxOutput: null, efforts: null, speed: null });
const ANTIGRAVITY = {
  'gemini-4-neon': gemini(512 * K, 3, 15),
  'gemini-4-carbon': gemini(null, 4, 20),
  'gemini-helium': gemini(512 * K, 1.5, 7.5),
  'gemini-4-hydrogen': gemini(null, 1.5, 7.5),
  'gemini-pro-orchestrator': { family: 'gemini', bucket: 'gemini' }, // two models at work
  'gemini-pro-orchestrator-neon': { family: 'gemini', bucket: 'gemini' },
  'claude-opus-5-5': throughAgy('claude-opus-5-5'),
  'claude-sonnet-5-5': throughAgy('claude-sonnet-5-5')
};

const qwen = (maxOutput, efforts, inUsd, outUsd) => ({ family: 'qwen', context: M, maxOutput, vision: true, tools: true, efforts, price: { in: inUsd, out: outUsd } });
const QWEN = {
  'qwen4-max': qwen(262144, ['low', 'high', 'xhigh'], 1.5, 4.5),
  'qwen3.8-max': qwen(131072, null, 2, 6),
  'qwen3.8-flash': qwen(131072, null, 0.15, 0.47)
};

const TABLES = {
  claude: {
    verified: VERIFIED,
    models: [
      named('opus', 'Opus (latest)', 'claude-opus-5-6'), named('sonnet', 'Sonnet (latest)', 'claude-sonnet-5-6'),
      named('fable', 'Fable (latest)', 'claude-fable-5-2'), named('haiku', 'Haiku (latest)', 'claude-haiku-5-5'),
      { id: 'opusplan', name: 'Opus to plan, Sonnet to build', family: 'opus', vision: true, tools: true, bucket: 'account' },
      named('claude-opus-5-6', 'Opus 5.6'), named('claude-sonnet-5-6', 'Sonnet 5.6'), named('claude-fable-5-2', 'Fable 5.2'),
      named('claude-haiku-5-5', 'Haiku 5.5'), named('claude-opus-5-5', 'Opus 5.5'), named('claude-sonnet-5-5', 'Sonnet 5.5')
    ]
  },
  // The catalogue bundled with the CLI: codex-rs/models-manager/models.json at github.com/openai/codex.
  codex: {
    verified: VERIFIED,
    models: [['gpt-6.3-astra', 'GPT-6.3-Astra', 272000], ['gpt-6.2-sol', 'GPT-6.2-Sol', 500000], ['gpt-6.2-astra', 'GPT-6.2-Astra', 272000],
      ['gpt-6.1-terra', 'GPT-6.1 Terra', 500000], ['gpt-6.1-sol', 'GPT-6.1-Sol', 500000], ['gpt-6-astra', 'GPT-6-Astra', 272000],
      ['gpt-6-sol', 'GPT-6-Sol', 272000], ['gpt-6-luna', 'GPT-6-Luna', 272000], ['gpt-5.6-sol', 'GPT-5.6-Sol', 272000],
      ['gpt-5.6-terra', 'GPT-5.6-Terra', 272000], ['gpt-5.6-luna', 'GPT-5.6-Luna', 272000], ['gpt-5.5', 'GPT-5.5', 272000]]
      .map(([id, name, context]) => ({ id, name, family: 'gpt', context, vision: true }))
  },
  // What `agy models` printed, one line per model and thinking level.
  antigravity: {
    verified: VERIFIED,
    models: [['gemini-4-neon', 'Gemini Neon', 'low medium high xhigh'], ['gemini-4-carbon', 'Gemini Carbon', 'low medium high'],
      ['gemini-helium', 'Gemini Helium', 'low medium high xhigh'], ['gemini-4-hydrogen', 'Gemini Hydrogen', 'low medium high xhigh'],
      ['claude-opus-5-5', 'Claude Opus 5.5', 'low medium high'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5', 'low medium high']]
      .flatMap(([id, name, levels]) => levels.split(' ').map((l) => Object.assign({ id: `${id}-${l}`, name: `${name} (${l === 'xhigh' ? 'XHigh' : l[0].toUpperCase() + l.slice(1)})` }, ANTIGRAVITY[id], { effort: l })))
      .concat([['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'], ['gemini-pro-orchestrator', 'Orchestrator (Carbon)']].map(([id, name]) => Object.assign({ id, name }, ANTIGRAVITY[id])))
  },
  qwen: {
    verified: VERIFIED,
    models: [['qwen4-max', 'Qwen4-Max'], ['qwen3.8-max', 'Qwen3.8-Max'], ['qwen3.8-flash', 'Qwen3.8-Flash']].map(([id, name]) => Object.assign({ id, name }, QWEN[id]))
  }
};

const FACTS = { claude: CLAUDE, antigravity: ANTIGRAVITY, qwen: QWEN };
const VARIANT = /-(low|medium|high|xhigh|max)$/;

// What is known of the model an agent calls `id`: {} when nothing is.
function factsOf(agent, id) {
  const known = FACTS[agent];
  if (!known) return {};
  const name = String(id || '').toLowerCase().replace(/\[1m\]$/, '').replace(/-\d{8}$/, '');
  const own = (k) => (Object.prototype.hasOwnProperty.call(known, k) ? known[k] : null);
  const variant = agent === 'antigravity' ? VARIANT.exec(name) : null;
  if (variant) return Object.assign({}, own(name.replace(VARIANT, '')), { effort: variant[1] });
  return Object.assign({}, own(name));
}

module.exports = { FIELDS, TABLES, factsOf };
