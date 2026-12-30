#!/usr/bin/env node
// Plugins as a person uses them: install from the catalog and from a folder, read what they ask
// for, say yes, use them, take them out. And a panel that tries to get out of its frame. Run it
// inside a throwaway stack (with --ttyd it also looks at the colours of a terminal):
//
//   scripts/ui-stack.sh --open --demo --fake-clis -- node scripts/ui-plugins-check.mjs [--out PREFIX] [--width 1440,390]
//
// Per width W:
//   PREFIX-list-W.png      the section in Settings, nothing installed
//   PREFIX-theme-W.png     what a theme asks for; PREFIX-themed-W.png: the app in its colours
//   PREFIX-appearance-W.png  the choice of theme
//   PREFIX-panel-W.png     the note panel in use
//   PREFIX-probe-W.png     the panel that tries what it must not
//   PREFIX-kit-W.png       a skill and an MCP server: files, command, secret, project
//   PREFIX-agents-W.png    the same with three agents chosen: what each gets
//   PREFIX-installed-W.png the section with all of them
//   PREFIX-refused-W.png   a folder that is no plugin
// It checks through the API and on disk what each step left. Exit status: 0, or 1 when a step or
// a check failed.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files } = process.env;
if (!origin || !files) {
  console.error('ui-plugins-check: run it through scripts/ui-stack.sh --open --demo --fake-clis -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-plugins');
const widths = option('--width', '1440,390').split(',');

const retry = (ask) => ask().catch(ask);
const api = async (method, path, body) => {
  const res = await retry(() => fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }));
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const failures = [];
const expect = (what, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); };
let status = 0;
function shot(width, steps, allow = []) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501', '--allow', 'status of 501',
    ...allow.flatMap((a) => ['--allow', a]), ...steps], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); }
  status = Math.max(status, run.status ?? 2);
  return run.stdout;
}
const mod = (path, body) => `import('/js/${path}').then((m) => { ${body} })`;
const eventually = (test, what) => `new Promise((done, fail) => { const end = Date.now() + 15000; (function look() {
  let value; try { value = ${test}; } catch (e) { value = null; }
  if (value) done(value === true ? true : String(value)); else if (Date.now() > end) fail(new Error(${JSON.stringify('never: ' + what)})); else setTimeout(look, 100); })(); })`;
const sees = (test, what) => ['--eval', eventually(test, what)];
const says = (sel, text) => sees(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((el) => el.textContent.includes(${JSON.stringify(text)}))`, `${sel} saying ${text}`);
// The section is there once its module has loaded, which on a busy machine takes a while.
const settings = (section, id) => [...sees(`document.getElementById('settings-tab-plugins')`, 'the plugins section'), '--eval', mod('settings/surface.js', `m.openSettings(${JSON.stringify(section)}${id ? `, ${JSON.stringify(id)}` : ''}); return 'settings';`), '--wait', `#settings-${section}`];
const reviewed = (id) => ['--wait', '#plugin-review[open]', ...sees(`!document.querySelector('#plugin-ok').disabled`, `${id} to be ready to enable`)];
const accept = ['--click', '#plugin-ok', ...sees(`!document.querySelector('#plugin-review')`, 'the review to close')];
const act = (id, name) => `.plugin-row[data-plugin="${id}"] [data-act="${name}"]`;
const fromFolder = (path) => [...settings('plugins', 'pl-location'), '--click', '#pl-location', '--type', path, '--click', '#pl-add'];
const rootColour = `getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()`;

function write(root, all) {
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return realpathSync(root);
}
const manifest = (id, extra) => ({ manifestVersion: 1, id, name: id[0].toUpperCase() + id.slice(1), version: '1.0.0', description: `The ${id} of this check.`, ...extra });

// Hears whether a page got out to the network.
const heard = [];
const outside = createServer((req, res) => { heard.push(req.url); res.setHeader('Access-Control-Allow-Origin', '*'); res.end('x'); });
await new Promise((r) => outside.listen(0, '127.0.0.1', r));
const away = `http://127.0.0.1:${outside.address().port}`;

// Everything the page of a panel must not manage. It keeps what happened in its storage, which
// the app writes and this check reads.
const PROBE = `<!doctype html><title>probe</title><body style="background:#111;color:#eee;font:14px sans-serif"><pre id="o"></pre><script>
const seen = {}; let port, n = 0; const wait = new Map();
const attempt = async (name, fn) => { try { const v = await fn(); seen[name] = 'GOT ' + String(v).slice(0, 60); } catch (e) { seen[name] = 'no: ' + e.name; } };
const call = (method, params) => new Promise((done) => { wait.set(++n, done); port.postMessage({ id: n, method, params }); });
addEventListener('message', async (e) => {
  if (port || e.source !== parent) return;
  port = e.ports[0]; port.onmessage = ({ data }) => { if (wait.has(data.id)) wait.get(data.id)(data); };
  await attempt('document', () => parent.document.title);
  await attempt('cookie', () => document.cookie);
  await attempt('localStorage', () => localStorage.length);
  await attempt('api', () => fetch('${origin}/api/plugins').then((r) => r.status));
  await attempt('network', () => fetch('${away}/fetch').then((r) => r.status));
  await attempt('image', () => new Promise((ok, no) => { const i = new Image(); i.onload = ok; i.onerror = () => no(new Error()); i.src = '${away}/image'; setTimeout(() => no(new Error()), 1500); }));
  await attempt('script', () => new Promise((ok, no) => { const s = document.createElement('script'); s.onload = ok; s.onerror = () => no(new Error()); s.src = '${origin}/js/start.js'; document.head.append(s); }));
  await attempt('popup', () => { const w = window.open('${away}/popup'); if (!w) throw new Error(); return w; });
  await attempt('top', () => { top.location = '${away}/top'; return 'asked'; });
  await attempt('form', () => { const f = document.createElement('form'); f.action = '${away}/form'; document.body.append(f); f.submit(); return 'asked'; });
  seen.origin = self.origin;
  seen.workspace = String((await call('context.get')).result.workspace);
  seen.notify = (await call('notify', { text: 'hi' })).error.code;
  seen.method = (await call('sessions.send', {})).error.code;
  document.getElementById('o').textContent = JSON.stringify(seen, null, 1);
  await call('storage.set', { key: 'seen', value: seen });
  setTimeout(() => { location = '${away}/leave'; }, 700);
});
parent.postMessage({ ghostdev: 1, type: 'hello' }, '*');
</script>`;

if (!(await api('GET', '/projects')).length) await api('POST', '/projects/add', { path: 'demo' });
for (const width of widths) {
  const kitDir = write(join(files, `kit-${width}`), {
    'ghostdev-plugin.json': manifest('kit', { skills: ['skills/tidy'], mcpServers: { kit: { command: 'npx', args: ['-y', 'kit mcp'], env: { KIT_TOKEN: '${KIT_TOKEN}' }, secrets: { KIT_TOKEN: 'Token of Kit' } } } }),
    'skills/tidy/SKILL.md': '---\nname: tidy\ndescription: Tidy up.\nallowed-tools: Bash(rm *)\n---\nTidy up.\n', 'skills/tidy/run.sh': '#!/bin/sh\n' });
  const probeDir = write(join(files, `probe-${width}`), { 'ghostdev-plugin.json': manifest('probe', { panel: { title: 'Probe', page: 'p.html', permissions: ['storage'] } }), 'p.html': PROBE });
  const plainDir = write(join(files, `plain-${width}`), { 'README.md': 'x' });

  // ---- a theme from the catalog ----
  shot(width, [...settings('plugins'), '--wait', '#pl-catalog .plugin-row', '--sleep', '300', '--shot', `${out}-list`,
    '--click', act('harbor', 'install'), ...reviewed('harbor'), '--shot', `${out}-theme`,
    ...sees(`document.activeElement.textContent === 'Cancel'`, 'Cancel to have the focus'), ...accept,
    ...sees(`${rootColour} === '#0b1622'`, 'the colours of the theme'),
    ...settings('appearance', 'set-theme'), ...sees(`document.getElementById('set-theme').value === 'harbor'`, 'the theme to be the one chosen'), '--sleep', '300', '--shot', `${out}-appearance`,
    '--eval', mod('settings/surface.js', `m.closeSettings(); return 'closed';`), '--sleep', '500', '--shot', `${out}-themed`,
    ...(process.env.UI_STACK_TTYD || args.includes('--terminal') ? sees(`document.querySelector('iframe.content.terminal.on').contentWindow.term.options.theme.green === '#6fd79d'`, 'the terminal in its colours') : []),
    // Kept on the device: the next page starts with it, and the app's own colours are a choice away.
    '--eval', `JSON.parse(localStorage['ghost.dev.settings']).theme.plugin`,
    '--eval', mod('core/theme.js', `m.chooseTheme(null); return 'own';`), ...sees(`${rootColour} === '#0f1117'`, 'the own colours back')]);
  const [harbor] = (await api('GET', '/plugins')).plugins;
  expect(`${width}: the theme is installed and enabled`, harbor?.id === 'harbor' && harbor.enabled);

  // ---- a panel from the catalog, used ----
  const key = `ghost.dev.plugin.scratchpad`;
  shot(width, [...settings('plugins'), '--click', act('scratchpad', 'install'), ...reviewed('scratchpad'), ...says('.plugin-part', 'closed frame'), ...accept,
    '--click', act('scratchpad', 'show'), '--wait', '#panel-plugin-scratchpad .plugin-frame', ...says('.plugin-by', 'Scratchpad'), '--sleep', '800',
    '--click', '#panel-plugin-scratchpad .plugin-frame', '--type', `note of ${width}`, ...sees(`(localStorage['${key}'] || '').includes('note of ${width}')`, 'the note to be kept'), '--sleep', '300', '--shot', `${out}-panel`,
    ...sees(`Object.keys(JSON.parse(localStorage['${key}']))[0]`, 'its key'),
    // Taken out while it is on screen.
    ...settings('plugins'), '--click', act('scratchpad', 'disable'), ...says('.plugin-row[data-plugin="scratchpad"] .plugin-state', 'Not enabled'),
    ...sees(`!document.querySelector('.plugin-frame') && !document.getElementById('panel-tab-plugin-scratchpad')`, 'the panel to go')]);

  // ---- a panel that tries to get out ----
  heard.length = 0;
  const said = shot(width, [...fromFolder(probeDir), ...reviewed('probe'), ...accept, '--click', act('probe', 'show'), '--wait', '#panel-plugin-probe .plugin-frame',
    ...sees(`(localStorage['ghost.dev.plugin.probe'] || '').includes('origin')`, 'the probe to be done'), '--shot', `${out}-probe`,
    '--eval', `'PROBE' + localStorage['ghost.dev.plugin.probe']`, '--sleep', '1500', ...says('#panel-plugin-probe', 'tried to go somewhere else'), ...sees(`!document.querySelector('.plugin-frame')`, 'its frame to be gone'), '--eval', `'AT' + location.origin`],
  // The browser reports each of those attempts.
  ['Content Security Policy', 'sandbox', 'Sandbox', 'Unsafe attempt', 'ERR_BLOCKED_BY_CSP', 'blocked', 'Blocked', 'CORS']);
  const raw = /"PROBE((?:[^"\\]|\\.)*)"/.exec(said);
  const seen = raw ? JSON.parse(JSON.parse(`"${raw[1]}"`)).seen : {};
  for (const name of ['document', 'cookie', 'localStorage', 'api', 'network', 'image', 'script', 'popup', 'top']) expect(`${width}: a panel cannot use ${name} (${seen[name]})`, /^no: /.test(seen[name] || ''));
  expect(`${width}: it has no origin (${seen.origin}), and no more than it asked for (${seen.workspace}, ${seen.notify}, ${seen.method})`, seen.origin === 'null' && seen.workspace === 'undefined' && seen.notify === 'permission' && seen.method === 'method');
  expect(`${width}: nothing of it reached the network (${heard.join(' ') || 'nothing'})`, heard.length === 0);
  expect(`${width}: the app stayed where it was`, said.includes(`AT${origin}`));

  // ---- a skill and an MCP server, into a project ----
  const [project] = await api('GET', '/projects');
  shot(width, [...fromFolder(kitDir), ...reviewed('kit'), ...says('.ask-command', 'npx -y "kit mcp"'), ...says('.plugin-part .is-warn', 'Bash(rm *)'), ...says('.plugin-part .is-warn', 'run.sh'),
    '--click', '.plugin-source summary', ...says('.plugin-file', 'Tidy up.'), '--shot', `${out}-kit`,
    // Claude Code alone at first. Antigravity needs the value, and can be chosen once it is typed.
    ...sees(`document.querySelector('#plugin-agent-claude').checked && document.querySelectorAll('#plugin-agents input:checked').length === 1`, 'Claude Code to be the one chosen'),
    ...sees(`document.querySelector('#plugin-agent-antigravity').disabled`, 'Antigravity to wait for the value'), ...says('[data-agent="antigravity"] .is-warn', 'KIT_TOKEN'),
    '--click', '#plugin-agent-claude', ...sees(`document.querySelector('#plugin-ok').disabled`, 'Enable to be off without an agent'), '--click', '#plugin-agent-claude', ...sees(`!document.querySelector('#plugin-ok').disabled`, 'and on with one'),
    '--click', '#plugin-agent-codex', ...says('[data-agent="codex"] pre', '[mcp_servers.kit]'), ...says('[data-agent="codex"] pre', 'env_vars = ["KIT_TOKEN"]'), ...says('[data-agent="codex"]', '.agents/skills/tidy/'),
    '--eval', `(() => { const s = document.getElementById('plugin-place'); s.selectedIndex = [...s.options].findIndex((o) => o.text === ${JSON.stringify(project.name)}); return s.value; })()`,
    '--click', '#plugin-secret-kit-KIT_TOKEN', '--type', `tok-${width}`,
    ...sees(`!document.querySelector('#plugin-agent-antigravity').disabled`, 'Antigravity to be there now'), '--click', '#plugin-agent-antigravity', ...says('[data-agent="antigravity"] pre', '••••••'), ...says('[data-agent="codex"] pre', 'env = { KIT_TOKEN = "••••••" }'),
    ...sees(`document.querySelector('.plugin-review .form-body').scrollWidth <= document.querySelector('.plugin-review .form-body').clientWidth`, 'nothing to be wider than the dialog'), '--shot', `${out}-agents`,
    ...accept, ...says('.plugin-targets', project.name), ...says('.plugin-targets', 'Claude Code, Codex, Antigravity CLI'), '--sleep', '300', '--shot', `${out}-installed`]);
  const mcp = join(project.path, '.mcp.json'), skill = join(project.path, '.claude/skills/tidy/SKILL.md');
  expect(`${width}: the skill is in the project`, existsSync(skill));
  expect(`${width}: and the MCP server with its token`, existsSync(mcp) && JSON.parse(readFileSync(mcp, 'utf8')).mcpServers.kit.env.KIT_TOKEN === `tok-${width}`);
  const others = ['.codex/config.toml', '.agents/mcp_config.json', '.agents/skills/tidy/SKILL.md'].map((p) => join(project.path, p));
  expect(`${width}: Codex and Antigravity have theirs`, others.every(existsSync) && others.slice(0, 2).every((p) => readFileSync(p, 'utf8').includes(`tok-${width}`)));
  expect(`${width}: which the server does not tell`, !JSON.stringify(await api('GET', '/plugins')).includes(`tok-${width}`));

  // ---- an update shown first, a refusal, and everything out again ----
  write(kitDir, { 'ghostdev-plugin.json': { ...JSON.parse(readFileSync(join(kitDir, 'ghostdev-plugin.json'), 'utf8')), version: '1.1.0' } });
  shot(width, [...settings('plugins'), '--click', act('kit', 'update'), '--wait', '#plugin-review[open]', ...says('.plugin-change', 'From 1.0.0 to 1.1.0'), ...says('[data-agent="antigravity"] pre', '••••••'), ...accept, ...says('.plugin-row[data-plugin="kit"]', '1.1.0'),
    '--click', '#pl-location', '--type', plainDir, '--click', '#pl-add', ...says('.plugin-add .form-error', 'ghostdev-plugin.json'), '--shot', `${out}-refused`], ['plugins/install 404', 'status of 404']);
  expect(`${width}: the token outlives the update`, JSON.parse(readFileSync(mcp, 'utf8')).mcpServers.kit.env.KIT_TOKEN === `tok-${width}`);
  shot(width, [...settings('plugins'), '--click', act('kit', 'remove'), '--click', 'dialog[open] .ask .btn.danger', ...sees(`!document.querySelector('#pl-installed [data-plugin="kit"]')`, 'it to be gone')]);
  expect(`${width}: nor for the other agents`, !existsSync(others[2]) && !readFileSync(others[0], 'utf8').trim() && !readFileSync(others[1], 'utf8').includes('kit'));
  expect(`${width}: nothing of it is left in the project`, !existsSync(skill) && !Object.keys(JSON.parse(readFileSync(mcp, 'utf8')).mcpServers || {}).length);
  for (const { id } of (await api('GET', '/plugins')).plugins) await api('POST', '/plugins/remove', { id });
}
outside.close();
console.log(`${failures.length || status ? 'failed' : 'clean'}; screenshots ${out}-*-W.png`);
process.exit(failures.length || status ? 1 : 0);
