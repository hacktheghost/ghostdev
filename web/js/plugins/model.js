// What the plugins section shows and says, without the page: runs under node.

export const themesIn = (plugins) => plugins.filter((p) => p.enabled && p.theme);
export const themeOf = (p) => ({ plugin: p.id, digest: p.digest, name: p.name, colors: p.theme.colors, terminal: p.theme.terminal });

/** The text for a refusal of the server: { key, vars }, or null when it is not one of ours. */
export function errorKey(e, has) {
  const code = e?.code || e?.data?.code;
  const m = /^(plugin|harness)\.(\w+)$/.exec(code || '');
  if (!m) return null;
  const own = `pl_e_${m[1] === 'harness' ? 'harness_' : ''}${m[2]}`;
  const key = [own, m[1] === 'harness' && `hn_e_${m[2]}`].find((k) => k && has(k));
  return key ? { key, vars: e.params || e.data?.params || {} } : null;
}

/** "git", "catalog" or "folder", for a location somebody typed. */
export function typeOf(location) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location) || /^[\w.-]+@[\w.-]+:/.test(location) || /^ext::/.test(location)) return 'git';
  return 'folder';
}

const word = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : JSON.stringify(text));
export const commandLine = (server) => [server.command, ...server.args].map(word).join(' ');

/**
 * What the plugin asks for, in the order it is shown: [{ kind, title, vars, lines }], where a line
 * is { key, vars, warn? }, { code } for something shown as it is, or { files } to look into.
 */
export function asks(p) {
  const out = [];
  if (p.theme) out.push({ kind: 'theme', title: 'pl_k_theme', lines: [{ key: 'pl_a_theme', vars: { n: Object.keys(p.theme.colors).length, m: Object.keys(p.theme.terminal).length } }] });
  if (p.panel) {
    out.push({ kind: 'panel', title: 'pl_k_panel', name: p.panel.title, lines: [
      { key: 'pl_a_panel' },
      ...p.panel.permissions.map((permission) => ({ key: `pl_p_${permission}` })),
      { files: [{ path: p.panel.page, name: p.panel.page, size: p.panel.size }] }] });
  }
  for (const s of p.skills) {
    out.push({ kind: 'skill', title: 'pl_k_skill', name: s.name, lines: [
      { key: 'pl_a_skill' },
      ...(s.allowedTools.length ? [{ key: 'pl_a_tools', vars: { tools: s.allowedTools.join(', ') }, warn: true }] : []),
      ...(s.hooks ? [{ key: 'pl_a_hooks', warn: true }] : []),
      ...(s.commands ? [{ key: 'pl_a_commands', warn: true }] : []),
      ...(s.files.some((f) => f.script) ? [{ key: 'pl_a_scripts', vars: { files: s.files.filter((f) => f.script).map((f) => f.name).join(', ') }, warn: true }] : []),
      { files: s.files }] });
  }
  for (const s of p.servers) {
    out.push({ kind: 'mcp', title: 'pl_k_mcp', name: s.name, lines: [
      { key: s.command ? 'pl_a_runs' : 'pl_a_connects', warn: true },
      { code: s.command ? commandLine(s) : s.url },
      ...(s.values.length ? [{ key: 'pl_a_values' }, { code: s.values.map((v) => `${v.name}: ${v.value}`).join('\n') }] : []),
      ...(s.reads.length ? [{ key: 'pl_a_reads', vars: { names: s.reads.join(', ') }, warn: true }] : [])] });
  }
  return out;
}

/** The agents a plugin is enabled for, wherever it is: Claude Code when it is not yet. */
export const agentsOf = (p) => { const ids = new Set((p.targets || []).flatMap((x) => x.agents || ['claude'])); return ids.size ? [...ids] : ['claude']; };

/** Where a plugin that goes into projects can still go: [{ project, name, scope }]. */
export function placesFor(p, projects) {
  const there = (project, scope) => p.targets.some((t) => t.scope === scope && (scope === 'user' || t.project === project));
  const list = projects.filter((x) => x.writable && !there(x.id, 'project')).map((x) => ({ project: x.id, name: x.name, scope: 'project' }));
  const first = projects.find((x) => x.userWritable);
  if (first && !p.servers.length && !there(first.id, 'user')) list.push({ project: first.id, name: '', scope: 'user' });
  return list;
}
