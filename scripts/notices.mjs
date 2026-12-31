#!/usr/bin/env node
// Writes the third-party notices that ship with ghostdev:
//   server/data/NOTICES.txt   everything, for people: ghostdev's own licence, the components, the texts
//   server/data/notices.json  the list, for Settings > About
//
//   . ~/.cargo/env && node scripts/notices.mjs
//
// Run it after a change of desktop/Cargo.lock, of the Node version of the desktop workflow, or
// of anything in desktop/notices/components.json; server/test/about.test.js fails until then.
//
// Crates come from `cargo metadata --offline --locked` for the two targets that are built, and
// only what ends up in a program: no build scripts' or tests' dependencies. Their texts are the
// licence files inside each package in cargo's own folder, so nothing is downloaded; a machine
// that never built for a target runs `cargo fetch --locked` once. The result is committed, and
// a build does not run this.
//
//   node scripts/notices.mjs --add rfd@0.18.0,...
//
// is for where cargo must not run: the crates of the last list that are still in Cargo.lock, and
// the ones named, which whoever runs it has found to end up in a program. It prints the rest of
// what Cargo.lock has and the list does not, to be looked at.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = ['x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu'];
const LICENSE_FILE = /^(licen[sc]e|copying|copyright|notice|unlicense)/i;
const read = (path) => readFileSync(join(ROOT, path), 'utf8').replace(/\r\n?/g, '\n');

// ---- the crates ----

function fromCargo() {
  const found = new Map();
  for (const target of TARGETS) {
    const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--offline', '--filter-platform', target],
      { cwd: join(ROOT, 'desktop'), encoding: 'utf8', maxBuffer: 1 << 28 }));
    const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
    const packages = new Map(meta.packages.map((p) => [p.id, p]));
    const seen = new Set();
    const visit = (id) => {
      if (seen.has(id)) return;
      seen.add(id);
      for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some((k) => k.kind === null)) visit(dep.pkg);
    };
    meta.workspace_members.forEach(visit);
    for (const id of seen) if (packages.get(id).source) found.set(id, packages.get(id));
  }
  return [...found.values()].map((p) => ({ name: p.name, version: p.version, license: p.license, dir: dirname(p.manifest_path) }));
}

function withoutCargo(added) {
  const locked = [...read('desktop/Cargo.lock').matchAll(/^name = "(.+)"\nversion = "(.+)"\nsource = /gm)].map((m) => `${m[1]}@${m[2]}`);
  for (const id of added) if (!locked.includes(id)) throw new Error(`${id} is not in desktop/Cargo.lock`);
  const before = JSON.parse(read('server/data/notices.json')).components.filter((c) => c.group === 'rust').map((c) => `${c.name}@${c.version}`);
  const listed = new Set([...before.filter((id) => locked.includes(id)), ...added]);
  console.log(`gone: ${before.filter((id) => !listed.has(id)).join(', ') || 'none'}`);
  console.log(`in Cargo.lock and not listed (other systems, build tools): ${locked.filter((id) => !listed.has(id)).join(', ') || 'none'}\n`);
  const sources = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'registry', 'src');
  return [...listed].map((id) => {
    const [name, version] = id.split('@');
    const dir = readdirSync(sources).map((d) => join(sources, d, `${name}-${version}`)).find((d) => existsSync(d));
    if (!dir) throw new Error(`${id} is not in ${sources}`);
    const license = /^license = "(.*)"$/m.exec(readFileSync(join(dir, 'Cargo.toml'), 'utf8'));
    return { name, version, license: license && license[1], dir };
  });
}

function crates() {
  const add = process.argv.indexOf('--add');
  return (add < 0 ? fromCargo() : withoutCargo((process.argv[add + 1] || '').split(',').filter(Boolean))).map(({ dir, ...p }) => {
    const files = readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && LICENSE_FILE.test(f.name)).map((f) => f.name).sort();
    return {
      group: 'rust', name: p.name, version: p.version, license: p.license || null, url: `https://crates.io/crates/${p.name}/${p.version}`,
      note: files.length ? null : 'The package has no licence file; the licence is the one it declares.',
      sources: files.map((f) => readFileSync(join(dir, f), 'utf8').replace(/\r\n?/g, '\n'))
    };
  }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
}

// ---- both files ----

const listed = JSON.parse(read('desktop/notices/components.json')).components.map(({ text, ...c }) => ({ note: null, ...c, sources: text ? [read(text)] : [] }));
const texts = []; // { id, text, of }
const byText = new Map();
const components = [...listed, ...crates()].map(({ sources, ...c }) => {
  const ids = sources.map((source) => {
    const text = source.replace(/[ \t]+$/gm, '').trim();
    const key = text.replace(/\s+/g, ' ');
    if (!byText.has(key)) { byText.set(key, { id: texts.length + 1, text, of: [] }); texts.push(byText.get(key)); }
    byText.get(key).of.push(c.version ? `${c.name} ${c.version}` : c.name);
    return byText.get(key).id;
  });
  return { ...c, texts: [...new Set(ids)] };
});

const GROUPS = { runtime: 'Programs shipped with ghostdev', interface: 'In the interface', rust: 'Rust crates of the desktop application' };
const line = (c) => `- ${c.name}${c.version ? ' ' + c.version : ''}: ${c.license || 'licence not established'}${c.texts.length ? ` (text ${c.texts.join(', ')})` : ''}${c.url ? `\n  ${c.url}` : ''}${c.note ? `\n  ${c.note}` : ''}`;
const out = [
  'This file is made by scripts/notices.mjs. Do not edit it.\n',
  'ghostdev is distributed under this licence:\n', read('LICENSE').trim(), '',
  'It contains or comes with the work of others, listed here with the licence each one declares.',
  'The numbers lead to the texts below. Source code of every Rust crate is at the address given.',
  ...Object.entries(GROUPS).map(([group, title]) => `\n${title}\n${'-'.repeat(title.length)}\n\n${components.filter((c) => c.group === group).map(line).join('\n')}`),
  ...texts.map((t) => `\n${'='.repeat(30)} [${t.id}] ${'='.repeat(30)}\n\nFor: ${t.of.join(', ')}\n\n${t.text}`)
].join('\n') + '\n';

const lock = createHash('sha256').update(read('desktop/Cargo.lock')).digest('hex');
const listing = createHash('sha256').update(read('desktop/notices/components.json')).digest('hex');
writeFileSync(join(ROOT, 'server/data/NOTICES.txt'), out);
writeFileSync(join(ROOT, 'server/data/notices.json'), JSON.stringify({ madeFrom: { cargoLock: lock, components: listing }, components }, null, 1) + '\n');
const open = components.filter((c) => !c.license);
console.log(`${components.length} components (${components.filter((c) => c.group === 'rust').length} crates), ${texts.length} texts, ${Math.round(out.length / 1024)} KB`);
console.log(`without a licence file: ${components.filter((c) => c.group === 'rust' && !c.texts.length).map((c) => `${c.name} ${c.version}`).join(', ') || 'none'}`);
console.log(`licence not established: ${open.map((c) => c.name).join('; ') || 'none'}`);
