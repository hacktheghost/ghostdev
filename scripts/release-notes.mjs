#!/usr/bin/env node
// Writes the text of a GitHub release from CHANGELOG.md. Used by .github/workflows/release.yml.
//
//   node scripts/release-notes.mjs v3.0.0
//   node scripts/release-notes.mjs desktop-v0.1.0-preview.30
//
// A server release gets the section of its version; the tag has to be the version of
// server/package.json. A desktop release gets what to download and how to check it, and a link:
// its server is the one of the same commit, whose section says what is new.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8').replace(/\r\n/g, '\n');
const REPO = JSON.parse(read('server/data/publisher.json')).repository;
// The most a release may hold is 125,000 characters.
const LIMIT = 120000;

export function section(changelog, version) {
  const start = changelog.search(new RegExp(`^## \\[${version.replace(/[.+]/g, '\\$&')}\\]`, 'm'));
  if (start < 0) return null;
  const rest = changelog.slice(start);
  const end = rest.slice(3).search(/^## /m);
  const text = (end < 0 ? rest : rest.slice(0, end + 3)).replace(/^## .*\n+/, '');
  return text.replace(/^\[[^\]]+\]: .*$/gm, '').trim();
}

// A link that works in the repository leads nowhere from a release.
export const absolute = (text, tag) => text.replace(/\]\((?!https?:|mailto:|#)([^)]+)\)/g, (m, path) => `](${REPO}/blob/${tag}/${path})`);

export function notes(tag) {
  const changelog = read('CHANGELOG.md');
  const product = JSON.parse(read('server/package.json')).version;
  if (/^v\d/.test(tag)) {
    const version = tag.slice(1);
    if (version.replace(/-.*/, '') !== product) throw new Error(`${tag}: server/package.json says ${product}`);
    const text = section(changelog, version) || section(changelog, product);
    if (!text) throw new Error(`CHANGELOG.md has no section [${version}]`);
    const head = `Install or upgrade on Linux: [quick start](${REPO}/blob/${tag}/README.md#quick-start). Docker builds from the same source.\n\n`;
    const all = head + absolute(text, tag);
    return all.length <= LIMIT ? all : `${all.slice(0, all.lastIndexOf('\n', LIMIT))}\n\nThe rest is in the [changelog](${REPO}/blob/${tag}/CHANGELOG.md).`;
  }
  if (/^desktop-v\d/.test(tag)) {
    const signed = JSON.parse(read('server/data/publisher.json')).signed;
    return `The desktop application for Windows and Linux, with the ghostdev ${product} server inside.
${signed ? '' : `
> [!WARNING]
> **Unsigned${tag.includes('-preview') ? ' preview' : ''}.** The installers carry no code-signing signature, so Windows warns before it runs one and cannot say who made it: [what to expect](${REPO}/blob/${tag}/desktop/README.md#what-windows-says-about-an-unsigned-installer). Take them only from this page.
`}
| System | File |
|---|---|
| Windows 10 and 11, x64 | \`_x64-setup.exe\` |
| Debian 12, Ubuntu 22.04 or newer | \`.deb\` |
| Fedora and others with RPM | \`.rpm\` |
| Other Linux, x86-64 with glibc 2.35 or newer | \`.AppImage\` |

Check the download against \`SHA256SUMS\` below. Windows: \`Get-FileHash .\\<file>\`. Linux: \`sha256sum --check --ignore-missing SHA256SUMS\`. It shows that the file is complete and the one published here; it does not say who made it.

- [What is new](${REPO}/blob/${tag}/CHANGELOG.md)
- [What works and what has not been tried](${REPO}/blob/${tag}/docs/status.md)
- [Report a problem](${REPO}/issues/new/choose)`;
  }
  throw new Error(`${tag}: a tag is v<version> or desktop-v<version>`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(notes(process.argv[2] || '')); } catch (e) { console.error(`release-notes: ${e.message}`); process.exit(1); }
}
