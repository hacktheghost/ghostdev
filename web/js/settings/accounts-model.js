// What the accounts view says about each agent, from GET /accounts. No DOM, no strings.

export const activeAccount = (agent) => agent.accounts.find((a) => a.active) || agent.accounts[0];

// 'absent'   not installed        'in'     signed in, as the CLI says
// 'out'      not signed in        'key'    an API key is used
// 'saved'    a sign-in was saved, which is all that can be told without starting the CLI
// 'unknown'  the CLI has no way to tell, or did not answer
export const stateOf = (agent, account = activeAccount(agent)) => (agent.installed ? account.state : 'absent');

// Installed ones first, in the order of the server. An agent its vendor replaced is only
// listed while it is installed.
export function listed(agents) {
  const shown = agents.filter((a) => a.installed || !a.superseded);
  return [...shown.filter((a) => a.installed), ...shown.filter((a) => !a.installed)];
}

// The first-run step: something is installed, and nothing says that anybody signed in.
export function needsSignIn(agents) {
  const installed = agents.filter((a) => a.installed);
  return installed.length > 0 && !installed.some((a) => a.accounts.some((x) => ['in', 'saved', 'key'].includes(x.state)));
}

// Which sign-in to propose. "local" opens the browser of the machine ghostdev runs on, so it
// only fits when that is where the user sits.
export const isLoopback = (hostname) => /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?|.*\.localhost)$/i.test(hostname);
export const hasTwoModes = (agent) => agent.signin.command !== agent.signin.localCommand;
export const defaultMode = (agent, hostname) => (hasTwoModes(agent) && isLoopback(hostname) ? 'local' : 'remote');

// The steps of a running sign-in: which of address, code and pasting there is to show.
export function flowSteps(flow) {
  if (flow.action !== 'signin' || flow.state !== 'running') return [];
  if (flow.inside) return ['inside'];
  if (flow.mode === 'local') return flow.url ? ['browser', 'open'] : ['browser'];
  const steps = [flow.url ? 'open' : 'wait'];
  if (flow.kind === 'code' && flow.code) steps.push('code');
  if (flow.kind === 'paste' && flow.url) steps.push('paste');
  return steps;
}
