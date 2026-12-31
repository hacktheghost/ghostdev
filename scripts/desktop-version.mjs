#!/usr/bin/env node
// The version of a build of the desktop application. Every package has its own, or a newer
// installer could not tell that it is newer: the tag `desktop-v0.1.0-preview.28` makes
// 0.1.0-preview.28. Without a tag it is the one in tauri.conf.json, which is older than any
// that was published (0.1.0-dev).
//
//   node scripts/desktop-version.mjs                       print it (GITHUB_REF_NAME, when that is such a tag)
//   node scripts/desktop-version.mjs 0.1.0-preview.28      the same for a version or tag given
//     --config FILE    write what `cargo tauri build --config FILE` needs to build with it
//     --env FILE       append GHOSTDEV_VERSION and GHOSTDEV_CHANNEL (GitHub's $GITHUB_ENV)
//   node scripts/desktop-version.mjs --deb FILE.deb        give that package the form dpkg orders
//
// Debian, Fedora and AppStream sort "0.1.0-preview.28" after "0.1.0". They write what comes
// before a release with a tilde: 0.1.0~preview.28. Tauri does that for the rpm, not for the deb.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import updates from '../server/modules/desktop/manifest.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TAG = /^(?:refs\/tags\/)?desktop-v/;

/** The version of a tag or of a version as it is written; throws when it is none. */
export function versionOf(text) {
  const version = String(text).replace(TAG, '');
  const parsed = updates.parseVersion(version);
  // Windows keeps each number in 16 bits; "+build" does not order anything, so it is refused.
  if (!parsed || parsed.numbers.some((n) => n > 65535) || version.includes('+')) throw new Error(`"${text}" is not a version such as 0.1.0-preview.28`);
  if (parsed.pre.some((part) => /^0\d+$/.test(part))) throw new Error(`"${text}" has a number that begins with 0`);
  return version;
}
export const ownVersion = () => versionOf(JSON.parse(readFileSync(join(ROOT, 'desktop/shell/src-tauri/tauri.conf.json'), 'utf8')).version);
/** What to build: the argument, else the tag of this run, else tauri.conf.json's. */
export const buildVersion = (given, env = process.env) => (given ? versionOf(given) : TAG.test(env.GITHUB_REF_NAME || '') ? versionOf(env.GITHUB_REF_NAME) : ownVersion());
export const linuxVersion = (version) => version.replace('-', '~');

// Only the control file changes, so the package's own md5sums stay right.
export function retagDeb(file) {
  const dir = mkdtempSync(join(tmpdir(), 'ghostdev-deb-'));
  try {
    const tree = join(dir, 'tree'), control = join(tree, 'DEBIAN/control'), out = join(dir, 'out.deb');
    execFileSync('dpkg-deb', ['--raw-extract', file, tree]);
    const before = readFileSync(control, 'utf8');
    const version = /^Version: (.+)$/m.exec(before)[1];
    if (!version.includes('-')) return version;
    writeFileSync(control, before.replace(/^Version: .+$/m, `Version: ${linuxVersion(version)}`));
    execFileSync('dpkg-deb', ['--root-owner-group', '-Zgzip', '--build', tree, out], { stdio: 'pipe' });
    writeFileSync(`${file}.new`, readFileSync(out));
    renameSync(`${file}.new`, file);
    return linuxVersion(version);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function main(args) {
  const option = (name) => { const at = args.indexOf(name); if (at < 0) return null; const [, value] = args.splice(at, 2); if (!value) throw new Error(`${name} needs a file`); return value; };
  const deb = option('--deb'), config = option('--config'), env = option('--env');
  if (deb) { console.log(retagDeb(resolve(deb))); return; }
  if (args.length > 1 || (args[0] || '').startsWith('-')) throw new Error(`unknown: ${args.join(' ')}`);
  const version = buildVersion(args[0]);
  if (config) { mkdirSync(dirname(resolve(config)), { recursive: true }); writeFileSync(config, JSON.stringify({ version }) + '\n'); }
  if (env) appendFileSync(env, `GHOSTDEV_VERSION=${version}\nGHOSTDEV_CHANNEL=${updates.channelOf(version)}\n`);
  console.log(version);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(1); }
}
