// Agent versions as the agents dialog and the sidebar read them. No DOM: tested with node.

// What one row of the agents list says about versions. `info` is the agent's entry of
// GET /agents/versions, or undefined while it is unknown.
// `superseded` is { by, name, since } when the vendor replaced the CLI with another one: such an
// agent is not offered for installation, and one that is installed can still be updated.
export function setupOf(agent, info) {
  if (!agent?.builtin || !info) return { version: null, newer: null, action: null, command: null, superseded: null };
  const available = !!info.available;
  const superseded = info.superseded?.name ? info.superseded : null;
  const action = available ? (info.updateCommand ? 'update' : null) : (info.installCommand && !superseded ? 'install' : null);
  return {
    version: available ? info.installed || null : null,
    newer: available && info.update ? info.latest : null,
    action,
    command: action === 'update' ? info.updateCommand : action === 'install' ? info.installCommand : null,
    superseded,
  };
}

// "2026-06-18" as a date in the reader's language; the text itself when it is not a date.
export function dayText(iso, lang) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return iso || '';
  const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(date);
}

// True when no agent CLI is installed (the plain shell does not count).
export const noAgentInstalled = (agents) => agents.length > 0 && !agents.some((a) => a.available && a.id !== 'shell');
