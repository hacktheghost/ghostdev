// Agent versions as the agents dialog and the sidebar read them. No DOM: tested with node.

// What one row of the agents list says about versions. `info` is the agent's entry of
// GET /agents/versions, or undefined while it is unknown.
export function setupOf(agent, info) {
  if (!agent?.builtin || !info) return { version: null, newer: null, action: null, command: null };
  const available = !!info.available;
  const action = available ? (info.updateCommand ? 'update' : null) : (info.installCommand ? 'install' : null);
  return {
    version: available ? info.installed || null : null,
    newer: available && info.update ? info.latest : null,
    action,
    command: action === 'update' ? info.updateCommand : action === 'install' ? info.installCommand : null,
  };
}

// True when no agent CLI is installed (the plain shell does not count).
export const noAgentInstalled = (agents) => agents.length > 0 && !agents.some((a) => a.available && a.id !== 'shell');
