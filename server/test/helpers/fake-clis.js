'use strict';
// Stand-ins for `claude` (test/fake-agent.js: hooks and a transcript) and `codex`
// (test/fake-codex.js: a rollout file), written to a folder for GHOSTDEV_AGENT_PATH, so that no
// agent CLI of this machine is found or run. Also used by scripts/ui-interop-check.mjs.
const fs = require('fs');
const os = require('os');
const P = require('path');

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function writeFakeClis(bin, { claudeReply = 'All tests pass.', codexReply = 'Tests pass.' } = {}) {
  const here = (name) => P.join(__dirname, '..', name);
  const script = (name, text) => fs.writeFileSync(P.join(bin, name), text, { mode: 0o755 });
  fs.rmSync(P.join(bin, 'claude'), { force: true });
  fs.rmSync(P.join(bin, 'codex'), { force: true });
  script('claude', `#!/bin/sh
case "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac
case " $* " in *" --input-format "*) exit 1;; esac # asked for its models: the table is used
settings=""; resume=""; model=""; prompt=""
while [ $# -gt 0 ]; do
  case "$1" in --settings) settings="$2"; shift;; --model) model="$2"; shift;; --resume|--continue) resume=1;; --) prompt="$2"; break;; esac
  shift
done
export GHOSTDEV_FAKE_BOX=1 GHOSTDEV_FAKE_TRANSCRIPT=1 GHOSTDEV_FAKE_REPLY=${quote(claudeReply)}
exec ${quote(process.execPath)} ${quote(here('fake-agent.js'))} --agent \${settings:+--settings "$settings"} \${model:+--model "$model"} \${resume:+--resume} \${prompt:+-- "$prompt"}
`);
  script('codex', `#!/bin/sh
case "$1" in --version) echo "codex-cli 0.9.0"; exit 0;; esac
export GHOSTDEV_FAKE_REPLY=${quote(codexReply)}
exec ${quote(process.execPath)} ${quote(here('fake-codex.js'))} --fake-codex "$@"
`);
}

// The environment of a test server that finds only the two.
function fakeCliEnv(t, options) {
  const bin = fs.mkdtempSync(P.join(os.tmpdir(), 'gdfakecli-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  writeFakeClis(bin, options);
  return { GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_AGENT_MODELS: 'off' };
}

module.exports = { writeFakeClis, fakeCliEnv };
