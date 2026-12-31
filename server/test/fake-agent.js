'use strict';
// A stand-in coding agent for the tests (GHOSTDEV_FAKE_AGENT=1). The prompt drives it:
//   "exit:N"      print and exit with status N
//   "busy:N"      keep printing for N seconds, then wait for input
//   "permission"  (with --settings) ask for approval and wait for "y"
//   "shells:N", "agents:N"  (with --settings) end the turn with N such tasks still running
//   "ask:question"  (with --settings) ask a question and wait for an answer
//   "fail:api"      (with --settings) end the turn with an API error
//   "fail:limit"    (with --settings) end the turn because the account's limit is reached
//   "fail:fable"    (with --settings) the same, by the limit of one model
// With --settings it behaves like Claude Code towards hooks and the status line.
// GHOSTDEV_FAKE_TRANSCRIPT=1 (the interface checks, under a temporary HOME only): it also keeps
// a transcript the way Claude Code does, so the chat view has a conversation to show; the
// answer of every turn is GHOSTDEV_FAKE_REPLY, and a prompt "sh:COMMAND" runs COMMAND in the
// session's environment (the `ghostdev` command is "$GHOSTDEV_CLI"), as an agent's tool would.
// `node --test` also loads this file, so without --agent it does nothing.
// GHOSTDEV_FAKE_CONVERSATION: the id of that conversation (else one per folder).
// GHOSTDEV_FAKE_BOX=1: it waits behind an input box drawn like Claude Code's, which is what
// ghostdev looks for before it types a message.
const fs = require('fs');
const P = require('path');
const http = require('http');
const readline = require('readline');
const { spawn } = require('child_process');

function parse(argv) {
  const out = { resume: false, mode: null, model: null, settings: null, prompt: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--resume') out.resume = true;
    else if (a.startsWith('--mode=')) out.mode = a.slice(7);
    else if (a === '--model') out.model = argv[++i];
    else if (a === '--settings') out.settings = argv[++i];
    else if (a === '--plugin-dir') out.pluginDir = argv[++i];
    else if (a === '--mcp-config') out.mcp = argv[++i];
    else if (a === '--') { out.prompt = argv[i + 1]; break; }
    else out.prompt = a;
  }
  return out;
}

function report(options) {
  const dir = process.env.GHOSTDEV_FAKE_LOG_DIR;
  if (!dir || !process.env.GHOSTDEV_SESSION) return;
  const env = {};
  for (const name of ['GHOSTDEV_SESSION', 'GHOSTDEV_WORKSPACE', 'GHOSTDEV_API', 'GHOSTDEV_BASIC_AUTH', 'TELEGRAM_BOT_TOKEN', 'PATH']) {
    env[name] = process.env[name] === undefined ? null : process.env[name];
  }
  const file = P.join(dir, `${process.env.GHOSTDEV_SESSION}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.assign({ argv: process.argv.slice(2), cwd: process.cwd(), env }, options)));
  fs.renameSync(`${file}.tmp`, file);
}

// A transcript as Claude Code writes it (see server/modules/chat/claude.js): one JSON line per
// event under <config dir>/projects/<folder>/<conversation id>.jsonl.
function transcript() {
  if (process.env.GHOSTDEV_FAKE_TRANSCRIPT !== '1') return null;
  const cwd = process.cwd();
  const id = process.env.GHOSTDEV_FAKE_CONVERSATION || 'fake-' + require('crypto').createHash('sha1').update(cwd).digest('hex').slice(0, 12);
  const root = process.env.CLAUDE_CONFIG_DIR || P.join(process.env.HOME || require('os').homedir(), '.claude');
  const dir = P.join(root, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const path = P.join(dir, id + '.jsonl');
  let n = 0;
  let parent = null;
  const line = (type, message, more) => {
    const uuid = `${id}-${process.pid}-${++n}`;
    fs.appendFileSync(path, JSON.stringify(Object.assign({
      parentUuid: parent, isSidechain: false, type, uuid, timestamp: new Date().toISOString(), userType: 'external', entrypoint: 'cli',
      cwd, sessionId: id, version: '2.1.358', message
    }, more)) + '\n');
    parent = uuid;
  };
  const says = (content, stop) => line('assistant', {
    model: 'fake-1', id: `msg_${process.pid}_${n}`, type: 'message', role: 'assistant', content, stop_reason: stop,
    usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 20 }
  });
  return {
    id, path,
    user: (text) => line('user', { role: 'user', content: text }, { origin: { kind: 'human' }, promptSource: 'typed', permissionMode: 'default' }),
    toolUse: (toolId, name, input) => says([{ type: 'tool_use', id: toolId, name, input }], 'tool_use'),
    toolResult: (toolId, content) => line('user', { role: 'user', content: [{ tool_use_id: toolId, type: 'tool_result', content }] }),
    text: (text) => says([{ type: 'text', text }], 'end_turn')
  };
}

function post(hook, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request(hook.url, {
      method: 'POST', timeout: 3000,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, hook.headers)
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve(0));
    req.on('timeout', () => req.destroy());
    req.end(data);
  });
}

function sh(command, input) {
  return new Promise((resolve) => {
    // Windows: through cmd.exe, as a program without Git Bash would run a hook command.
    const child = process.platform === 'win32'
      ? spawn(command, { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
      : spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.on('error', () => resolve(''));
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => resolve(out));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const RULE = '─'.repeat(40);
const BOX = process.env.GHOSTDEV_FAKE_BOX ? `\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts\x1b[2A\r\x1b[2C` : '';

async function main() {
  const options = parse(process.argv.slice(process.argv.indexOf('--agent') + 1));
  report(options);
  const settings = options.settings ? JSON.parse(fs.readFileSync(options.settings, 'utf8')) : null;
  const record = transcript();
  const base = { session_id: record ? record.id : 'fake-session', cwd: process.cwd(), permission_mode: 'default' };
  if (record) base.transcript_path = record.path;
  let turns = 0;
  const hook = async (event, fields) => {
    if (!settings) return;
    const config = settings.hooks[event][0].hooks[0];
    const body = Object.assign({ hook_event_name: event }, base, fields);
    if (config.type === 'command') await sh(config.command, JSON.stringify(body));
    else await post(config, body);
  };

  const lines = readline.createInterface({ input: process.stdin });
  const nextLine = () => new Promise((resolve) => {
    lines.once('line', resolve);
    lines.once('close', () => resolve(null));
  });

  console.log(`fake agent ready mode=${options.mode} model=${options.model}${options.resume ? ' resumed' : ''}`);
  await hook('SessionStart', { source: options.resume ? 'resume' : 'startup' });
  if (settings && settings.statusLine) {
    const input = {
      model: /fable/.test(options.model) ? { id: options.model, display_name: 'Fable 5.2' } : { id: 'fake-1', display_name: 'Fake 1' }, cost: { total_cost_usd: 0.25 },
      context_window: { used_percentage: 12 },
      rate_limits: { five_hour: { used_percentage: 40, resets_at: Math.floor(Date.now() / 1000) + 3600 } }
    };
    console.log((await sh(settings.statusLine.command, JSON.stringify(input))).trim());
  }

  const turn = async (prompt) => {
    console.log(`> ${prompt.split('\n')[0].slice(0, 60)}`);
    const toolId = `toolu_fake_${process.pid}_${++turns}`;
    if (record) record.user(prompt);
    await hook('UserPromptSubmit', { prompt });
    const exit = /exit:(\d+)/.exec(prompt);
    if (exit) process.exit(Number(exit[1]));
    const run = record && /^sh:(.+)$/s.exec(prompt);
    if (run) console.log((await sh(run[1], '')).trim());
    const busy = /busy:(\d+)/.exec(prompt);
    for (let i = 0; busy && i < Number(busy[1]) * 4; i++) {
      process.stdout.write('.');
      await new Promise((r) => setTimeout(r, 250));
    }
    if (/fail:limit/.test(prompt)) { console.log('Usage limit reached.'); return hook('StopFailure', { error: 'rate_limit' }); }
    if (/fail:fable/.test(prompt)) return hook('StopFailure', { error: 'rate_limit', last_assistant_message: "You've hit your Fable limit · resets in a while" });
    if (/fail:api/.test(prompt)) return hook('StopFailure', { error: 'server_error' });
    if (/ask:question/.test(prompt) && settings) {
      const question = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Red or blue?' }] } };
      await hook('PreToolUse', question);
      await hook('PermissionRequest', question);
      console.log('Red or blue?\nEnter to select · ↑/↓ to navigate');
      await nextLine();
      await hook('PostToolUse', question);
    }
    const tool = { tool_name: 'Bash', tool_input: { command: 'npm test' } };
    if (record) { tool.tool_use_id = toolId; record.toolUse(toolId, tool.tool_name, tool.tool_input); }
    await hook('PreToolUse', tool);
    if (/permission/.test(prompt) && settings) {
      await hook('PermissionRequest', tool);
      console.log('Do you want to proceed?\n❯ 1. Yes\n  2. No');
      await nextLine();
    }
    if (record) record.toolResult(toolId, 'ok');
    await hook('PostToolUse', tool);
    console.log('done.');
    const answer = (record && process.env.GHOSTDEV_FAKE_REPLY) || 'All tests pass.';
    if (record) record.text(answer);
    const background_tasks = [];
    for (const [, kind, count] of prompt.matchAll(/(shells|agents):(\d+)/g)) {
      const type = kind === 'shells' ? 'shell' : 'subagent';
      for (let i = 0; i < Number(count); i++) background_tasks.push({ id: `${type}${i}`, type, status: 'running' });
    }
    await hook('Stop', { last_assistant_message: answer, background_tasks });
  };

  if (options.prompt) await turn(options.prompt);
  for (;;) {
    process.stdout.write(BOX || 'fake> ');
    const line = await nextLine();
    if (BOX) process.stdout.write('\x1b[J');
    if (line === null || line === 'quit') break;
    if (line) await turn(line);
  }
  await hook('SessionEnd', { reason: 'prompt_input_exit' });
  process.exit(0);
}

if (process.argv.includes('--agent')) main();
