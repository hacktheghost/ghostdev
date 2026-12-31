'use strict';
/*
 * What Settings, About shows: GET /about (product, publisher, versions), /about/news (the
 * changelog), /about/notices and /about/notices/text (third-party licences), and
 * /about/diagnostics, the text somebody adds to a support request.
 *
 * Diagnostics name programs and versions, never a path, an address, a host name, a setting's
 * value or anything of the user's projects. Below the Owner they are cut to what that role
 * sees elsewhere (lib/access.js).
 */
const fs = require('fs');
const os = require('os');
const P = require('path');
const { HttpError } = require('./http');
const { run } = require('./exec');
const { loadPublisher } = require('./publisher');

const ROOT = P.join(__dirname, '..');
const RELEASES = 3;
const COMMIT = /^[0-9a-f]{7,40}$/;

// The commit this server was built from: server/build.json, written by scripts/build-info.mjs
// when it is packaged, or git when it runs from a checkout. null when neither knows.
async function buildOf(root, env) {
  try {
    const { commit } = JSON.parse(await fs.promises.readFile(P.join(root, 'build.json'), 'utf8'));
    if (COMMIT.test(commit)) return commit.slice(0, 9);
  } catch (e) { /* not packaged */ }
  if (!fs.existsSync(P.join(root, '..', '.git'))) return null;
  try {
    const { code, stdout } = await run('git', ['-C', root, 'rev-parse', '--short=9', 'HEAD'], { timeout: 5000, baseEnv: env });
    return code === 0 && COMMIT.test(stdout.trim()) ? stdout.trim() : null;
  } catch (e) { return null; }
}

// CHANGELOG.md -> [{ version, date, unreleased, intro, sections: [{ title, items }] }], newest
// first. Entries keep their markdown; the page draws it without parsing any HTML.
function parseChangelog(source, max = RELEASES) {
  const releases = [];
  let release = null, section = null;
  for (const line of String(source).split(/\r?\n/)) {
    let m;
    if ((m = /^## \[?([^\]\s]+)\]?(?:\s+-\s+(\d{4}-\d{2}-\d{2}))?(.*)$/.exec(line))) {
      if (releases.length === max) break;
      release = { version: m[1], date: m[2] || null, unreleased: /unreleased/i.test(m[1] + m[3]), intro: '', sections: [] };
      section = null;
      releases.push(release);
    } else if (!release) continue;
    else if ((m = /^### (.+)$/.exec(line))) release.sections.push(section = { title: m[1].trim(), items: [] });
    else if ((m = /^- (.+)$/.exec(line)) && section) section.items.push(m[1].trim());
    else if (line.trim() && section && section.items.length) section.items[section.items.length - 1] += ' ' + line.trim();
    else if (line.trim() && !section) release.intro += (release.intro ? ' ' : '') + line.trim();
  }
  return releases;
}

// NOTICES.txt is one file for people; the texts in it are numbered so that one can be shown.
const MARK = /^=+ \[(\d+)\] =+$/m;
function noticeText(source, id) {
  const parts = source.split(MARK);
  for (let i = 1; i < parts.length; i += 2) if (parts[i] === String(id)) return parts[i + 1].trim().replace(/^For: [^\n]*\n+/, ''); // whose it is, the page knows
  return null;
}

async function system() {
  let name = null;
  try { name = (/^PRETTY_NAME="?([^"\n]*)"?$/m.exec(await fs.promises.readFile('/etc/os-release', 'utf8')) || [])[1] || null; } catch (e) { /* not Linux */ }
  return { platform: process.platform, name: name || os.type(), release: os.release(), arch: process.arch };
}

// options.root (tests): where data/ and CHANGELOG.md are looked for.
function registerAbout(route, { cfg, version, agentVersions, terminal, root = ROOT }) {
  const { env } = cfg;
  const file = env.GHOSTDEV_PUBLISHER_FILE; // for looking at a filled-in one (scripts/ui-about-check.mjs)
  const publisher = loadPublisher(file || undefined);
  const desktop = env.GHOSTDEV_DESKTOP_VERSION ? { version: env.GHOSTDEV_DESKTOP_VERSION, package: env.GHOSTDEV_DESKTOP_PACKAGE || null } : null;
  let build = null;
  const commit = () => (build = build || buildOf(root, env));
  const missing = () => new HttpError(404, 'this copy of ghostdev came without that file', { code: 'about.missing', params: {} });
  const read = (path) => fs.promises.readFile(path, 'utf8').catch(() => { throw missing(); });

  route('GET', '/about', async () => ({ publisher, version, commit: await commit(), desktop }));

  // Next to server/ in a checkout and in the desktop application; with the skill in an install.
  route('GET', '/about/news', async () => ({
    releases: parseChangelog(await read(P.join(root, '..', 'CHANGELOG.md')).catch(() => read('/usr/local/share/ghostdev/CHANGELOG.md')))
  }));

  route('GET', '/about/notices', async () => JSON.parse(await read(P.join(root, 'data', 'notices.json'))));
  route('GET', '/about/notices/text', async (req, res, query) => {
    const found = noticeText(await read(P.join(root, 'data', 'NOTICES.txt')), query.get('id'));
    if (found === null) throw missing();
    return { text: found };
  });

  route('GET', '/about/diagnostics', async () => ({
    product: publisher.product, version, commit: await commit(), desktop,
    node: process.version, system: await system(), terminal: terminal.kind === 'tmux' ? 'tmux' : 'host',
    interface: cfg.webRoot ? 'gateway' : 'proxy', signIn: cfg.auth.mode,
    agents: await agentVersions.found()
  }));
}

module.exports = { registerAbout, parseChangelog, noticeText, buildOf };
