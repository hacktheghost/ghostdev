'use strict';
// The Windows installer's texts (desktop/shell/src-tauri/installer): the compiler that would find
// a missing one runs on CI only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');

const DIR = P.join(__dirname, '..', '..', 'desktop', 'shell', 'src-tauri', 'installer');
const read = (name) => fs.readFileSync(P.join(DIR, name), 'utf8');

test('every text the pages use is there in the four languages', () => {
  const used = new Set([...`${read('pages.nsh')}${read('installer.nsi')}${read('ui.nsh')}`.matchAll(/\$\((gd_\w+)\)/g)].map((m) => m[1]));
  const files = fs.readdirSync(P.join(DIR, 'lang'));
  assert.strictEqual(files.length, 4);
  const english = [...read('lang/English.nsh').matchAll(/^LangString (\w+) /gm)].map((m) => m[1]);
  for (const file of files) {
    const texts = Object.fromEntries([...read(`lang/${file}`).matchAll(/^LangString (\w+) \$\{LANG_\w+\} "(.*)"$/gm)].map((m) => [m[1], m[2]]));
    assert.deepStrictEqual(Object.keys(texts), english, file);
    for (const name of used) assert.ok(texts[name], `${file}: ${name}`);
    // What an NSIS string holds is 1023 characters, and a quote would end it.
    for (const [name, text] of Object.entries(texts)) assert.ok(text.length < 1000 && !text.includes('"'), `${file}: ${name}`);
  }
  for (const name of english.filter((n) => n.startsWith('gd_'))) assert.ok(used.has(name), `${name} is not used`);
});

test('a command the installer gives to PowerShell fits in a string of NSIS', () => {
  for (const [, command] of read('hooks.nsh').matchAll(/!insertmacro GHOSTDEV_PS "(.*)"$/gm)) assert.ok(command.length < 850, String(command.length));
  assert.match(read('handover.ps1'), /^[\x00-\x7f]*$/, 'Windows PowerShell reads other characters its own way');
});
