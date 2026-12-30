'use strict';
// One adapter per agent that keeps a record of its conversation. An adapter is:
//
//   id          the name sent to clients as `adapter`
//   source      one line on where the steps come from
//   root(env)   the directory its records live in; reads are confined to it
//   fromHook(event) -> { path, id } | null
//               the record a hook event of a session points at
//   locate({ env, cwd }) -> Promise<{ path, id } | null>   (optional)
//               for agents without hooks: the record tied to the session's working directory
//   meta({ env, id }) -> Promise<{ title }>                (optional)
//               session metadata kept outside the transcript lines
//   createParser({ cwd }) -> { line(buffer | null, ref, log) -> class }
//               called once per complete line in file order; adds steps to the log
//               (log.add, log.get, log.touch) and returns the class the line counts in.
//               Must not throw: what it cannot read becomes an `unknown` step.
//   detail(step, read, max) -> fields
//               the full input and output of one step, read again from its lines
//   callKey(tool, input) -> string
//               the same for a tool call in the record and in a permission request
//
//   createState() -> { line(buffer), get() -> { state, detail, at, asked, quiet, turnAt, limit, ... } }
//               (optional) what the same lines say the agent is doing (lib/agent-logs.js)
//
// Which adapter an agent has is declared with the agent (`chat` in lib/agents.js); here only the
// adapters are known. opencode keeps its conversations in a database behind its own server, and
// Gemini CLI is replaced by Antigravity: neither has one.
const claude = require('./claude');
const antigravity = require('./antigravity');
const codex = require('./codex');
const { createTraits } = require('../../lib/agent-traits');
const { BUILTINS } = require('../../lib/agents');

const ADAPTERS = { claude, antigravity, codex };
const traits = createTraits(BUILTINS);

// Sessions that report through Claude Code hooks are Claude Code, whatever the agent is called.
const forHooks = () => claude;

// Non-hook adapter for an agent definition ({ id, command, detect }) or command basename.
function forAgent(agent, cmd) {
  const def = agent && typeof agent === 'object' ? agent : { id: agent };
  if (def.detect === 'claude-hooks') return null;
  const id = traits.trait(def, 'chat') || (cmd ? traits.trait({ command: cmd }, 'chat') : null);
  return id && id !== 'claude' ? byId(id) : null;
}

const byId = (id) => (Object.prototype.hasOwnProperty.call(ADAPTERS, id) ? ADAPTERS[id] : null);

module.exports = { forHooks, forAgent, byId };
