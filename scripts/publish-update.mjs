#!/usr/bin/env node
// Lays out the packages of one version as the folder an update server hands out
// (docs/desktop-updates.md). Any web server can serve that folder; ghostdev can too, with
// GHOSTDEV_UPDATES_DIR.
//
//   node scripts/publish-update.mjs --from DIR --out DIR [options]
//     --from DIR       where the packages are, with a FILE.sig next to each; may be given again
//     --out DIR        the folder that is served; what other versions have there stays
//     --version V      the version of the packages (default: that of the tag, desktop-version.mjs)
//     --channel C      stable or preview (default: preview for 1.2.0-preview.3, stable for 1.2.0)
//     --notes FILE     { "en": "…", "es": "…", "pt": "…", "fr": "…" } (default: desktop/release-notes.json)
//     --rollout N      percent of the installations that are offered it (default 100)
//     --minimum V      installations older than this are sent to the full installer
//     --base-url URL   write whole addresses into the manifest; without it they are relative
//     --page URL       a page about this version
//     --keys FILE      a publisher.json with the public keys (default: server/data/publisher.json)
//     --require-signed fail when a package has no signature
//
//   node scripts/publish-update.mjs --out DIR --channel C --rollout N
//     only changes how many are offered what the channel has; 0 stops a bad release
//
// A stable version goes to the preview channel too, unless that already has a newer one. A
// version that is published never changes: make another.
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import updates from '../server/modules/desktop/manifest.js';
import minisign from '../server/modules/desktop/minisign.js';
import hostDriver from '../server/lib/host-driver.js';
import publisherLib from '../server/lib/publisher.js';
import { buildVersion } from './desktop-version.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const KINDS = [[/setup\.exe$/, 'windows-x86_64-nsis'], [/\.AppImage$/, 'linux-x86_64-appimage'], [/\.deb$/, 'linux-x86_64-deb'], [/\.rpm$/, 'linux-x86_64-rpm']];
const LANGS = ['en', 'es', 'pt', 'fr'];

const fail = (message) => { throw new Error(message); };
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const sha256 = (file) => new Promise((done, broken) => {
  const hash = createHash('sha256');
  createReadStream(file).on('error', broken).on('data', (d) => hash.update(d)).on('end', () => done(hash.digest('hex')));
});
// Whoever asks meanwhile gets the old file or the new one, never half of it.
function put(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.new`, content);
  renameSync(`${file}.new`, file);
}
const percent = (text) => { const n = Number(text); return Number.isInteger(n) && n >= 0 && n <= 100 ? n : fail('--rollout is a whole number from 0 to 100'); };
const manifestFile = (out, channel) => join(out, channel, 'latest.json');

function setRollout(out, channel, share) {
  const file = manifestFile(out, channel);
  if (!existsSync(file)) fail(`nothing is published in ${channel}`);
  const manifest = json(file);
  manifest.ghostdev.rollout = share;
  put(file, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`${channel}: ${manifest.version} is offered to ${share} %`);
}

export async function publish({ from, out, version, channel = updates.channelOf(version), notes, rollout = 100, minimum = null, baseUrl = null, page = null, keys = [], requireSigned = false, date = new Date(), say = console.log }) {
  if (!updates.CHANNELS.includes(channel)) fail('--channel is stable or preview');
  if (channel === 'stable' && updates.channelOf(version) === 'preview') fail(`${version} is a preview: it does not belong in the stable channel`);
  if (minimum && !updates.parseVersion(minimum)) fail('--minimum is not a version');
  for (const url of [baseUrl, page]) if (url && !/^https?:\/\/[^\s]+$/.test(url)) fail(`${url} is not an address`);
  const told = Object.fromEntries(LANGS.filter((lang) => typeof notes[lang] === 'string' && notes[lang].trim()).map((lang) => [lang, notes[lang].trim()]));
  if (!told.en) fail('the notes have no English text');

  const found = {};
  for (const dir of from) {
    for (const name of readdirSync(dir)) {
      const kind = KINDS.find(([pattern]) => pattern.test(name));
      if (!kind) continue;
      if (found[kind[1]]) fail(`two packages of the same kind: ${found[kind[1]]} and ${name}`);
      if (!name.includes(version)) fail(`${name} is not a package of ${version}`);
      found[kind[1]] = join(dir, name);
    }
  }
  if (!Object.keys(found).length) fail(`no package in ${from.join(', ')}`);

  const channels = channel === 'stable' ? ['stable', 'preview'] : ['preview'];
  const due = channels.filter((name) => {
    const file = manifestFile(out, name);
    if (!existsSync(file)) return true;
    const has = json(file).version;
    if (updates.compareVersions(version, has) >= 0) return true;
    if (name === channel) fail(`${name} already has ${has}, which is newer: no installation goes back`);
    return false;
  });

  const folder = join(out, 'releases', version);
  const platforms = {}, files = {}, sums = [], unsigned = [];
  for (const [target, path] of Object.entries(found)) {
    const name = basename(path), to = join(folder, name), sum = await sha256(path);
    const signature = existsSync(`${path}.sig`) ? readFileSync(`${path}.sig`, 'utf8').trim() : '';
    if (signature && keys.length && await minisign.verifyFile(path, signature, keys, version) < 0) fail(`${name}.sig is not a signature of this file as ${version} by a key of publisher.json: every installation would refuse it`);
    if (!signature) unsigned.push(name);
    if (existsSync(to) && await sha256(to) !== sum) fail(`${name} of ${version} is published already and differs`);
    platforms[target] = { url: baseUrl ? `${baseUrl.replace(/\/$/, '')}/releases/${version}/${name}` : `../releases/${version}/${name}`, signature };
    files[target] = { size: statSync(path).size, sha256: sum };
    sums.push(`${sum}  ${name}`);
  }
  if (unsigned.length && requireSigned) fail(`not signed: ${unsigned.join(', ')}`);

  mkdirSync(folder, { recursive: true });
  for (const path of Object.values(found)) {
    const to = join(folder, basename(path));
    for (const [source, target] of [[path, to], [`${path}.sig`, `${to}.sig`]]) if (existsSync(source) && resolve(source) !== resolve(target)) { copyFileSync(source, `${target}.new`); renameSync(`${target}.new`, target); }
  }
  put(join(folder, 'SHA256SUMS'), sums.sort().join('\n') + '\n');
  // The packages are there before anything points at them.
  const manifest = { version, notes: told.en, pub_date: date.toISOString(), platforms, ghostdev: { notes: told, rollout, minimumVersion: minimum, hostProtocol: hostDriver.PROTOCOL, page, files } };
  for (const name of due) put(manifestFile(out, name), JSON.stringify(manifest, null, 2) + '\n');

  say(`${version}: ${Object.keys(found).length} packages in ${folder}, offered in ${due.join(' and ')} to ${rollout} %`);
  if (unsigned.length) say(`NOT SIGNED: ${unsigned.join(', ')}. ghostdev announces this version and refuses to install it.`);
  else if (!keys.length) say('publisher.json has no public key: ghostdev announces this version and refuses to install it.');
  return manifest;
}

async function main() {
  const text = { type: 'string' };
  const { values: v } = parseArgs({ options: { from: { type: 'string', multiple: true }, out: text, version: text, channel: text, notes: text, rollout: text, minimum: text, 'base-url': text, page: text, keys: text, 'require-signed': { type: 'boolean' } } });
  if (!v.out) fail('--out DIR is missing');
  if (!v.from) {
    if (!updates.CHANNELS.includes(v.channel) || v.rollout === undefined) fail('--from DIR is missing (or --channel and --rollout, to change what is published)');
    return setRollout(v.out, v.channel, percent(v.rollout));
  }
  const { facts, problems } = publisherLib.readPublisher(json(v.keys || publisherLib.FILE));
  if (problems.length) fail(problems.join('; '));
  const version = buildVersion(v.version);
  return publish({
    from: v.from, out: v.out, version, channel: v.channel || updates.channelOf(version), notes: json(v.notes || join(ROOT, 'desktop/release-notes.json')), rollout: v.rollout === undefined ? 100 : percent(v.rollout),
    minimum: v.minimum || null, baseUrl: v['base-url'] || null, page: v.page || null, keys: facts.updates.keys, requireSigned: !!v['require-signed']
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
