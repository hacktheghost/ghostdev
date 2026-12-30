'use strict';
// A stand-in for the Codex CLI: its command line, its composer ("› "), its approval dialog and
// the rollout file it keeps, written from Codex's source (docs/qa/agent-parity.md, "Sources").
// The prompt drives it:
//   "approve"    ask to run a command and wait for "y"
//   "busy:N"     work for N seconds
//   "limit"      end the turn because the account's limit is reached
//   "edit:FILE"  add a line to FILE
//   "silent"     keep no record of this turn (what it says is only on the screen)
// GHOSTDEV_FAKE_REPLY is what it answers. `node --test` also loads this file: without
// --fake-codex it does nothing.
const fs = require('fs');
const os = require('os');
const P = require('path');
const readline = require('readline');
const crypto = require('crypto');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parse(argv) {
  const out = { model: 'gpt-6.2-sol', prompt: null, resume: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--model') out.model = argv[++i];
    else if (argv[i] === 'resume') out.resume = argv[++i];
    else if (argv[i] === '--') { out.prompt = argv[i + 1]; break; }
    else if (!argv[i].startsWith('-')) out.prompt = argv[i];
  }
  return out;
}

function rollout(options) {
  const id = /^[0-9a-f-]{36}$/.test(options.resume || '') ? options.resume : crypto.randomUUID();
  const now = new Date();
  const stamp = now.toISOString();
  const dir = P.join(process.env.CODEX_HOME || P.join(process.env.HOME || os.homedir(), '.codex'), 'sessions', ...stamp.slice(0, 10).split('-'));
  const path = P.join(dir, `rollout-${stamp.slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
  const add = (type, payload) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
  };
  add('session_meta', { id, session_id: id, timestamp: stamp, cwd: process.cwd(), originator: 'codex-tui', cli_version: '0.0.0-fake', source: 'cli', model_provider: 'openai' });
  add('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<environment_context>\n  <cwd>${process.cwd()}</cwd>\n</environment_context>` }] });
  add('turn_context', { cwd: process.cwd(), approval_policy: 'on-request', model: options.model });
  return { event: (p) => add('event_msg', p), item: (p) => add('response_item', p) };
}

async function main() {
  const options = parse(process.argv.slice(process.argv.indexOf('--fake-codex') + 1));
  const log = process.env.GHOSTDEV_FAKE_LOG_DIR && process.env.GHOSTDEV_SESSION
    ? P.join(process.env.GHOSTDEV_FAKE_LOG_DIR, `${process.env.GHOSTDEV_SESSION}.typed`) : null;
  const lines = readline.createInterface({ input: process.stdin });
  const queue = [], waiting = [];
  lines.on('line', (l) => (waiting.length ? waiting.shift()(l) : queue.push(l)));
  lines.on('close', () => process.exit(0));
  const nextLine = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiting.push(r)));

  const reset = Math.floor(Date.now() / 1000) + 7200;
  let record = null, turns = 0, total = 0;
  const tokens = (pct) => {
    total += 12000;
    record.event({
      type: 'token_count',
      info: { total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 400 * turns, reasoning_output_tokens: 0, total_tokens: total },
        last_token_usage: { input_tokens: 11600, cached_input_tokens: 4000, output_tokens: 400, reasoning_output_tokens: 0, total_tokens: 12000 * turns }, model_context_window: 272000 },
      rate_limits: { limit_id: 'codex', limit_name: null, primary: { used_percent: pct, window_minutes: 300, resets_at: reset },
        secondary: { used_percent: 20, window_minutes: 10080, resets_at: reset + 86400 }, plan_type: 'plus' }
    });
  };

  const turn = async (prompt) => {
    if (log) fs.appendFileSync(log, prompt + '\n');
    console.log(`\n› ${prompt}\n`);
    console.log('• Working (0s • esc to interrupt)');
    const silent = /\bsilent\b/.test(prompt);
    record = record || rollout(options);
    const rec = silent ? { event() {}, item() {} } : record;
    const turnId = `turn-${++turns}`;
    rec.event({ type: 'task_started', turn_id: turnId, started_at: Math.floor(Date.now() / 1000), model_context_window: 272000 });
    rec.item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] });
    const busy = /busy:(\d+)/.exec(prompt);
    if (busy) await sleep(Number(busy[1]) * 1000);
    if (/\blimit\b/.test(prompt)) {
      const message = 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again later.';
      if (!silent) tokens(100);
      rec.event({ type: 'task_complete', turn_id: turnId, last_agent_message: null, error: { message, codex_error_info: 'usage_limit_exceeded' } });
      console.log(`\x1b[2J\x1b[H■ ${message}`);
      return;
    }
    const file = /edit:(\S+)/.exec(prompt);
    const call = file ? { type: 'custom_tool_call', name: 'apply_patch', call_id: `call_${turns}`, input: `*** Begin Patch\n*** Update File: ${file[1]}\n@@\n+// ${turnId}\n*** End Patch` }
      : { type: 'function_call', name: 'exec_command', call_id: `call_${turns}`, arguments: JSON.stringify({ cmd: 'npm test' }) };
    rec.item(call);
    if (/\bapprove\b/.test(prompt)) {
      console.log('\x1b[2J\x1b[H  Would you like to run the following command?\n\n  $ npm test\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel');
      await nextLine();
    }
    if (file) fs.appendFileSync(P.join(process.cwd(), file[1]), `// ${turnId}\n`);
    rec.item({ type: file ? 'custom_tool_call_output' : 'function_call_output', call_id: call.call_id, output: 'Wall time: 0.4 seconds\nProcess exited with code 0\nOutput:\nok\n' });
    const answer = process.env.GHOSTDEV_FAKE_REPLY || 'Tests pass.';
    rec.item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] });
    if (!silent) tokens(35);
    rec.event({ type: 'task_complete', turn_id: turnId, last_agent_message: answer });
    console.log(`\x1b[2J\x1b[H› ${prompt.slice(0, 200)}\n\n• ${answer}`);
  };

  console.log(`>_ OpenAI Codex (fake)  model: ${options.model}${options.resume ? `  resumed ${options.resume}` : ''}`);
  if (options.prompt) await turn(options.prompt);
  for (;;) {
    process.stdout.write('\n› ');
    const line = await nextLine();
    if (line === 'quit') break;
    if (line.trim()) await turn(line);
  }
  process.exit(0);
}

if (process.argv.includes('--fake-codex')) main();
