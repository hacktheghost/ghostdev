'use strict';
// The agent CLIs that can work with a provider, and what each needs for it: its environment, a
// configuration folder of its own, and where it writes down the tokens it used.
//
// The folder is <state>/providers/<id>/<driver>. It is what keeps the user's own account out of
// it: Claude Code keeps its sign-in, its default model (/model saves one), its history and its
// connectors under CLAUDE_CONFIG_DIR, and Qwen Code the same under QWEN_HOME. Both CLIs, run
// against a stand-in on 2026-12-30: docs/providers.md.
const fs = require('fs');
const P = require('path');

const fsp = fs.promises;
const M = 1000000;

// Claude Code takes a window of a million tokens for a model it does not know only when its name
// ends in "[1m]"; it takes that off before it sends the name.
const wide = (model) => (model && model.context >= M ? `${model.id}[1m]` : model ? model.id : '');
const modelIn = (provider, id) => provider.models.find((m) => m.id === id) || provider.models.find((m) => m.id === provider.model) || provider.models[0];

async function readJson(file) {
  try { const j = JSON.parse(await fsp.readFile(file, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}
async function writeJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, file);
}

const claude = {
  id: 'claude', api: 'anthropic', secret: 'ANTHROPIC_AUTH_TOKEN', homeEnv: 'CLAUDE_CONFIG_DIR',
  modelArg: (model) => wide(model),
  // auto-mode.js: `auto` where auto mode is not to be used, and what keeps a session out of it.
  editsOnly: { modes: { auto: ['--permission-mode', 'acceptEdits'] }, settings: { permissions: { disableAutoMode: 'disable' } } },
  env({ provider, preset, key, home, model }) {
    const main = modelIn(provider, model);
    const small = modelIn(provider, provider.roles.small || main.id);
    const subagent = modelIn(provider, provider.roles.subagent || main.id);
    const env = {
      ANTHROPIC_BASE_URL: provider.api.anthropic, ANTHROPIC_AUTH_TOKEN: key || preset.token || 'none',
      ANTHROPIC_MODEL: wide(main), ANTHROPIC_DEFAULT_OPUS_MODEL: wide(main), ANTHROPIC_DEFAULT_SONNET_MODEL: wide(main), ANTHROPIC_DEFAULT_FABLE_MODEL: wide(main),
      ANTHROPIC_DEFAULT_HAIKU_MODEL: small.id, CLAUDE_CODE_SUBAGENT_MODEL: subagent.id,
      CLAUDE_CONFIG_DIR: home,
      // Settings files, a repository's above all, may name an endpoint or a key: not here, or the
      // provider's key would go to whatever address a cloned project says.
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
      // Nothing to Anthropic from a session that is not theirs: telemetry, feature flags, updates.
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      // Whatever the server's own environment holds of the user's account or of another service.
      ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_CUSTOM_HEADERS: '', ANTHROPIC_SMALL_FAST_MODEL: '',
      CLAUDE_CODE_USE_BEDROCK: '', CLAUDE_CODE_USE_VERTEX: '', CLAUDE_CODE_USE_FOUNDRY: ''
    };
    if (provider.effort) env.CLAUDE_CODE_EFFORT_LEVEL = provider.effort;
    // It takes 200k for a model it does not know: a smaller one has to be compacted earlier.
    const window = provider.compactWindow || (main.context && main.context < 200000 ? Math.max(100000, Math.floor(main.context * 0.8)) : null);
    if (window) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(window);
    return Object.assign(env, (preset.env || {}).claude);
  },
  // The first start of a new folder asks for a colour theme, which nobody is there to answer in a
  // crew. The folder is trusted only where ghostdev trusts it for the other CLIs too (agent-trust.js).
  async prepare(home, { trustedDir }) {
    const file = P.join(home, '.claude.json');
    const config = await readJson(file);
    const projects = config.projects && typeof config.projects === 'object' ? config.projects : {};
    const trusted = !trustedDir || (projects[trustedDir] && projects[trustedDir].hasTrustDialogAccepted === true);
    if (config.hasCompletedOnboarding === true && trusted) return;
    config.hasCompletedOnboarding = true;
    if (!trusted) config.projects = Object.assign({}, projects, { [trustedDir]: Object.assign({}, projects[trustedDir], { hasTrustDialogAccepted: true }) });
    await writeJson(file, config);
  }
};

// Qwen Code obeys the settings of a repository over its environment: a `baseUrl` there would send
// the provider's key to any address (seen against two stand-ins, docs/providers.md). Only the
// system's settings stand above a repository's, so the address is written in one of our own, on
// top of the machine's, which it takes the place of.
const SYSTEM_FILE = 'system-settings.json';
const MACHINE_SETTINGS = { win32: 'C:\\ProgramData\\qwen-code\\settings.json', darwin: '/Library/Application Support/QwenCode/settings.json' };

const qwen = {
  id: 'qwen', api: 'openai', secret: 'OPENAI_API_KEY', homeEnv: 'QWEN_HOME',
  modelArg: (model) => (model ? model.id : ''),
  env({ provider, preset, key, home, model }) {
    return Object.assign({
      OPENAI_API_KEY: key || preset.token || 'none', OPENAI_BASE_URL: provider.api.openai, OPENAI_MODEL: modelIn(provider, model).id, QWEN_HOME: home, QWEN_RUNTIME_DIR: '', QWEN_CODE_SYSTEM_SETTINGS_PATH: P.join(home, SYSTEM_FILE)
    }, (preset.env || {}).qwen);
  },
  // Its sign-in kind, and no updater of its own in each of these folders (docs/providers.md).
  async prepare(home, { provider }) {
    const machine = await readJson(MACHINE_SETTINGS[process.platform] || '/etc/qwen-code/settings.json').catch(() => ({}));
    const baseUrl = provider.api.openai;
    await writeJson(P.join(home, SYSTEM_FILE), Object.assign({}, machine, {
      env: Object.assign({}, machine.env, { OPENAI_BASE_URL: baseUrl }),
      security: Object.assign({}, machine.security, { auth: Object.assign({}, (machine.security || {}).auth, { selectedType: 'openai', baseUrl }) }),
      modelProviders: { openai: provider.models.map((m) => ({ id: m.id, name: m.name, baseUrl, envKey: 'OPENAI_API_KEY' })) }
    }));
    const file = P.join(home, 'settings.json');
    const settings = await readJson(file);
    if (settings.security && settings.security.auth && settings.general) return;
    settings.security = Object.assign({}, settings.security, { auth: Object.assign({ selectedType: 'openai' }, (settings.security || {}).auth) });
    settings.general = Object.assign({ enableAutoUpdate: false }, settings.general);
    await writeJson(file, settings);
  }
};

const DRIVERS = { claude, qwen };
// The recommended one first: Claude Code reports its state through hooks and writes every answer's tokens down.
const ORDER = ['claude', 'qwen'];
const driversFor = (provider) => ORDER.filter((id) => provider.api[DRIVERS[id].api]);
const SECRETS = Object.values(DRIVERS).map((d) => d.secret);

module.exports = { DRIVERS, driversFor, SECRETS, modelIn };
