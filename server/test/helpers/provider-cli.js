'use strict';
// A stand-in `claude` or `qwen` (by the name it is started with) for the tests of model providers
// and scripts/ui-providers-check.mjs. It really asks the address its environment names, with the
// key from there, writes down the tokens the way the real CLI does, and fires Claude Code's hooks.
//
// GHOSTDEV_FAKE_LOG_DIR: <session>.cli.json there holds its arguments and every variable of its
// environment that matters. A prompt "sub" also writes a subagent's answer, "exit" ends it with
// the totals line of Claude Code, 50 tokens more than the answers (its background requests).
// Screens that wait for ENTER: "notice-billing" in a turn is Claude Code's notice about auto mode,
// "notice-other" one that nobody knows, and "notice-start" a warning before anything else.
const fs = require('fs');
const P = require('path');
const http = require('http');
const readline = require('readline');
const crypto = require('crypto');
const { spawn } = require('child_process');

const NAME = P.basename(process.argv[1]).replace(/\.(js|cmd|exe)$/, '');
const argv = process.argv.slice(2);
const env = process.env;
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);

if (argv.includes('--version')) { console.log(NAME === 'claude' ? '2.1.358 (Claude Code)' : '0.34.0'); process.exit(0); }
if (argv[0] === 'auth') { console.log('{"loggedIn":false,"authMethod":"none"}'); process.exit(1); }
// Under its own name nobody started it as a CLI: `node --test` without files does.
if (!env.GHOSTDEV_SESSION || NAME === 'provider-cli') process.exit(0);

const kept = Object.fromEntries(Object.entries(env).filter(([k]) => /^(ANTHROPIC|CLAUDE|OPENAI|QWEN|API_TIMEOUT|DEEPSEEK)/.test(k)));
if (env.GHOSTDEV_FAKE_LOG_DIR) fs.writeFileSync(P.join(env.GHOSTDEV_FAKE_LOG_DIR, `${env.GHOSTDEV_SESSION}.cli.json`), JSON.stringify({ name: NAME, argv, env: kept }));

let model = (flag('--model') || env.ANTHROPIC_MODEL || env.OPENAI_MODEL || 'claude-opus-5-6').replace(/\[1m\]$/, '');
const home = NAME === 'claude' ? env.CLAUDE_CONFIG_DIR || P.join(env.HOME || env.USERPROFILE, '.claude') : env.QWEN_HOME || P.join(env.HOME || env.USERPROFILE, '.qwen');
const conversation = flag('--resume') || flag('--session-id') || crypto.randomUUID();
const file = P.join(home, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'), `${conversation}.jsonl`);
const append = (to, line) => { fs.mkdirSync(P.dirname(to), { recursive: true }); fs.appendFileSync(to, JSON.stringify(line) + '\n'); };
const totals = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

function post(url, headers, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request(url, { method: 'POST', timeout: 5000, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers) }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { try { resolve(JSON.parse(text)); } catch (e) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.end(data);
  });
}
function sh(command, input) {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', resolve);
    child.on('close', resolve);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const settings = flag('--settings') ? JSON.parse(fs.readFileSync(flag('--settings'), 'utf8')) : null;
async function hook(event, fields = {}) {
  if (!settings || !settings.hooks[event]) return;
  const body = Object.assign({ hook_event_name: event, session_id: conversation, transcript_path: file, cwd: process.cwd(), permission_mode: 'default' }, fields);
  const config = settings.hooks[event][0].hooks[0];
  if (config.type === 'command') await sh(config.command, JSON.stringify(body));
  else await post(config.url, config.headers, body);
}

function answer(to, id, usage, text) {
  append(to, { type: 'assistant', uuid: crypto.randomUUID(), parentUuid: null, isSidechain: false, sessionId: conversation, cwd: process.cwd(), version: '2.1.358', timestamp: new Date().toISOString(),
    message: { id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage } });
  totals.inputTokens += usage.input_tokens; totals.outputTokens += usage.output_tokens; totals.cacheReadInputTokens += usage.cache_read_input_tokens; totals.cacheCreationInputTokens += usage.cache_creation_input_tokens || 0;
}

const NOTICES = {
  'notice-billing': ["We're changing auto mode to no longer charge for classifier requests in Claude Code.\n  However, this session isn't eligible because your requests go through 127.0.0.1, which isn't\n  compatible with this update.\n\n  Auto mode works for now, and its classifier requests are billed as before. These classifier requests will\n  end by February 16, 2027.", 'enter to continue · esc to cancel'],
  'notice-other': ['The terms of this service change on Monday.\n  By going on you accept them.', 'press enter to continue'],
  'notice-start': ['WARNING: running without permission checks\n\n  By proceeding, you accept all responsibility.\n\n  ❯ No, exit\n    Yes, I accept', 'enter to confirm · esc to cancel']
};
// The notice named in the prompt, until a line comes in; a hook tells nobody about it.
async function stop(prompt, names, next) {
  const name = names.find((n) => prompt && prompt.includes(n));
  if (!name) return;
  process.stdout.write(`\n${'─'.repeat(60)}\n  ${NOTICES[name][0]}\n\n  ${NOTICES[name][1]}\n`);
  await next();
  process.stdout.write('\x1b[2J\x1b[H');
}

async function turn(prompt, next) {
  await hook('UserPromptSubmit', { prompt });
  if (NAME === 'claude') await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' } });
  await stop(prompt, ['notice-billing', 'notice-other'], next);
  if (NAME === 'claude') {
    append(file, { type: 'user', uuid: crypto.randomUUID(), parentUuid: null, isSidechain: false, sessionId: conversation, cwd: process.cwd(), version: '2.1.358', timestamp: new Date().toISOString(), origin: { kind: 'human' }, message: { role: 'user', content: prompt } });
    const r = env.ANTHROPIC_BASE_URL && await post(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` }, { model, max_tokens: 100, messages: [{ role: 'user', content: prompt }] });
    if (!r || !r.usage) { console.log(`API error: ${r && r.error ? r.error.message : 'no answer'}`); return hook('StopFailure', { error: 'server_error' }); }
    // The same answer twice, as Claude Code writes one line per part of it.
    append(file, { type: 'assistant', sessionId: conversation, timestamp: new Date().toISOString(), message: { id: r.id, role: 'assistant', model, content: [], usage: Object.assign({}, r.usage, { output_tokens: 1 }) } });
    answer(file, r.id, r.usage, r.content[0].text);
    if (/\bsub\b/.test(prompt)) answer(P.join(file.slice(0, -6), 'subagents', 'agent-1.jsonl'), `${r.id}_sub`, r.usage, 'from a subagent');
    if (settings && settings.statusLine) await sh(settings.statusLine.command, JSON.stringify({ model: { id: `${model}[1m]`, display_name: `${model}[1m]` }, cost: { total_cost_usd: 99 }, context_window: { used_percentage: 3 }, rate_limits: { five_hour: { used_percentage: 77, resets_at: Math.floor(Date.now() / 1000) + 3600 } } }));
    console.log(r.content[0].text);
    return hook('Stop', { last_assistant_message: r.content[0].text });
  }
  const r = await post(`${env.OPENAI_BASE_URL}/chat/completions`, { Authorization: `Bearer ${env.OPENAI_API_KEY}` }, { model, messages: [{ role: 'user', content: prompt }] });
  if (r && r.usage) append(P.join(home, 'usage', `token-usage-${new Date().toISOString().slice(0, 7)}.jsonl`), { id: r.id, timestamp: new Date().toISOString(), sessionId: conversation, model, authType: 'openai', inputTokens: r.usage.prompt_tokens, outputTokens: r.usage.completion_tokens, cachedTokens: r.usage.prompt_tokens_details.cached_tokens });
  console.log(r && r.choices ? r.choices[0].message.content : 'API error');
}

const RULE = '─'.repeat(40);
const box = () => process.stdout.write(`\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts\x1b[2A\r\x1b[2C`);

async function main() {
  const lines = readline.createInterface({ input: process.stdin });
  const waiting = [];
  let wake = null;
  lines.on('line', (l) => { waiting.push(l); if (wake) wake(); });
  lines.on('close', () => { waiting.push(null); if (wake) wake(); });
  console.log(`${NAME} stand-in, model ${model}`);
  const next = async () => { while (!waiting.length) await new Promise((r) => { wake = r; }); return waiting.shift(); };
  const values = new Set(argv.filter((a, i) => i && argv[i - 1].startsWith('--')));
  const first = argv.includes('--') ? argv[argv.indexOf('--') + 1] : flag('--prompt-interactive') || argv.filter((a) => !a.startsWith('--') && !values.has(a)).pop();
  await stop(first, ['notice-start'], next);
  await hook('SessionStart', { source: argv.includes('--resume') ? 'resume' : 'startup' });
  if (first) await turn(first, next);
  for (;;) {
    box();
    const line = await next();
    process.stdout.write('\x1b[J');
    if (line === null) return;
    const change = /\/model (\S+)/.exec(line);
    if (change) { model = change[1].replace(/\[1m\]$/, ''); continue; }
    if (/^exit$/.test(line.trim())) {
      totals.inputTokens += 50;
      append(file, { type: 'cost-state', sessionId: conversation, modelUsage: { [`${model}[1m]`]: Object.assign({ costUSD: 99 }, totals) }, hasUnknownModelCost: true });
      await hook('SessionEnd', { reason: 'exit' });
      process.exit(0);
    }
    if (line.trim()) await turn(line, next);
  }
}
main();
