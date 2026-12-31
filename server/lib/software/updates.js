'use strict';
/*
 * When to look for new versions, and which are put in without asking. Once a day at an hour of its
 * own (so that not every ghostdev asks at the same time), and never when the machine is short, the
 * network is metered or somebody has paused it. A check that reaches nobody is quiet and comes
 * back later.
 */
const { which } = require('../exec');
const { logLimited } = require('../util');

const HOUR = 3600 * 1000;
const FIRST = [3 * 60 * 1000, 15 * 60 * 1000]; // after the start, when the last check is long ago
const TRIES = 3; // of one version that fails; after that only a newer one

function createUpdates({ enabled, env, platform, runCmd, resolvePath, guard, saved, save, remember, sources, itemIds, itemOf, lookAt, keeps, updatesItself, enqueue, compare, changed, options = {} }) {
  const random = options.random || Math.random;
  const now = options.now || (() => Date.now());
  const between = (a, b) => Math.round(a + random() * (b - a));
  // Tests and the interface stack check at a pace of their own; an installed ghostdev never faster than hourly.
  const fast = options.everyMs || (env.GHOSTDEV_SOFTWARE_SOURCES && Number(env.GHOSTDEV_SOFTWARE_EVERY_MS)) || 0;
  let timer = null, stopped = false, checking = null, offline = 0;

  function plan() {
    clearTimeout(timer);
    if (stopped || !enabled || saved().paused) return;
    let { nextAt } = saved();
    if (!nextAt || nextAt < now()) { nextAt = now() + (fast || between(...FIRST)); save({ nextAt }); }
    if (nextAt - now() > 28 * HOUR) { nextAt = now() + between(20 * HOUR, 28 * HOUR); save({ nextAt }); } // the clock was changed
    timer = setTimeout(() => { check().catch((e) => logLimited('software-check', e)); }, Math.max(50, nextAt - now()));
    timer.unref();
  }

  // Whether the connection is paid by use, as the system says; not being told counts as not.
  async function metered() {
    try {
      if (platform === 'linux') {
        const busctl = await which('busctl', await resolvePath());
        if (!busctl) return false;
        const { stdout } = await runCmd(busctl, ['get-property', 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager', 'org.freedesktop.NetworkManager', 'Metered'], { timeout: 5000, baseEnv: env });
        return /^u [13]\b/.test(stdout.trim()); // yes, or guessed yes
      }
      if (platform === 'win32') {
        const root = env.SystemRoot || env.windir || 'C:\\Windows';
        const { stdout } = await runCmd(`${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
          '[void][Windows.Networking.Connectivity.NetworkInformation, Windows, ContentType = WindowsRuntime]; [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile().GetConnectionCost().NetworkCostType'], { timeout: 15000, baseEnv: env });
        return /^(Fixed|Variable)$/i.test(stdout.trim());
      }
    } catch (e) { /* not told */ }
    return false;
  }

  // asked: by the user, now. Then the answer is fresh, and what is kept up to date is put in as well.
  async function look({ asked = false } = {}) {
    const later = (ms) => save({ nextAt: now() + (fast || ms) });
    if (!enabled || (!asked && saved().paused)) return;
    if (!asked && (guard.level() !== 'normal' || await metered())) { later(between(HOUR, 3 * HOUR)); return; }
    let reached = 0, silent = 0;
    for (const id of await itemIds()) {
      if (stopped) return;
      const item = itemOf(id);
      const mine = await lookAt(item, true);
      if (!mine.available) continue;
      // The user, or the CLI itself, changed it since the last look.
      const { seen } = saved();
      if (mine.version && seen[id] && seen[id] !== mine.version) remember({ id, name: item.name, action: 'update', from: seen[id], to: mine.version, by: 'outside', ok: true, notes: item.entry.notes || null });
      if (mine.version && seen[id] !== mine.version) save({ seen: Object.assign({}, saved().seen, { [id]: mine.version }) });
      const release = await sources.latest(id, { fresh: true, asked });
      if (!release) { silent++; continue; }
      reached++;
      if (!keeps(item, mine) || (updatesItself(item, mine) && !(saved().items[id] || {}).keep) || saved().paused) continue;
      if (!mine.version || compare(release.version, mine.version) <= 0) continue;
      const { items, failed } = saved();
      if ((items[id] || {}).skip === release.version) continue;
      const bad = failed[id];
      if (bad && bad.version === release.version && bad.count >= TRIES) continue;
      await enqueue(item, 'update', null, { by: 'schedule', keep: true }).catch((e) => logLimited('software-update-' + id, e));
    }
    offline = reached || !silent ? 0 : offline + 1;
    if (offline) later(Math.min(6 * HOUR, HOUR * 2 ** (offline - 1)));
    else save({ lastAt: now(), nextAt: now() + (fast || between(20 * HOUR, 28 * HOUR)) });
  }
  function check(how) {
    if (!checking) checking = look(how).finally(() => { checking = null; plan(); changed(); });
    return checking;
  }

  return { plan, check, metered, stop() { stopped = true; clearTimeout(timer); } };
}

module.exports = { createUpdates };
