'use strict';
// Asks an agent CLI which models it offers, and reads the answer. None of these sends a prompt
// or starts a turn, and of an answer only the models are kept: Claude Code's also has the account.
//
//   askModels(path, how, { runCmd, env, baseEnv }) -> [{ id, name, ... }], or null when it failed
//   `how` is the `modelList` trait (agents.js): { args, format, input? }
const os = require('os');
const { spawn } = require('child_process');
const { spawnPlan, contained, cleanEnv, killTree } = require('./exec');

const TIMEOUT_MS = 15000;
const MAX_OUTPUT = 8 << 20;
const words = (v) => (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string') ? v : null);
const json = (text) => { try { return JSON.parse(text); } catch (e) { return null; } };

// `codex debug models`: { models: [{ slug, display_name, visibility, context_window, input_modalities, priority }] }.
function parseCodex(text) {
  const data = json(text);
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
    if (!l || /:$|\.\.\.$/.test(l) || l.length > 200) continue;
    const [id, name] = l.split(/\t+|\s{2,}/).map((s) => s.trim());
    if (/^[A-Za-z0-9][A-Za-z0-9 ._:/[\]()@#+-]{0,100}$/.test(id)) out.push({ id, name: name || id });
  }
  return out;
}

// Claude Code's answer to `initialize`, the first message of its Agent SDK (supportedModels()):
// { value, resolvedModel, displayName, supportedEffortLevels }. "default" is no model of its own.
function parseClaude(text) {
  for (const line of String(text).split('\n')) {
    const m = json(line);
    const list = m && m.type === 'control_response' && m.response && m.response.response && m.response.response.models;
    if (!Array.isArray(list)) continue;
    return list.filter((x) => x && typeof x.value === 'string' && x.value !== 'default').map((x) => Object.assign(
      { id: x.value, name: typeof x.displayName === 'string' ? x.displayName : x.value, of: typeof x.resolvedModel === 'string' ? x.resolvedModel : x.value },
      words(x.supportedEffortLevels) ? { efforts: x.supportedEffortLevels } : {}));
  }
  return null;
}

// The `models` of a new ACP session (agentclientprotocol.com). Qwen Code puts more in `_meta`. A
// model of another sign-in than the one in use cannot be started with --model alone: left out.
function parseAcp(models) {
  const list = models && Array.isArray(models.availableModels) ? models.availableModels.filter((m) => m && typeof m.modelId === 'string') : null;
  if (!list) return null;
  const meta = (m) => m._meta || {};
  const current = list.find((m) => m.modelId === models.currentModelId);
  return list.filter((m) => !current || meta(m).authType === meta(current).authType).map((m) => Object.assign(
    { id: typeof meta(m).baseModelId === 'string' ? meta(m).baseModelId : m.modelId, name: m.name || m.modelId },
    Number.isFinite(meta(m).contextLimit) ? { context: meta(m).contextLimit } : {},
    meta(m).modalities ? { vision: meta(m).modalities.image === true } : {}));
}

// ACP needs the second request sent once the first is answered: `initialize`, then `session/new`.
function askAcp(path, args, { env, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = cleanEnv(env);
    const plan = contained(spawnPlan(path, args), { env: childEnv });
    const child = spawn(plan.file, plan.args, Object.assign({ cwd: os.tmpdir(), env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] },
      process.platform === 'win32' ? { windowsHide: true } : { detached: true }, plan.options));
    let buffer = '', size = 0, over = false;
    const end = (fn, value) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      killTree(child);
      fn(value);
    };
    const timer = setTimeout(() => end(reject, new Error('timed out')), timeout);
    const say = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    child.on('error', (e) => end(reject, e));
    child.on('close', () => end(reject, new Error('ended early')));
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) { end(reject, new Error('said too much')); return; }
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const m of lines.map(json)) {
        if (!m || m.method || (m.id !== 1 && m.id !== 2)) continue;
        if (m.error) { end(reject, new Error('refused')); return; }
        if (m.id === 1) say(2, 'session/new', { cwd: os.tmpdir(), mcpServers: [] });
        else end(resolve, m.result && m.result.models);
      }
    });
    say(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

const PARSERS = { lines: parseLines, codex: parseCodex, claude: parseClaude };
async function askModels(path, how, { runCmd, env, baseEnv }) {
  if (how.format === 'acp') return parseAcp(await askAcp(path, how.args, { env: Object.assign({}, baseEnv, env) }));
  const res = await runCmd(path, how.args, { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, env, baseEnv, cwd: os.tmpdir(), input: how.input });
  return res.code === 0 ? PARSERS[how.format](res.stdout) : null;
}

module.exports = { askModels, parseCodex, parseLines, parseClaude, parseAcp };
