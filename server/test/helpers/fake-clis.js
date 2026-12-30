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

function writeFakeClis(bin, { claudeReply = 'All tests pass.', codexReply = 'Tests pass.' } = {}) {
  const claude = P.join(__dirname, '..', 'fake-agent.js');
  const codex = P.join(__dirname, '..', 'fake-codex.js');
  nodeProgram(bin, 'claude', `
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-v') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (args.includes('--input-format')) process.exit(1); // asked for its models: the table is used
let settings, model, resume, prompt;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--settings') settings = args[++i];
  else if (a === '--model') model = args[++i];
  else if (a === '--resume' || a === '--continue') resume = true;
  else if (a === '--') { prompt = args[i + 1]; break; }
}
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
process.env.GHOSTDEV_FAKE_REPLY = ${JSON.stringify(codexReply)};
process.argv = [process.argv[0], ${JSON.stringify(codex)}, '--fake-codex', ...args];
require(${JSON.stringify(codex)});
`);
}

// For a test server that finds only the two: { env, remove }. remove() comes after the server and
// its sessions are gone: Windows does not delete a program that runs.
function fakeClis(options) {
  const bin = fs.mkdtempSync(P.join(os.tmpdir(), 'gdfakecli-'));
  writeFakeClis(bin, options);
  return { env: { GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_AGENT_MODELS: 'off' }, remove: () => rmTree(bin) };
}

module.exports = { writeFakeClis, fakeClis };
