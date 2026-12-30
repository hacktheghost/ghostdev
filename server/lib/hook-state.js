'use strict';
// Claude Code hook event -> session state. Pure: see test/fixtures/hooks for real payloads.
//
//   SessionStart (not compact)                          input
//   UserPromptSubmit, PreToolUse, PostToolUse           busy
//   PermissionRequest, AskUserQuestion, ExitPlanMode,
//     Notification that needs an answer                 perms  (subagents' too)
//   Stop with nothing but shells in the background      input
//   Stop with subagents or other background tasks       busy
//   Notification idle_prompt while busy                 input
//   StopFailure                                         error
//   Interrupt                                           input
//   SessionEnd (not clear or resume)                    shell
//   any other event of a subagent (agent_id)            ignored
//
// `background` is the number of background tasks the last Stop reported. `asked` marks a `perms`
// that is a question rather than a permission.
//
// Stop says nothing about whether the last message asks for something, so a turn that ends is
// just a finished turn; only what stops Claude from going on is `perms`.
const P = require('path');
const { truncate, firstLine } = require('./util');

const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
// Notification types after which Claude waits for an answer, other than a permission.
const RE_ASKS = /^(elicitation_dialog|elicitation_url_dialog|agent_needs_input|quota_auto_resume_stale)$/;
// StopFailure errors that mean "not on this account for now" (code.claude.com/docs/en/hooks).
const LIMITS = new Set(['rate_limit', 'billing_error']);
const DETAIL = 200;

const toolInput = (input) => (input && typeof input === 'object' ? input : {});
const subject = (i) => i.command || i.file_path || i.url || i.pattern || i.query || '';

// A short human description of a tool call: "Bash: npm test", "Edit: app.js", the question asked.
function describeTool(name, input) {
  const i = toolInput(input);
  if (name === 'AskUserQuestion') {
    const first = Array.isArray(i.questions) ? i.questions[0] : null;
    return truncate(firstLine(first && first.question) || 'Question', DETAIL);
  }
  if (name === 'ExitPlanMode') return truncate(firstLine(i.plan).replace(/^#+\s*/, '') || 'Plan ready for review', DETAIL);
  const what = i.file_path ? P.basename(String(i.file_path)) : subject(i) || i.description || '';
  return truncate(what ? `${name}: ${firstLine(what)}` : String(name || ''), DETAIL);
}

// Identifies the call a permission dialog is about (PermissionRequest has no tool_use_id).
const toolKey = (name, input) => (QUESTION_TOOLS.has(name) ? name : `${name}|${String(subject(toolInput(input)))}`);

// Returns { next: {state, detail, at, ...}, quiet } or null when the event changes nothing.
function applyEvent(previous, event, now = Date.now()) {
  const agent = event.agent_id || null;
  const waiting = previous && previous.state === 'perms';
  // Subagents only matter when they wait for the user (and when that wait ends).
  if (agent && !(event.hook_event_name === 'PermissionRequest' || (waiting && previous.permsAgent === agent))) return null;

  const background = (previous && previous.background) || 0;
  const to = (state, detail = '', extra) => ({ next: Object.assign({ state, detail, at: now, background }, extra), quiet: false });
  const quietly = (state, extra) => ({ next: Object.assign({ state, detail: '', at: now, background }, extra), quiet: true });
  const perms = (detail, key, asked = QUESTION_TOOLS.has(key)) => to('perms', detail, { permsKey: key, permsAgent: agent, asked });

  switch (event.hook_event_name) {
    case 'SessionStart':
      return event.source === 'compact' ? null : quietly('input', { background: 0 });
    case 'UserPromptSubmit':
      return to('busy');
    case 'PreToolUse':
      if (QUESTION_TOOLS.has(event.tool_name)) {
        return perms(describeTool(event.tool_name, event.tool_input), event.tool_name);
      }
      // A parallel tool call starting does not answer an open dialog.
      return waiting ? null : to('busy', describeTool(event.tool_name, event.tool_input));
    case 'PermissionRequest':
      return perms(describeTool(event.tool_name, event.tool_input), toolKey(event.tool_name, event.tool_input));
    case 'PostToolUse':
    case 'PostToolUseFailure':
      if (waiting && previous.permsKey && previous.permsKey !== toolKey(event.tool_name, event.tool_input)) return null;
      return to('busy', truncate(event.tool_name || '', DETAIL));
    case 'SubagentStop':
      return waiting && agent && previous.permsAgent === agent ? to('busy') : null;
    case 'Notification': {
      const type = String(event.notification_type || '');
      if (type === 'permission_prompt' || RE_ASKS.test(type)) {
        return waiting ? null : perms(truncate(firstLine(event.message), DETAIL), null, RE_ASKS.test(type));
      }
      if (/^elicitation_(complete|response)$/.test(type)) return waiting ? to('busy') : null;
      // A missed Stop: Claude says it has been waiting for a minute.
      return type === 'idle_prompt' && previous && previous.state === 'busy' ? to('input') : null;
    }
    case 'Stop': {
      const tasks = Array.isArray(event.background_tasks) ? event.background_tasks : [];
      const extra = { background: tasks.length };
      // The main turn can end while a subagent's dialog is still on screen.
      if (waiting && previous.permsAgent && tasks.some((task) => task && task.id === previous.permsAgent)) {
        return { next: Object.assign({}, previous, extra), quiet: false };
      }
      // Shells (dev servers, watchers) run on while Claude waits for the user. Anything else
      // will wake it up again, so the turn is not over.
      if (tasks.some((task) => !task || task.type !== 'shell')) {
        return to('busy', `${tasks.length} background task${tasks.length > 1 ? 's' : ''}`, extra);
      }
      return to('input', truncate(firstLine(event.last_assistant_message), DETAIL), extra);
    }
    case 'StopFailure':
      return to('error', truncate([event.error, event.error_details].filter((v) => typeof v === 'string' && v).join(': '), DETAIL),
        LIMITS.has(event.error) ? { limit: true } : undefined);
    case 'Interrupt':
      // The user stopped it: no need to tell them.
      return event.source === 'system' ? to('input') : quietly('input');
    case 'SessionEnd':
      // "clear" and "resume" are followed by a new SessionStart in the same pane.
      return event.reason === 'clear' || event.reason === 'resume' ? null : quietly('shell', { background: 0 });
    default:
      return null;
  }
}

module.exports = { applyEvent, describeTool };
