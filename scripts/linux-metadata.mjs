#!/usr/bin/env node
// Writes the AppStream entry of the desktop application (what software centres show) and the
// licence of its packages, from what is said elsewhere: the version and the texts in
// tauri.conf.json, and who publishes it in server/data/publisher.json when that file is there.
//
//   node scripts/linux-metadata.mjs [version]            write
//   node scripts/linux-metadata.mjs [version] --check    change nothing; exit 1 when something would change
//
// The version is the one scripts/desktop-version.mjs finds: that of the tag a build is made for.
//
// The licence is the owner's to decide: until publisher.json has `license` (an SPDX expression)
// it says LicenseRef-undecided, which is valid and grants nothing.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildVersion, linuxVersion } from './desktop-version.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TAURI = 'desktop/shell/src-tauri/';
const METAINFO = TAURI + 'linux/dev.ghostdev.desktop.metainfo.xml';
const LINUX = TAURI + 'tauri.linux.conf.json';
const read = (path) => readFileSync(join(ROOT, path), 'utf8').replace(/\r\n/g, '\n');
const conf = JSON.parse(read(TAURI + 'tauri.conf.json'));
const facts = existsSync(join(ROOT, 'server/data/publisher.json')) ? JSON.parse(read('server/data/publisher.json')) : {};

const version = linuxVersion(buildVersion(process.argv.slice(2).find((a) => !a.startsWith('--'))));
const publisher = facts.legalName || facts.publisher || conf.bundle.publisher;
const repository = facts.repository;
const license = facts.license || 'LicenseRef-undecided';
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// [lang, summary, first paragraph, list]; English comes from tauri.conf.json.
const TEXTS = [
  ['', conf.bundle.shortDescription, conf.bundle.longDescription,
    ['Works with the command-line agents you already use, with your own accounts', 'Shows which agent is waiting for you, and what each one changed', 'Installs an agent for you after showing the exact command']],
  ['es', 'Terminales y agentes de programación en una ventana', 'Ejecuta agentes de programación y shells en paralelo, cada tarea en su propio worktree de git. Las sesiones siguen en marcha al cerrar la ventana.',
    ['Funciona con los agentes de línea de comandos que ya usas, con tus propias cuentas', 'Muestra qué agente te espera y qué cambió cada uno', 'Instala un agente por ti después de mostrar el comando exacto']],
  ['pt', 'Terminais e agentes de programação em uma janela', 'Executa agentes de programação e shells lado a lado, cada tarefa em seu próprio worktree do git. As sessões continuam quando a janela é fechada.',
    ['Funciona com os agentes de linha de comando que você já usa, com suas próprias contas', 'Mostra qual agente espera por você e o que cada um mudou', 'Instala um agente para você depois de mostrar o comando exato']],
  ['fr', 'Terminaux et agents de programmation dans une fenêtre', 'Exécute des agents de programmation et des shells côte à côte, chaque tâche dans son propre worktree git. Les sessions continuent quand la fenêtre est fermée.',
    ['Fonctionne avec les agents en ligne de commande que vous utilisez déjà, avec vos propres comptes', 'Montre quel agent vous attend et ce que chacun a modifié', 'Installe un agent pour vous après avoir montré la commande exacte']]
];
const attr = (lang) => (lang ? ` xml:lang="${lang}"` : '');
const each = (tag, indent, pick) => TEXTS.map((row) => `${indent}<${tag}${attr(row[0])}>${xml(pick(row))}</${tag}>`).join('\n');

// The day a version is first written here is its date; writing it again keeps that day.
const before = existsSync(join(ROOT, METAINFO)) ? read(METAINFO) : '';
const known = new RegExp(`<release version="${version.replace(/\./g, '\\.')}"[^>]* date="([\\d-]+)"`).exec(before);
const date = known ? known[1] : new Date().toISOString().slice(0, 10);

const metainfo = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Written by scripts/linux-metadata.mjs: change that, server/data/publisher.json or tauri.conf.json. -->
<component type="desktop-application">
  <id>${conf.identifier}</id>
  <metadata_license>CC0-1.0</metadata_license>
  <project_license>${xml(license)}</project_license>
  <name>${xml(conf.productName)}</name>
${each('summary', '  ', (r) => r[1])}
  <description>
${each('p', '    ', (r) => r[2])}
    <ul>
${TEXTS[0][3].map((_, i) => each('li', '      ', (r) => r[3][i])).join('\n')}
    </ul>
  </description>
  <developer id="dev.ghostdev">
    <name translate="no">${xml(publisher)}</name>
  </developer>
  <launchable type="desktop-id">${conf.productName}.desktop</launchable>
  <icon type="stock">ghostdev-desktop</icon>
  <categories>
    <category>Development</category>
    <category>IDE</category>
  </categories>
  <url type="homepage">${xml(facts.website || repository)}</url>
  <url type="vcs-browser">${xml(repository)}</url>
  <url type="bugtracker">${xml(repository)}/issues</url>
  <provides>
    <binary>ghostdev-desktop</binary>
    <mediatype>x-scheme-handler/ghostdev</mediatype>
  </provides>
  <supports>
    <control>pointing</control>
    <control>keyboard</control>
    <control>touch</control>
  </supports>
  <requires>
    <display_length compare="ge">390</display_length>
  </requires>
  <content_rating type="oars-1.1"/>
  <!-- <screenshots> is left out on purpose: it needs addresses of published pictures, and there
       are none yet. Software centres show the entry without them. -->
  <releases>
    <release version="${version}" type="${/^0\.|~/.test(version) ? 'development' : 'stable'}" date="${date}"/>
  </releases>
</component>
`;
const linux = read(LINUX).replace(/("license": )"[^"]*"/, (m, start) => start + JSON.stringify(license));

const check = process.argv.includes('--check');
let stale = 0;
for (const [path, after] of [[METAINFO, metainfo], [LINUX, linux]]) {
  if (existsSync(join(ROOT, path)) && read(path) === after) continue;
  stale++;
  console.log(`${check ? 'out of date' : 'written'}: ${path}`);
  if (!check) writeFileSync(join(ROOT, path), after);
}
if (check && stale) { console.error('run: node scripts/linux-metadata.mjs'); process.exit(1); }
