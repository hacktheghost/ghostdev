// What the setup page decides, from GET /setup, /agents, /agents/versions, /accounts and
// /projects/discover. No DOM, no strings: tested with node.

const SHOWN = 4; // agents offered for installation before "Show all"
const READY = new Set(['in', 'saved', 'key']);

/**
 * One row per agent: { id, name, state, version, problem }. state:
 *   'ready'    installed, and signed in as far as can be told
 *   'unknown'  installed; its CLI does not say whether anybody signed in
 *   'out'      installed, nobody signed in
 *   'broken'   installed, does not start
 *   'absent'   can be installed from here
 *   'manual'   not installed, and there is no command for this system
 * Installed ones first. One its vendor replaced is only listed while it is installed.
 * managed(id): whether ghostdev can install it itself, without a command.
 */
export function agentRows(agents, versions = {}, accounts = {}, managed = () => false) {
  const rows = [];
  for (const a of agents) {
    if (a.id === 'shell') continue;
    const info = versions[a.id], account = accounts[a.id];
    const available = info ? !!info.available : !!a.available;
    if (!available && (!a.builtin || info?.superseded)) continue;
    const signed = account ? (account.accounts.find((x) => x.active) || account.accounts[0])?.state : null;
    const state = !available ? (info?.installCommand || managed(a.id) ? 'absent' : 'manual')
      : info?.problem ? 'broken' : READY.has(signed) || !a.builtin ? 'ready' : signed === 'out' ? 'out' : 'unknown';
    rows.push({ id: a.id, name: a.name, state, version: (available && info?.installed) || null, problem: info?.problem || null });
  }
  const rank = { ready: 0, unknown: 1, out: 2, broken: 3, absent: 4, manual: 5 };
  return rows.map((r, i) => [r, i]).sort((a, b) => rank[a[0].state] - rank[b[0].state] || a[1] - b[1]).map(([r]) => r);
}
export const usable = (row) => ['ready', 'unknown', 'out'].includes(row.state);

/** The rows to show at first; `all` for every one. */
export function shownRows(rows, all) {
  const installed = rows.filter((r) => !['absent', 'manual'].includes(r.state));
  const rest = rows.filter((r) => r.state === 'absent');
  return all ? rows : [...installed, ...rest.slice(0, Math.max(installed.length ? 2 : SHOWN, SHOWN - installed.length))];
}

/** The agent to start with: the one chosen while it can be used, else the best there is, else a terminal. */
export function pickAgent(rows, chosen) {
  if (chosen === 'shell') return 'shell';
  const able = rows.filter(usable);
  return (able.find((r) => r.id === chosen) || able[0])?.id || 'shell';
}

/** The folder to start with: { kind: 'repo'|'folder'|'new', path }. */
export function pickFolder(repos, chosen, writable = true) {
  if (chosen && (chosen.kind !== 'repo' || repos.some((r) => r.path === chosen.path))) return chosen;
  return repos.length ? { kind: 'repo', path: repos[0].path } : { kind: writable ? 'new' : 'folder', path: null };
}

/** What will not work, said before going on: i18n keys. */
export function warnings({ git, agent }, rows) {
  const row = rows.find((r) => r.id === agent);
  return [git && !git.ok ? 'su_noGit' : null, !rows.some(usable) ? 'su_noAgent' : null, row?.state === 'out' ? 'su_signInFirst' : null].filter(Boolean);
}

// The shells in the order they are offered: PowerShell 7 first, as it is the one to have.
const ORDER = ['pwsh', 'powershell', 'cmd', 'gitbash'];
export const shellOrder = (shells) => [...shells].sort((a, b) => (ORDER.indexOf(a.id) + 1 || 99) - (ORDER.indexOf(b.id) + 1 || 99));
/** The one marked as recommended: PowerShell where there is one. */
export const recommended = (shells) => shellOrder(shells).find((s) => ['pwsh', 'powershell'].includes(s.id))?.id || null;

export const joinPath = (folder, name, platform) => folder + (platform === 'win32' ? '\\' : '/') + name;
