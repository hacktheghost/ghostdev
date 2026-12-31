'use strict';
/*
 * The software ghostdev installs and keeps up to date by itself: the agent CLIs, the Node some of
 * them need, and on Windows PowerShell 7 and Git. No terminal and no Enter: one confirmation, and
 * the interface shows the steps. docs/software.md is the guide.
 *
 * Ways, the first that serves:
 *   managed  a version in a folder of ghostdev's own (versions.js), checked, started once, and only
 *            then put in use. What was there before stays, so that going back is a rename
 *   script   the vendor's installer, for what has no other way: downloaded to a file, its checksum
 *            written down, and that file run. It changes the user's copy; its files are kept aside
 *   own      a copy the user installed, through what installed it (npm, Homebrew, winget, itself)
 *
 * One thing at a time, never while the machine is short (lib/guard), never under an agent in the
 * middle of a turn. What installs is the Owner's alone and not reachable through the relay.
 */
const fs = require('fs');
const P = require('path');
const { HttpError, readJson } = require('../http');
const { newId, logLimited } = require('../util');
const { run, which } = require('../exec');
const { CATALOG } = require('../agent-setup/catalog');
const { originOf } = require('../agent-setup/facts');
const { expand } = require('../agent-setup/plan');
const { managedOf, ownTool } = require('../agent-setup/own-tools');
const { redact } = require('../agent-setup/classify');
const { createShellRegistry, channelOf } = require('../shells');
const { MARK: PHONE } = require('../../modules/relay/upstream');
const { createDownloads } = require('./download');
const { createSources, TOOLS, gitVersion } = require('./sources');
const { createVersions } = require('./versions');
const { createBackup } = require('./backup');
const { createWays, explain, cancelled } = require('./ways');
const { createUpdates } = require('./updates');

const fsp = fs.promises;
const OUTPUT_MAX = 24000;
const HISTORY = 100;
const PUMP_MS = 5000;
const TURN = ['busy', 'perms']; // an agent in the middle of something
const HELD_KINDS = ['mission', 'delegation', 'automation', 'company', 'workspace']; // what waits for any update
const STEPS = { managed: ['download', 'install', 'check'], script: ['download', 'install', 'check'], own: ['install', 'check'], rollback: ['check'], node: ['download'] };

const compare = (a, b) => require('../agent-versions').compareVersions(a, b);

// The address and the interpreter in a vendor's one-line installer: `curl -fsSL URL | bash`, `irm URL | iex`.
function scriptOf(line) {
  if (typeof line !== 'string' || /^(npm|winget|brew)\b/.test(line)) return null;
  const url = /https:\/\/[^\s'"|)]+/.exec(line);
  return url ? { url: url[0], shell: /\|\s*bash\b/.test(line) ? 'bash' : 'sh' } : null;
}

function createSoftware({ cfg, store, events, notices, agents, agentVersions, guard, sessions = async () => [], launches = { all: () => [] }, resolvePath, platform = process.platform, options = {} }) {
  const win = platform === 'win32';
  const { dirs, runtime, facts, machine } = agentVersions.setup.parts;
  const runCmd = options.runCmd || run;
  const downloads = createDownloads({ env: cfg.env, platform, resolvePath, runCmd });
  const sources = options.sources || createSources({ downloads, npmLatest: agentVersions.npmLatest, runtime, machine });
  const versions = createVersions({ dirs });
  const backup = createBackup({ dirs });
  const ways = options.ways || createWays({ cfg, dirs, facts, runtime, downloads, versions, resolvePath, runCmd, platform, npmBase: agentVersions.npmBase });
  const shells = options.shells || createShellRegistry({ env: cfg.env, platform, resolvePath, stateDir: cfg.stateDir });
  const jobs = new Map(); // id -> its last job
  const waiters = new Set();
  let lane = null; // the job that works now
  let stopped = false, pumping = null;

  const saved = () => Object.assign({ keep: true, paused: false, items: {}, history: [], installed: {}, seen: {}, failed: {}, nextAt: 0, lastAt: 0 }, store.get('software'));
  const save = (patch) => { store.set('software', Object.assign(saved(), patch)); };
  const saveItem = (id, patch) => { const { items } = saved(); save({ items: Object.assign({}, items, { [id]: Object.assign({}, items[id], patch) }) }); };
  const remember = (entry) => { save({ history: [Object.assign({ key: newId(), at: Date.now() }, entry), ...saved().history].slice(0, HISTORY) }); };

  const agentDef = (id) => agentVersions.known().find((d) => d.id === id && CATALOG[d.id]) || null;
  const toolIds = () => (win ? ['pwsh', 'git'] : []);
  const refuse = (status, message, code, params = {}) => new HttpError(status, message, { code, params });
  function itemOf(id) {
    const def = typeof id === 'string' ? agentDef(id) : null;
    if (def) return { id, kind: 'agent', def, name: def.name, entry: CATALOG[id] };
    if (toolIds().includes(id) || id === 'node') return { id, kind: 'tool', def: null, name: TOOLS[id].name, entry: TOOLS[id] };
    throw refuse(400, 'there is no such program', 'software.unknown');
  }

  // ---- what is there ---------------------------------------------------------------------

  async function toolNow(id, fresh) {
    if (id === 'node') { const have = await runtime.installed(); return { available: !!have, version: have && have.version, path: have ? dirs.nodeExe : null, by: have ? 'ghostdev' : null, problem: null }; }
    if (fresh && shells.invalidate) shells.invalidate();
    const env = cfg.env;
    if (id === 'pwsh') {
      const file = ((await shells()).shells.find((s) => s.id === 'pwsh') || {}).file || null;
      return { available: !!file, version: file ? await shells.versionOf(file) : null, path: file, by: file ? channelOf('pwsh', file, env, ownTool(cfg, 'pwsh', platform)) : null, problem: null };
    }
    const own = ownTool(cfg, 'git', platform);
    const file = own || await which('git', await resolvePath(), { platform, pathExt: env.PATHEXT });
    if (!file) return { available: false, version: null, path: null, by: null, problem: null };
    const said = await runCmd(file, ['--version'], { timeout: 15000, baseEnv: env }).catch(() => null);
    return { available: true, version: said && gitVersion(said.stdout), path: file, by: channelOf('git', file, env, own), problem: null };
  }

  // { available, version, path, by, kind, problem }. kind: 'managed' (a version kept here), 'legacy'
  // (installed by an earlier ghostdev, in place), 'script' (by ghostdev, with the vendor's installer) or 'user'.
  async function lookAt(item, fresh = false) {
    if (item.kind === 'tool') { const now = await toolNow(item.id, fresh); return Object.assign(now, { kind: now.by === 'ghostdev' ? 'managed' : now.available ? 'user' : null }); }
    const mine = await agentVersions.look(item.def, fresh);
    const now = { available: mine.available, version: mine.version, path: mine.path, problem: mine.problem, by: null, kind: null };
    if (!mine.available) return now;
    const isDir = (dir) => fsp.stat(dir).then((s) => s.isDirectory(), () => false);
    const origin = await originOf(mine.path, { entry: item.entry, dirs, platform, isDir });
    now.origin = origin.kind;
    if (origin.kind === 'private') now.kind = managedOf(cfg.stateDir, item.id) ? 'managed' : 'legacy';
    else if (origin.kind === 'prefix') now.kind = 'legacy';
    else now.kind = saved().installed[item.id] === 'script' && origin.kind === 'unknown' ? 'script' : 'user';
    now.by = now.kind !== 'user' ? 'ghostdev' : origin.manager || (origin.kind === 'unknown' ? 'vendor' : origin.kind);
    return now;
  }

  const baseOf = (agent) => { const def = agents.get(agent); if (!def) return agent; if (def.modelProvider) return def.modelProvider.driver; const same = agentVersions.known().find((d) => d.command === def.command); return same ? same.id : agent; };
  const runningOf = (id) => launches.all().filter((r) => r.exitCode === null && baseOf(r.agent) === id);
  async function onNode() {
    const out = [];
    for (const def of agentVersions.known()) { const m = managedOf(cfg.stateDir, def.id); if (m && m.node === dirs.nodeExe) out.push(def.id); }
    return out;
  }
  // The sessions of an agent that are in the middle of a turn.
  async function inTurn(item) {
    if (options.inTurn) return options.inTurn(item.id);
    const ids = item.id === 'node' ? await onNode() : item.kind === 'agent' ? [item.id] : [];
    if (!ids.length) return [];
    const names = new Set(ids.flatMap((id) => runningOf(id).map((r) => r.session)));
    if (!names.size) return [];
    // Windows holds the files of a program that runs: its own Node waits until nothing does.
    if (item.id === 'node' && win) return [...names];
    return (await sessions()).filter((s) => names.has(s.name) && TURN.includes(s.state)).map((s) => s.name);
  }

  const mineOf = (now) => ['managed', 'legacy', 'script'].includes(now.kind);
  function keeps(item, now) {
    const { keep } = saved().items[item.id] || {};
    return keep === undefined ? mineOf(now) && saved().keep : keep;
  }
  const updatesItself = (item, now) => now.kind === 'user' && item.kind === 'agent' && (item.entry.selfUpdates || []).includes(now.origin);

  async function row(item, { refresh = false } = {}) {
    const now = await lookAt(item, refresh);
    const { items } = saved();
    const mine = items[item.id] || {};
    // Only what is installed is looked up, and only while that is allowed.
    const release = now.available && agentVersions.enabled ? await sources.latest(item.id) : null;
    const latest = release ? release.version : null;
    const before = now.kind === 'managed' && item.id !== 'node' ? await versions.previous(item.id) : now.kind === 'script' ? await backup.read(item.id) : null;
    const current = now.kind === 'managed' && item.id !== 'node' ? await versions.current(item.id) : null;
    const running = item.kind === 'agent' ? runningOf(item.id) : [];
    return {
      id: item.id, kind: item.kind, name: item.name, command: item.def ? item.def.command : null, docs: item.entry.docs, notes: (release && release.notes) || item.entry.notes || null,
      available: now.available, version: now.version, path: now.path, by: now.by, mine: mineOf(now), problem: now.problem,
      latest, update: !!(now.version && latest && compare(latest, now.version) > 0), skipped: !!latest && mine.skip === latest,
      keep: now.available ? keeps(item, now) : mine.keep !== undefined ? mine.keep : saved().keep, keepSet: mine.keep !== undefined, selfUpdates: updatesItself(item, now),
      previous: before && before.version !== now.version ? before.version : null, node: current && current.node === dirs.nodeExe,
      running: running.length, older: current ? running.filter((r) => r.created && r.created < current.installedAt).length : 0,
      superseded: item.def ? agentVersions.supersededOf(item.def) : null
    };
  }

  const itemIds = async () => [...agentVersions.known().filter((d) => CATALOG[d.id]).map((d) => d.id), ...toolIds(), ...(await runtime.installed() ? ['node'] : [])];
  async function view({ refresh = false } = {}) {
    if (refresh) await agentVersions.setup.refresh();
    const { keep, paused, history, nextAt, lastAt } = saved();
    const items = await Promise.all((await itemIds()).map((id) => row(itemOf(id), { refresh })));
    return { updates: agentVersions.enabled, keep, paused, nextAt: agentVersions.enabled && !paused ? nextAt : null, lastAt: lastAt || null, items, jobs: publicJobs(), history: history.slice(0, 40) };
  }

  // ---- what would be done ----------------------------------------------------------------

  // Every way for this program here, each with what stands in its way: [{ method, blocked, ... }].
  async function waysFor(item, action, now) {
    const list = [];
    const { system } = facts;
    if (item.id === 'node') return [{ method: 'node', from: 'nodejs.org', what: 'Node', where: dirs.node, blocked: [] }];
    if (item.kind === 'tool') {
      list.push({ method: 'managed', from: item.entry.host, what: item.name, where: P.join(dirs.managed, item.id), blocked: [] });
      if (action === 'update' && now.kind === 'user') {
        const winget = await which('winget', await resolvePath(), { platform, pathExt: cfg.env.PATHEXT });
        const flags = '--exact --source winget --accept-source-agreements --accept-package-agreements --disable-interactivity';
        const command = now.by === 'dotnet' ? 'dotnet tool update --global PowerShell' : now.by === 'other' ? null : `winget upgrade --id ${item.entry.winget} ${flags}`;
        if (command) list.unshift({ method: 'own', by: now.by, command, blocked: /^winget/.test(command) && !winget ? [{ code: 'toolMissing', params: { tool: 'winget' } }] : [] });
      }
      return list;
    }
    const { def, entry } = item;
    const seen = await facts.of(def, { problem: now.problem });
    const range = seen.engines || entry.engines;
    if (entry.managed) {
      const blocked = [];
      let node = null;
      if (entry.managed === 'npm') {
        const { satisfies } = require('../agent-setup/engines');
        const good = seen.node && seen.npm && satisfies(seen.node.version, range) !== false;
        const have = seen.runtime && satisfies(seen.runtime.version, range) !== false;
        if (!good && !have) { if (seen.privateNode) node = seen.privateNode; else blocked.push({ code: 'noPrivateNode', params: { arch: seen.arch } }); }
        if (seen.net.registry === false) blocked.push({ code: 'registryUnreachable', params: {} });
      } else if (entry.vendor.musl === false && seen.musl) blocked.push({ code: 'muslUnsupported', params: {} });
      list.push({ method: 'managed', from: entry.managed === 'npm' ? 'registry.npmjs.org' : new URL(entry.docs).host, what: entry.npm || def.name, where: P.join(dirs.managed, item.id), node, blocked });
    }
    const line = entry.vendor && ((entry.vendor.command || {})[win ? 'win32' : 'posix'] || (typeof def.setup.install === 'string' ? def.setup.install : (def.setup.install || {})[win ? 'win32' : 'posix']));
    const script = scriptOf(line);
    if (script) {
      const { tools } = await system();
      const need = win ? [] : [script.shell === 'bash' ? 'bash' : null, ...(entry.vendor.needs || []), tools.curl || tools.wget ? null : 'curl'].filter(Boolean);
      const blocked = need.filter((tool) => !tools[tool]).map((tool) => ({ code: 'toolMissing', params: { tool } }));
      if (entry.vendor.musl === false && seen.musl) blocked.push({ code: 'muslUnsupported', params: {} });
      if (seen.net.vendor === false) blocked.push({ code: 'hostUnreachable', params: { host: entry.vendor.host } });
      list.push({ method: 'script', from: new URL(script.url).host, what: script.url, where: expand((entry.vendor.lands || {})[win ? 'win32' : 'posix'], seen), admin: win && entry.vendor.admin === 'win32', script, blocked });
    }
    if (action === 'update' && now.kind !== 'managed' && !now.problem) {
      const plan = await agentVersions.setup.parts.plan(def, 'update', null).catch(() => null);
      // The way the copy came, not another installation beside it.
      if (plan && plan.command && ['self', 'npm', 'brew', 'winget', 'manager'].includes(plan.method) && (plan.method !== 'npm' || now.origin === 'npm')) {
        const command = plan.method === 'winget' ? `${plan.command} --accept-source-agreements --accept-package-agreements --disable-interactivity` : plan.command;
        const own = { method: 'own', by: now.by, how: plan.method, command, blocked: plan.findings.filter((f) => f.level === 'block').map(({ code, params }) => ({ code, params })) };
        if (now.kind === 'user') list.unshift(own); else if (now.kind === 'script') list.push(own);
      }
    }
    const disk = seen.freeMb !== null && seen.freeMb < entry.mb ? [{ code: 'diskLow', params: { free: seen.freeMb, need: entry.mb } }] : [];
    return list.map((w) => Object.assign(w, { warnings: disk }));
  }

  async function choose(item, action, method, { keep = false } = {}) {
    const now = await lookAt(item);
    const all = await waysFor(item, action, now);
    // A scheduled update of the user's copy is ghostdev's own version of it: theirs stays as it is.
    const order = keep && now.kind === 'user' ? [...all.filter((w) => w.method === 'managed'), ...all.filter((w) => w.method !== 'managed')] : all;
    const way = method ? all.find((w) => w.method === method) : order.find((w) => !w.blocked.length) || order[0];
    if (!way) throw refuse(400, `there is no way to ${action} ${item.name} on this system`, 'software.noWay', { name: item.name });
    return { now, way, all };
  }

  // What the dialog says before the one confirmation.
  async function plan({ id, action = 'install', method = null, refresh = false }) {
    const item = itemOf(id);
    if (!['install', 'update'].includes(action)) throw refuse(400, 'action must be install or update', 'software.action');
    if (refresh) await agentVersions.setup.refresh();
    const { now, way, all } = await choose(item, action, method);
    const release = way.method === 'managed' || way.method === 'node' || !item.entry.npm ? await sources.latest(id, { fresh: true }) : sources.known(id);
    const { script, ...shown } = way;
    return Object.assign(shown, {
      id, name: item.name, kind: item.kind, action, installed: now.version, version: release ? release.version : null, size: (release && release.size) || null, mb: item.entry.mb, docs: item.entry.docs,
      unreachable: !release && ['managed', 'node'].includes(way.method), others: all.filter((w) => w !== way && !w.blocked.length).map((w) => w.method),
      replaces: action === 'install' && now.available ? now.path : null, terminal: item.kind === 'agent', superseded: item.def ? agentVersions.supersededOf(item.def) : null
    });
  }

  // ---- jobs ------------------------------------------------------------------------------

  const ended = (job) => ['done', 'failed', 'cancelled'].includes(job.state);
  const publicJob = ({ controller, output, force, signal, tick, fact, step, progress, out, item, way, ...job }) => Object.assign(job, { output: redact(output) });
  const publicJobs = () => [...jobs.values()].sort((a, b) => a.queuedAt - b.queuedAt).map(publicJob);
  const tell = (job, soon = false) => {
    if (stopped) return;
    if (soon) { if (!job.tick) job.tick = setTimeout(() => { job.tick = null; tell(job); }, 300); return; }
    clearTimeout(job.tick); job.tick = null;
    events.emit('software', { job: publicJob(job) });
  };

  function makeJob(item, action, way, { by, force = false, version = null }) {
    const controller = new AbortController();
    const steps = way.method === 'managed' && way.node ? ['node', ...STEPS.managed] : STEPS[way.method];
    const job = {
      key: newId(), id: item.id, name: item.name, kind: item.kind, action, method: way.method, by, state: 'queued', wait: null, from: null, to: version, cause: null, params: {}, also: [], detail: '', others: [], kept: null,
      steps: steps.map((id) => ({ id, state: 'waiting', received: 0, total: 0 })), facts: [], output: '', queuedAt: Date.now(), startedAt: null, endedAt: null,
      item, way, force, controller, signal: controller.signal, tick: null,
      step(id) {
        let at = job.steps.findIndex((s) => s.id === id);
        if (at < 0) { job.steps.unshift({ id, state: 'waiting', received: 0, total: 0 }); at = 0; }
        if (job.steps[at].state === 'running') return;
        job.steps.forEach((s, i) => { if (i < at) s.state = 'done'; });
        if (job.steps[at].state !== 'done') job.steps[at].state = 'running';
        tell(job);
      },
      progress(received, total) { const s = job.steps.find((x) => x.state === 'running'); if (s) { Object.assign(s, { received, total: total || 0 }); tell(job, true); } },
      fact(f) { job.facts.push(f); tell(job, true); },
      out(text) { job.output = (job.output + text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')).slice(-OUTPUT_MAX); tell(job, true); }
    };
    return job;
  }

  // Whether a job may begin now; else why not: { code, params }.
  async function heldBy(job) {
    if (job.action !== 'install') {
      const names = await inTurn(job.item);
      if (names.length) return { code: 'busy', params: { sessions: names.join(', '), count: names.length } };
    }
    if (job.force) return null;
    if (job.by === 'schedule' && (guard.level() !== 'normal' || (guard.heavy && guard.heavy.view && guard.heavy.view().running.length))) return { code: 'machine', params: {} };
    const room = guard.admit({ kind: 'install' });
    return room.ok ? null : { code: 'machine', params: Object.assign({ says: room.message }, room.params) };
  }

  function pump() {
    if (stopped) return Promise.resolve();
    if (!pumping) pumping = pumpNow().catch((e) => logLimited('software', e)).then(() => { pumping = null; });
    return pumping;
  }
  async function pumpNow() {
    for (const job of [...jobs.values()].filter((j) => j.state === 'queued').sort((a, b) => a.queuedAt - b.queuedAt)) {
      if (lane) { if (!job.wait || job.wait.code !== 'other') { job.wait = { code: 'other', params: { name: lane.name } }; tell(job); } continue; }
      const wait = await heldBy(job);
      if (ended(job) || stopped) continue;
      if (wait) { if (JSON.stringify(wait) !== JSON.stringify(job.wait)) { job.wait = wait; tell(job); } continue; }
      lane = job;
      perform(job).catch((e) => logLimited('software', e)).then(() => { if (lane === job) lane = null; settle(); pump(); });
    }
  }
  const timer = setInterval(() => { if ([...jobs.values()].some((j) => j.state === 'queued')) pump(); }, options.pumpMs || PUMP_MS);
  timer.unref();
  const settle = () => { for (const fn of [...waiters]) fn(); };

  // Right before the change: an agent that began a turn meanwhile finishes it first. The others go on.
  async function calm(job) {
    if (job.action === 'install') return;
    for (;;) {
      if (job.signal.aborted) throw cancelled();
      const names = await inTurn(job.item);
      if (!names.length) break;
      if (lane === job) { lane = null; pump(); }
      job.wait = { code: 'busy', params: { sessions: names.join(', '), count: names.length } };
      tell(job);
      await new Promise((resolve) => { const t = setTimeout(resolve, options.calmMs || 3000); job.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });
    }
    if (job.wait) { job.wait = null; tell(job); }
  }

  async function again(item) {
    if (item.kind === 'agent' || item.id === 'node') await agentVersions.setup.refresh();
    if (resolvePath.invalidate) resolvePath.invalidate();
    if (shells.invalidate) shells.invalidate();
  }

  // What an earlier ghostdev installed in place, once there is a version of it here.
  async function dropLegacy(item) {
    const pkg = item.entry.npm;
    if (!pkg) return;
    for (const prefix of [dirs.npm, dirs.cli]) {
      await fsp.rm(P.join(prefix, ...(win ? [] : ['lib']), 'node_modules', ...pkg.split('/')), { recursive: true, force: true }).catch(() => {});
      for (const name of win ? [item.def.command, item.def.command + '.cmd', item.def.command + '.ps1'] : [item.def.command]) await fsp.rm(P.join(prefix, ...(win ? [] : ['bin']), name), { force: true }).catch(() => {});
    }
  }

  async function managed(job, before) {
    const { item, way } = job;
    const release = await sources.latest(item.id, { fresh: true });
    if (!release) { const e = sources.error(item.id); throw e && e.setup ? e : Object.assign(new Error(e ? e.message : 'no answer'), { setup: { code: 'network', params: { host: way.from } } }); }
    job.to = release.version;
    const { dir, path: into } = await versions.fresh(item.id);
    try {
      const main = { pwsh: ['pwsh.exe'], git: ['git.exe'], antigravity: win ? ['agy.exe'] : ['agy', 'antigravity'] }[item.id];
      const entry = item.entry.managed === 'npm' ? await ways.npm(job, { id: item.id, def: item.def, entry: item.entry, release, into })
        : await ways.archive(job, { id: item.id, release, into, main, args: item.def ? item.def.setup.version : ['--version'], env: item.entry.env || {}, versionOf: item.id === 'git' ? gitVersion : undefined });
      if (job.signal.aborted) throw cancelled();
      await calm(job);
      await versions.use(item.id, Object.assign(entry, { dir }));
    } catch (e) { await versions.discard(item.id, dir); throw e; }
    // From here on it is the one that starts. It is looked at once more the way a session finds it.
    await again(item);
    const now = await lookAt(item, true);
    if (!now.available || now.problem || now.kind !== 'managed') {
      const back = await versions.swap(item.id);
      if (!back) await versions.remove(item.id); else await versions.clean(item.id, { busy: true });
      await again(item);
      throw Object.assign(new Error((now.problem && now.problem.detail) || 'it was installed and is not found'), { setup: now.problem ? { code: now.problem.code, params: now.problem.params } : { code: 'notOnPath', params: { command: item.def ? item.def.command : item.name } } });
    }
    if (before.kind === 'legacy') await dropLegacy(item);
    await versions.clean(item.id, { busy: runningOf(item.id).length > 0 });
    return now;
  }

  // A copy changed where it is: looked at before, kept aside, and put back when it is worse than it was.
  async function inPlace(job, before, act) {
    const { item, way } = job;
    const seen = win ? null : await facts.of(item.def);
    const lands = seen && item.entry.vendor && expand((item.entry.vendor.lands || {}).posix, seen);
    const names = (item.entry.vendor && item.entry.vendor.files) || [item.def && item.def.command];
    const files = win || item.kind !== 'agent' || ['npm', 'brew', 'manager'].includes(way.how) ? []
      : [...new Set([...(before.path ? [P.dirname(before.path)] : []), ...(lands ? [lands] : [])])].flatMap((dir) => names.map((name) => P.join(dir, name)));
    // A link of the user's leads to the program itself, which the updater may write over.
    for (const file of [...files]) { const real = await fsp.realpath(file).catch(() => null); if (real && !files.includes(real)) files.push(real); }
    const note = files.length ? await backup.take(item.id, files, before.version) : null;
    try {
      await act();
      await again(item);
      const now = await lookAt(item, true);
      if (!now.available || now.problem) throw Object.assign(new Error((now.problem && now.problem.detail) || 'it is not found'), { setup: now.problem ? { code: now.problem.code, params: now.problem.params } : { code: 'notOnPath', params: { command: item.def ? item.def.command : item.name } } });
      if (note) { if (before.available) await backup.keep(item.id); else await backup.drop(item.id); }
      return now;
    } catch (e) {
      if (note) { await backup.restore(note).catch((x) => logLimited('software-restore', x)); await backup.drop(item.id); }
      else if (way.how === 'npm' && before.version) {
        // npm put the new one over the old one: the old one is asked for again when the present does not start.
        await again(item);
        const now = await lookAt(item, true);
        if (!now.available || now.problem) {
          const undo = { signal: new AbortController().signal, step() {}, progress() {}, fact: job.fact, out: job.out };
          await ways.own(undo, { command: way.command.replace(/@latest(?='?$)/, '@' + before.version) }).catch((x) => logLimited('software-undo', x));
        }
      }
      await again(item);
      throw e;
    }
  }

  async function perform(job) {
    const { item, way } = job;
    Object.assign(job, { state: 'running', wait: null, startedAt: Date.now() });
    tell(job);
    let before = { available: false, version: null };
    try {
      before = await lookAt(item);
      job.from = before.version;
      let now;
      if (way.method === 'managed') now = await managed(job, before);
      else if (way.method === 'rollback') now = await goBack(job, before);
      else if (way.method === 'node') {
        job.step('download');
        const stop = () => { runtime.cancel(); };
        job.signal.addEventListener('abort', stop, { once: true });
        const follow = setInterval(() => runtime.view().then((v) => { if (v.status !== 'ready') job.progress(v.received, v.total); }, () => {}), 400);
        let result;
        try { result = await runtime.start(null); } finally { clearInterval(follow); }
        if (job.signal.aborted) throw cancelled();
        if (!result.ok) throw Object.assign(new Error(result.error.detail || result.error.code), { setup: { code: result.error.code, params: result.error.params } });
        await again(item);
        now = await lookAt(item, true);
      } else if (way.method === 'script') {
        now = await inPlace(job, before, () => ways.script(job, { id: item.id, entry: item.entry, script: way.script }));
        if (!before.available || before.kind === 'script') save({ installed: Object.assign({}, saved().installed, { [item.id]: 'script' }) });
      } else now = await inPlace(job, before, () => ways.own(job, way));
      job.to = now.version;
      for (const s of job.steps) s.state = 'done';
      const { failed, seen } = saved();
      save({ failed: Object.assign({}, failed, { [item.id]: undefined }), seen: Object.assign({}, seen, { [item.id]: now.version }) });
      if (before.version !== now.version || job.action === 'install') {
        remember({ id: item.id, name: item.name, action: job.action, from: before.version, to: now.version, by: job.by, ok: true, notes: (sources.known(item.id) || {}).notes || item.entry.notes || null });
        // An update nobody was watching is said once, quietly; with who is still on the old one.
        if (job.by === 'schedule') {
          const older = item.kind === 'agent' ? runningOf(item.id).length : 0;
          notices.add({ level: 'info', title: `${item.name} ${now.version}`, body: `Updated from ${before.version || 'another version'}${older ? `; ${older} open ${older === 1 ? 'session keeps' : 'sessions keep'} the version they were started with` : ''}`,
            code: 'software.updated', params: { id: item.id, name: item.name, from: before.version || '', to: now.version, older, notes: (sources.known(item.id) || {}).notes || item.entry.notes || '' } });
        }
      }
      finish(job, 'done');
    } catch (e) {
      const why = explain(e, job.output);
      if (job.signal.aborted || why.cause === 'cancelled') { for (const s of job.steps) if (s.state === 'running') s.state = 'waiting'; finish(job, 'cancelled'); return; }
      const at = job.steps.find((s) => s.state === 'running');
      if (at) at.state = 'failed';
      Object.assign(job, why, { kept: before.available ? before.version : null });
      job.others = await waysFor(item, job.action, await lookAt(item).catch(() => before)).then((all) => all.filter((w) => !w.blocked.length && w.method !== way.method).map((w) => w.method), () => []);
      const { failed } = saved();
      const last = failed[item.id];
      save({ failed: Object.assign({}, failed, { [item.id]: { version: job.to, count: last && last.version === job.to ? last.count + 1 : 1, at: Date.now() } }) });
      remember({ id: item.id, name: item.name, action: job.action, from: before.version, to: job.to, by: job.by, ok: false, cause: why.cause, params: why.params });
      // No network is not news: it is tried again later.
      if (job.by === 'schedule' && !['network', 'http'].includes(why.cause)) {
        notices.add({ level: 'attention', title: `${item.name} could not be updated`, body: `${job.to ? `Version ${job.to}` : 'The new version'} was not kept (${why.cause}). ${before.version ? `${before.version} stays in use.` : ''}`,
          code: 'software.updateFailed', params: { id: item.id, name: item.name, from: before.version || '', to: job.to || '', cause: why.cause, causeParams: why.params } });
      }
      finish(job, 'failed');
    }
  }
  function finish(job, state) {
    Object.assign(job, { state, wait: null, endedAt: Date.now() });
    tell(job);
    events.emit('software', { changed: true });
    // Whoever lists agents, versions or accounts looks again.
    if (state === 'done') agentVersions.setup.state().then((s) => events.emit('agent-setup', s), () => {});
  }

  async function goBack(job, before) {
    const { item } = job;
    job.step('check');
    await calm(job);
    if (before.kind === 'managed') {
      const back = await versions.swap(item.id);
      if (!back) throw refuse(409, 'there is no version to go back to', 'software.noPrevious');
      await again(item);
      const now = await lookAt(item, true);
      if (!now.available || now.problem) { await versions.swap(item.id); await again(item); throw Object.assign(new Error(now.problem ? now.problem.detail : 'it does not start'), { setup: now.problem ? { code: now.problem.code, params: now.problem.params } : { code: 'exits', params: { status: 1 } } }); }
      saveItem(item.id, { skip: before.version });
      return now;
    }
    const kept = await backup.read(item.id);
    if (!kept) throw refuse(409, 'there is no version to go back to', 'software.noPrevious');
    const now = await inPlace(job, before, () => backup.restore(kept));
    saveItem(item.id, { skip: before.version });
    return now;
  }

  async function enqueue(item, action, method, { by = 'user', force = false, keep = false } = {}) {
    const there = jobs.get(item.id);
    if (there && !ended(there)) { if (force) there.force = true; pump(); return publicJob(there); }
    const { now, way } = action === 'rollback' ? { now: await lookAt(item), way: { method: 'rollback' } } : await choose(item, action, method, { keep });
    if (action === 'install' && now.available && !now.problem && !method) action = 'update';
    // Asked for by hand while another request was being looked at.
    const raced = jobs.get(item.id);
    if (raced && !ended(raced)) return publicJob(raced);
    const job = makeJob(item, action, way, { by, force });
    jobs.set(item.id, job);
    tell(job);
    pump();
    return publicJob(job);
  }

  // ---- what may be asked -----------------------------------------------------------------

  async function start({ id, action = 'install', method = null, keep } = {}, { force = false } = {}) {
    const item = itemOf(id);
    if (!['install', 'update'].includes(action)) throw refuse(400, 'action must be install or update', 'software.action');
    if (method !== null && !['managed', 'script', 'own'].includes(method)) throw refuse(400, 'unknown method', 'software.method');
    if (keep !== undefined && typeof keep !== 'boolean') throw refuse(400, 'keep must be true or false', 'software.value');
    if (keep !== undefined) saveItem(id, { keep });
    return { job: await enqueue(item, action, method, { force }) };
  }
  async function cancel({ id } = {}) {
    const job = jobs.get(itemOf(id).id);
    if (!job || ended(job)) throw refuse(409, 'nothing is being installed', 'software.noJob');
    job.controller.abort();
    if (job.state === 'queued') finish(job, 'cancelled');
    else await new Promise((resolve) => { const look = () => { if (ended(job)) { waiters.delete(look); resolve(); } }; waiters.add(look); setTimeout(() => { waiters.delete(look); resolve(); }, 15000).unref(); });
    return { job: publicJob(job) };
  }
  function dismiss({ id } = {}) {
    const job = jobs.get(itemOf(id).id);
    if (job && ended(job)) { jobs.delete(id); events.emit('software', { changed: true }); }
    return { ok: true };
  }
  async function rollback({ id } = {}) {
    const item = itemOf(id);
    if (!(await row(item)).previous) throw refuse(409, `there is no earlier version of ${item.name} to go back to`, 'software.noPrevious', { name: item.name });
    return { job: await enqueue(item, 'rollback', null) };
  }
  async function remove({ id } = {}) {
    const item = itemOf(id);
    const now = await lookAt(item);
    if (!['managed', 'legacy'].includes(now.kind)) throw refuse(409, `${item.name} was not installed by ghostdev, or its own installer has to remove it`, 'software.notOurs', { name: item.name });
    if (jobs.has(id) && !ended(jobs.get(id))) throw refuse(409, 'it is being installed', 'software.busy', { name: item.name });
    if (item.id === 'node') { await agentVersions.setup.runtime({ action: 'remove' }); events.emit('software', { changed: true }); return { ok: true }; }
    const running = item.kind === 'agent' ? runningOf(id) : [];
    if (running.length) throw refuse(409, `sessions of ${item.name} are open`, 'software.inUse', { name: item.name, sessions: running.map((r) => r.session).join(', ') });
    await versions.remove(id);
    if (item.kind === 'agent') await dropLegacy(item);
    await again(item);
    remember({ id, name: item.name, action: 'remove', from: now.version, to: null, by: 'user', ok: true });
    events.emit('software', { changed: true });
    return { ok: true };
  }
  async function settings(body = {}) {
    const bool = (v) => { if (typeof v !== 'boolean') throw refuse(400, 'a setting must be true or false', 'software.value'); return v; };
    if (body.id !== undefined) {
      const item = itemOf(body.id);
      if (body.keep !== undefined) saveItem(item.id, { keep: bool(body.keep) });
      if (body.skip !== undefined) {
        if (body.skip !== null && !/^\d+(\.\d+)+(-[\w.]+)?$/.test(String(body.skip))) throw refuse(400, 'skip is a version, or null', 'software.value');
        saveItem(item.id, { skip: body.skip === null ? undefined : String(body.skip) });
      }
    } else {
      if (body.keep !== undefined) save({ keep: bool(body.keep) });
      if (body.paused !== undefined) save({ paused: bool(body.paused) });
    }
    updates.plan();
    events.emit('software', { changed: true });
    return view();
  }

  const updates = createUpdates({ enabled: agentVersions.enabled, env: cfg.env, platform, runCmd, resolvePath, guard, saved, save, remember, sources, itemIds, itemOf, lookAt, keeps, updatesItself, enqueue, compare,
    working: () => [...jobs.values()].some((j) => !ended(j)), changed: () => events.emit('software', { changed: true }), options });

  // ---- others wait for it ----------------------------------------------------------------

  // A copy that is changed where it is cannot be started meanwhile. One that is changed over in
  // one step can, but work that starts by itself waits for the new version.
  guard.holds(({ kind, agent }) => {
    if (kind === 'install' || !agent) return null;
    const job = jobs.get(baseOf(agent));
    if (!job || job.state !== 'running' || job.action === 'install') return null;
    if (job.method === 'managed' && !(HELD_KINDS.includes(kind) && kind !== 'workspace')) return null;
    return { code: 'machine.agentUpdating', message: `${job.name} is being updated: it is started when that is done`, params: { name: job.name, agent: job.id } };
  });
  guard.waiter = async (agent, ms) => {
    const free = () => { const job = jobs.get(baseOf(agent)); return !job || job.state !== 'running' || job.action === 'install'; };
    if (free()) return;
    await new Promise((resolve) => { const end = () => { clearTimeout(t); waiters.delete(look); resolve(); }; const look = () => { if (free()) end(); }; const t = setTimeout(end, ms); t.unref(); waiters.add(look); });
  };
  agentVersions.setup.onRuntimeGone(async () => { for (const id of await onNode()) await versions.remove(id); });

  function routes(route) {
    // Software is installed at the computer: a phone that comes in through the relay looks only.
    const change = (path, fn) => route('POST', path, async (req) => {
      if (req.headers[PHONE] !== undefined) throw refuse(403, 'programs are installed on the computer, not through the relay', 'software.fromPhone');
      return fn(await readJson(req, 4096), { force: req.headers['x-ghostdev-start-anyway'] === '1' });
    });
    route('GET', '/software', (req, res, query) => view({ refresh: query.get('refresh') === '1' }));
    route('GET', '/software/plan', (req, res, query) => plan({ id: query.get('id'), action: query.get('action') || 'install', method: query.get('method') || null, refresh: query.get('refresh') === '1' }));
    change('/software/install', start);
    change('/software/cancel', cancel);
    change('/software/dismiss', async (body) => dismiss(body));
    change('/software/rollback', rollback);
    change('/software/remove', remove);
    change('/software/settings', settings);
    change('/software/check', async () => { await updates.check({ asked: true }); return view(); });
  }

  return {
    view, plan, start, cancel, rollback, remove, settings, routes, updates, jobs: publicJobs,
    // What an interrupted run left, and the first look at what is new.
    async begin() {
      await fsp.rm(dirs.work, { recursive: true, force: true }).catch(() => {});
      for (const id of await versions.ids()) await versions.clean(id, { busy: runningOf(id).length > 0 }).catch((e) => logLimited('software-clean', e));
      for (const name of await fsp.readdir(dirs.backup).catch(() => [])) if (name.endsWith('.new')) await interrupted(name.slice(0, -4));
      updates.plan();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      updates.stop();
      for (const job of jobs.values()) { clearTimeout(job.tick); if (!ended(job)) job.controller.abort(); }
      if (lane) await Promise.race([new Promise((resolve) => { waiters.add(resolve); }), new Promise((resolve) => { setTimeout(resolve, 5000).unref(); })]);
    }
  };

  // The server went down while a copy was being changed where it is: what was kept goes back.
  async function interrupted(id) {
    const from = P.join(dirs.backup, id + '.new');
    try { await backup.restore(Object.assign(JSON.parse(await fsp.readFile(P.join(from, 'backup.json'), 'utf8')), { from })); } catch (e) { logLimited('software-restore', e); }
    await backup.drop(id);
  }
}

module.exports = { createSoftware, scriptOf };
