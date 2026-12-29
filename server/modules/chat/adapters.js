'use strict';
// One adapter per agent that keeps a record of its conversation. An adapter is:
//
//   id          the name sent to clients as `adapter`
//   source      one line on where the steps come from
//   root(env)   the directory its records live in; reads are confined to it
//   fromHook(event) -> { path, id } | null
//               the record a hook event of a session points at (agents without hooks need
//               another way to tie a ghostdev session to a record: see docs/chat.md)
//   createParser() -> { line(buffer | null, ref, log) -> class }
//               called once per complete line in file order; adds steps to the log
//               (log.add, log.get, log.touch) and returns the class the line counts in.
//               Must not throw: what it cannot read becomes an `unknown` step.
//   detail(step, read, max) -> fields
//               the full input and output of one step, read again from its lines
//   callKey(tool, input) -> string
//               the same for a tool call in the record and in a permission request
//
// Codex, Gemini CLI and opencode have none yet.
const claude = require('./claude');

const ADAPTERS = { claude };

// Sessions that report through Claude Code hooks are Claude Code, whatever the agent is called.
const forHooks = () => claude;
const byId = (id) => (Object.prototype.hasOwnProperty.call(ADAPTERS, id) ? ADAPTERS[id] : null);

module.exports = { forHooks, byId };
