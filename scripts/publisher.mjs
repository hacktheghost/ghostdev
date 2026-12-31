#!/usr/bin/env node
// Writes who publishes ghostdev (server/data/publisher.json) into the files that need it
// literally: the Tauri configuration, the PWA manifests, the page's title and description, and
// the blocks between <!-- publisher:NAME --> and <!-- /publisher --> of the documents. The server
// and the interface read the file itself. See docs/publisher.md.
//
//   node scripts/publisher.mjs            write
//   node scripts/publisher.mjs --check    change nothing; exit 1 when something would change
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import publisherLib from '../server/lib/publisher.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { facts, problems } = publisherLib.readPublisher(JSON.parse(readFileSync(publisherLib.FILE, 'utf8')));
if (problems.length) {
  for (const problem of problems) console.error(`publisher.json: ${problem}`);
  process.exit(1);
}

const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const setString = (source, key, value) => {
  const at = new RegExp(`("${key}": )"(?:[^"\\\\]|\\\\.)*"`);
  if (!at.test(source)) throw new Error(`no "${key}" to write`);
  return source.replace(at, (m, start) => start + JSON.stringify(value));
};
const setAll = (source, values) => Object.entries(values).reduce((s, [key, value]) => setString(s, key, value), source);
const replace = (source, pattern, text) => {
  if (!pattern.test(source)) throw new Error(`nothing matches ${pattern}`);
  return source.replace(pattern, () => text);
};

function tauri(source) {
  const conf = JSON.parse(source);
  const { homepage, ...bundle } = conf.bundle;
  conf.bundle = Object.assign(bundle, { publisher: facts.legalName || facts.publisher, copyright: facts.copyright, shortDescription: facts.summary, longDescription: facts.description },
    facts.website ? { homepage: facts.website } : {});
  // Never contacted: ghostdev's server fetches the manifest and the package, and the plugin gets
  // the keys from the application (desktop/shell/src-tauri/src/update.rs). The first key is what
  // `cargo tauri signer` compares with.
  conf.plugins.updater = { pubkey: facts.updates.keys[0] || '', requireSignedVersion: true, endpoints: [], windows: { installMode: 'passive' } };
  return JSON.stringify(conf, null, 2) + '\n';
}

const page = (source) => replace(replace(replace(source, /<title>[^<]*<\/title>/, `<title>${attr(facts.product)}</title>`),
  /<meta name="description" content="[^"]*">/, `<meta name="description" content="${attr(facts.description)}">`),
/<meta name="apple-mobile-web-app-title" content="[^"]*">/, `<meta name="apple-mobile-web-app-title" content="${attr(facts.product)}">`);

const contact = (url, email) => [url && `<${url}>`, email && `<${email}>`].filter(Boolean).join(' or ');
const publisherFacts = () => [
  `- Publisher: ${facts.legalName || facts.publisher}`,
  facts.website && `- Website: <${facts.website}>`,
  (facts.supportUrl || facts.supportEmail) && `- Contact: ${contact(facts.supportUrl, facts.supportEmail)}`
].filter(Boolean).join('\n');
const BLOCKS = {
  security: () => (facts.securityUrl || facts.securityEmail
    ? `Report it privately to ${contact(facts.securityUrl, facts.securityEmail)}.`
    : `**A private contact for security reports has not been published yet.** Until there is one, open an issue${facts.repository ? ` at <${facts.repository}>` : ''} that says only that you have found a security problem and need a private way to send it. Leave the details out: issues are public.`),
  support: () => (facts.supportUrl || facts.supportEmail
    ? `Write to ${contact(facts.supportUrl, facts.supportEmail)}.`
    : `**A support contact has not been published yet.**${facts.repository ? ` The source code is at <${facts.repository}>.` : ''}`),
  conduct: () => (facts.supportEmail || facts.supportUrl
    ? `Reports go to ${contact(facts.supportUrl, facts.supportEmail)}.`
    : '**A private contact for reports has not been published yet.** Until there is one, use "Report content" on the comment, issue or pull request in question, which reaches GitHub, or open an issue that asks for a private way to talk and gives no details.'),
  installers: () => (facts.signed
    ? 'The installers are signed by the publisher.'
    : '**Unsigned preview.** The installers carry no code-signing signature, so Windows may warn before running one and cannot say who made it. Take them only from where the source code is.'),
  terms: () => `${publisherFacts()}\n- Status: ${facts.terms ? `published at <${facts.terms}>` : 'draft, not published'}`,
  privacy: () => `${publisherFacts()}\n- Status: ${facts.privacy ? `published at <${facts.privacy}>` : 'draft, not published'}`
};
const blocks = (source) => source.replace(/(<!-- publisher:(\w+) -->\n)[^]*?(<!-- \/publisher -->)/g, (m, start, name, end) => {
  if (!BLOCKS[name]) throw new Error(`no block "${name}"`);
  return `${start}${BLOCKS[name]()}\n${end}`;
});

const FILES = {
  'desktop/shell/src-tauri/tauri.conf.json': tauri,
  'web/manifest.webmanifest': (s) => setAll(s, { name: facts.product, short_name: facts.product, description: facts.description }),
  'relay/shell/manifest.webmanifest': (s) => setAll(s, { name: facts.product, short_name: facts.product }),
  'web/index.html': page,
  'SECURITY.md': blocks,
  'docs/SUPPORT.md': blocks,
  'CODE_OF_CONDUCT.md': blocks,
  'desktop/README.md': blocks,
  'docs/legal/terms.md': blocks,
  'docs/legal/privacy.md': blocks
};

const check = process.argv.includes('--check');
let stale = 0;
for (const [path, make] of Object.entries(FILES)) {
  const before = readFileSync(join(ROOT, path), 'utf8').replace(/\r\n/g, '\n');
  let after;
  try { after = make(before); } catch (e) { console.error(`${path}: ${e.message}`); process.exit(1); }
  if (after === before) continue;
  stale++;
  console.log(`${check ? 'out of date' : 'written'}: ${path}`);
  if (!check) writeFileSync(join(ROOT, path), after);
}
if (check && stale) { console.error('run: node scripts/publisher.mjs'); process.exit(1); }
