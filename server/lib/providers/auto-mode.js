'use strict';
// Claude Code's auto mode away from a Claude model. Before a command it asks a model whether that
// is safe; on a provider those requests are its own, paid like any other. From AUTO_MODE_ENDS it
// sends none, on any provider: what they allowed is then asked for, or denied where nobody can be
// asked. What takes their place needs a Claude model and a gateway that passes the check through.
// https://code.claude.com/docs/en/auto-mode-classifier-billing, read on 2026-12-31.
//
// So an agent on a model provider does not run in it. Its `auto` is accept edits, which is what the
// interface calls that mode ("edit without asking") and what it already is in Qwen Code: edits go
// ahead, commands ask. ghostdev also turns auto mode off in those sessions with the setting that
// Claude Code documents for it, so that neither Shift+Tab nor a dialog's answer leads there.
const AUTO_MODE_ENDS = Date.parse('2027-02-16T18:00:00Z');
const AUTO_MODE_DOCS = 'https://code.claude.com/docs/en/auto-mode-classifier-billing';

const CLAUDE = /(?:^|[/.])claude-/i;

// null for a CLI whose `auto` needs no such check; else { real, ends, ended, docs }.
// `real`: the preset is known to pass the check through, and every model of it is Claude.
function autoModeOf(driver, preset, provider, now) {
  if (driver !== 'claude') return null;
  const real = preset.serverChecks === true && provider.models.length > 0 && provider.models.every((m) => CLAUDE.test(m.id));
  return { real, ends: AUTO_MODE_ENDS, ended: now >= AUTO_MODE_ENDS, docs: AUTO_MODE_DOCS };
}

module.exports = { autoModeOf, AUTO_MODE_ENDS, AUTO_MODE_DOCS };
