'use strict';
// Stand-ins for `claude` (test/fake-agent.js: hooks and a transcript) and `codex`
// (test/fake-codex.js: a rollout file), written to a folder for GHOSTDEV_AGENT_PATH, so that no
// agent CLI of this machine is found or run. Also used by scripts/ui-interop-check.mjs.
// They are Node programs (helpers/programs.js), so they start on Windows too: each parses the
// command line the way the shell wrapper did, then hands over to the fake agent of its kind.
const fs = require('fs');
const os = require('os');
const P = require('path');
const { nodeProgram } = require('./programs');
const { rmTree } = require('./platform');

// The command line each stand-in was started with, as `<session>.argv` in GHOSTDEV_FAKE_LOG_DIR.
const RECORD = `
if (process.env.GHOSTDEV_FAKE_LOG_DIR && process.env.GHOSTDEV_SESSION) {
  const file = require('path').join(process.env.GHOSTDEV_FAKE_LOG_DIR, process.env.GHOSTDEV_SESSION + '.argv');
  require('fs').writeFileSync(file + '.tmp', JSON.stringify(process.argv.slice(2)));
  require('fs').renameSync(file + '.tmp', file);
}
`;

// `conversations`: each start of the fake claude is a conversation of its own unless it is told
// which one to resume, as with the real one (else there is one per folder). `logDir`: where the
// command lines go when the environment does not say.
function writeFakeClis(bin, { claudeReply = 'All tests pass.', codexReply = 'Tests pass.', conversations = false, logDir = '' } = {}) {
  const record = (logDir ? `process.env.GHOSTDEV_FAKE_LOG_DIR = process.env.GHOSTDEV_FAKE_LOG_DIR || ${JSON.stringify(logDir)};` : '') + RECORD;
  const claude = P.join(__dirname, '..', 'fake-agent.js');
  const codex = P.join(__dirname, '..', 'fake-codex.js');
  nodeProgram(bin, 'claude', `
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-v') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (args.includes('--input-format')) process.exit(1); // asked for its models: the table is used
${record}
let settings, model, resume, prompt, conversation;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--settings') settings = args[++i];
  else if (a === '--model') model = args[++i];
  else if (a === '--resume' || a === '--continue') { resume = true; if (a === '--resume' && args[i + 1] && !args[i + 1].startsWith('-')) conversation = args[++i]; }
  else if (a === '--') { prompt = args[i + 1]; break; }
}
// A test may want a CLI that no longer has that conversation: a file \`refuse-resume\` in the log folder.
if (conversation && require('fs').existsSync(require('path').join(process.env.GHOSTDEV_FAKE_LOG_DIR || '/nonexistent', 'refuse-resume'))) { console.log('No conversation found with session ID: ' + conversation); process.exit(1); }
if (conversation || ${conversations}) process.env.GHOSTDEV_FAKE_CONVERSATION = conversation || require('crypto').randomUUID();
process.env.GHOSTDEV_FAKE_BOX = '1';
process.env.GHOSTDEV_FAKE_TRANSCRIPT = '1';
process.env.GHOSTDEV_FAKE_REPLY = ${JSON.stringify(claudeReply)};
const fa = [${JSON.stringify(claude)}, '--agent'];
if (settings) fa.push('--settings', settings);
if (model) fa.push('--model', model);
if (resume) fa.push('--resume');
if (prompt) fa.push('--', prompt);
process.argv = [process.argv[0], ...fa];
require(${JSON.stringify(claude)});
`);
  nodeProgram(bin, 'codex', `
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.9.0'); process.exit(0); }
${record}
process.env.GHOSTDEV_FAKE_REPLY = ${JSON.stringify(codexReply)};
process.argv = [process.argv[0], ${JSON.stringify(codex)}, '--fake-codex', ...args];
require(${JSON.stringify(codex)});
`);
}

// The agent CLIs with no fake of their own: a program that writes down its command line, says so
// and waits. Enough to see how each is started and started again.
function writeRecorders(bin, commands, { version = '1.0.99' } = {}) {
  for (const command of commands) {
    nodeProgram(bin, command, `
if (['--version', 'version'].includes(process.argv[2])) { console.log(${JSON.stringify(version)}); process.exit(0); }
${RECORD}
console.log('stand-in ${command} ' + process.argv.slice(2).join(' '));
process.stdin.on('end', () => process.exit(0)).resume();
`);
  }
}

// For a test server that finds only the two: { env, remove }. remove() comes after the server and
// its sessions are gone: Windows does not delete a program that runs.
function fakeClis(options) {
  const bin = fs.mkdtempSync(P.join(os.tmpdir(), 'gdfakecli-'));
  writeFakeClis(bin, options);
  return { env: { GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_AGENT_MODELS: 'off' }, remove: () => rmTree(bin) };
}

module.exports = { writeFakeClis, writeRecorders, fakeClis };
