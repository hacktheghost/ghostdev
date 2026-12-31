#!/usr/bin/env node
// Writes server/build.json, the commit a package is built from, which Settings > About shows.
// Run by the desktop workflow before `cargo tauri build`. Not in git; a checkout asks git itself.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const commit = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
writeFileSync(join(ROOT, 'server/build.json'), JSON.stringify({ commit }) + '\n');
console.log(`server/build.json: ${commit}`);
