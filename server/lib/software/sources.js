'use strict';
/*
 * Which version is the newest, and where it comes from. Asked of the place the vendor publishes
 * to, with a plain GET that says nothing about this machine nor about what is installed on it.
 *
 *   npm packages   registry.npmjs.org (agent-versions.js); npm checks their integrity
 *   Antigravity    the manifest its own installer reads: version, address and SHA-512
 *   Kiro           the manifest its own installer reads: only the version is used
 *   PowerShell 7   the release on GitHub: the ZIP of this processor and its SHA-256
 *   Git            the release of Git for Windows on GitHub: PortableGit and its SHA-256
 */
const { logLimited } = require('../util');
const { CATALOG } = require('../agent-setup/catalog');
const { failure } = require('./download');

const TTL = 6 * 3600 * 1000;
const RETRY = 15 * 60 * 1000;
const FRESH = 60 * 1000;
const ASKED = 3 * 1000; // "Check now" asks again, however often it is pressed, but not twice for one press
const AGY = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const KIRO = 'https://prod.download.cli.kiro.dev/stable/latest/manifest.json';
const GITHUB = 'https://api.github.com/repos';

const TOOLS = {
  pwsh: { name: 'PowerShell 7', mb: 320, docs: 'https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows', winget: 'Microsoft.PowerShell', host: 'github.com' },
  git: { name: 'Git', mb: 420, docs: 'https://git-scm.com/downloads/win', winget: 'Git.Git', host: 'github.com' },
  node: { name: 'Node', mb: 260, docs: 'https://nodejs.org/en/about/previous-releases', notes: 'https://nodejs.org/en/blog/release', host: 'nodejs.org' }
};

const VERSION = /^\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?$/;
const https = (url) => { try { return new URL(url).protocol === 'https:'; } catch (e) { return false; } };

// "v2.56.1.windows.2" -> "2.56.1.2", and the first build of a version is just the version.
function gitVersion(text) {
  const m = /(\d+\.\d+\.\d+)(?:\.windows\.(\d+))?/.exec(String(text || ''));
  return m ? m[1] + (m[2] && m[2] !== '1' ? '.' + m[2] : '') : null;
}

// The file of a GitHub release: { url, sum, size }. Without a published checksum there is none.
function asset(release, pattern) {
  const found = (release.assets || []).find((a) => pattern.test(a.name));
  const sum = found && /^sha256:([0-9a-f]{64})$/i.exec(found.digest || '');
  if (!sum || !https(found.browser_download_url)) throw failure('noBuild', 'the release has no build with a checksum for this machine');
  return { url: found.browser_download_url, file: found.name, sum: sum[1].toLowerCase(), algorithm: 'sha256', size: found.size || 0 };
}

const READ = {
  async antigravity({ downloads, machine }) {
    const system = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[machine.platform], arch = { x64: 'amd64', arm64: 'arm64' }[machine.arch];
    if (!system || !arch || machine.musl) throw failure('noBuild', 'there is no build for this machine', { arch: machine.arch });
    const { version, url, sha512 } = await downloads.json(`${AGY}/${system}_${arch}.json`);
    if (!VERSION.test(version) || !https(url) || !/^[0-9a-f]{128}$/i.test(sha512 || '')) throw failure('http', 'the manifest is not as expected');
    return { version, url, file: new URL(url).pathname.split('/').pop(), sum: sha512.toLowerCase(), algorithm: 'sha512', size: 0 };
  },
  async kiro({ downloads }) {
    const { version } = await downloads.json(KIRO);
    if (!VERSION.test(version)) throw failure('http', 'the manifest is not as expected');
    return { version };
  },
  async pwsh({ downloads, machine }) {
    const release = await downloads.json(`${GITHUB}/PowerShell/PowerShell/releases/latest`);
    return { version: String(release.tag_name).replace(/^v/, ''), notes: release.html_url, ...asset(release, new RegExp(`^PowerShell-[\\d.]+-win-${machine.arch}\\.zip$`)) };
  },
  async git({ downloads, machine }) {
    const release = await downloads.json(`${GITHUB}/git-for-windows/git/releases/latest`);
    return { version: gitVersion(release.tag_name), notes: release.html_url, ...asset(release, machine.arch === 'arm64' ? /^PortableGit-[\d.]+-arm64\.7z\.exe$/ : /^PortableGit-[\d.]+-64-bit\.7z\.exe$/) };
  },
  async node({ runtime }) {
    const version = await runtime.newest(null);
    if (!version) throw failure('network', 'nodejs.org was not reached', { host: 'nodejs.org' });
    return { version };
  }
};

function createSources({ downloads, npmLatest, runtime, machine, now = () => Date.now() }) {
  const seen = new Map(); // id -> { release, error, at, pending }

  async function ask(id) {
    const entry = CATALOG[id];
    const release = entry && entry.npm ? Object.assign({ pkg: entry.npm }, await npmLatest(entry.npm)) : await READ[id]({ downloads, machine, runtime });
    if (!release.version || !VERSION.test(release.version)) throw failure('http', 'no version was found');
    return Object.assign({ notes: (entry || TOOLS[id]).notes || null }, release);
  }

  return {
    // The newest release, or null when it cannot be told. fresh: somebody waits for the present answer.
    // asked: that somebody pressed "Check now".
    async latest(id, { fresh = false, asked = false } = {}) {
      const one = seen.get(id) || { release: null, error: null, at: 0, pending: null };
      seen.set(id, one);
      if (one.at && now() - one.at < (one.error ? (fresh ? 0 : RETRY) : asked ? ASKED : fresh ? FRESH : TTL)) return one.release;
      if (!one.pending) {
        one.pending = ask(id).then((release) => { one.release = release; one.error = null; }, (e) => { one.error = e; logLimited('software-latest-' + id, e); })
          .then(() => { one.at = now(); one.pending = null; });
      }
      await one.pending;
      return one.error && fresh ? null : one.release;
    },
    known: (id) => (seen.get(id) || {}).release || null,
    error: (id) => (seen.get(id) || {}).error || null
  };
}

module.exports = { createSources, TOOLS, gitVersion };
