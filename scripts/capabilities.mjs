#!/usr/bin/env node
// Writes what is made from server/data/capabilities.json: the help inside bin/ghostdev, the skill and
// the index file next to it, and the table of docs/agent-cli.md.
//
//   node scripts/capabilities.mjs           write them
//   node scripts/capabilities.mjs --check   say which are out of date (exit status 1)
//   node scripts/capabilities.mjs --size    how much each kind of session reads at its start
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const c = createRequire(import.meta.url)(join(root, 'server/lib/capabilities.js'));
const read = (file) => { try { return readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n'); } catch { return ''; } };
const quoted = (text) => '`' + text.replace(/[\\`]/g, '\\$&').replace(/\$\{/g, '\\${') + '`';
const between = (text, from, to, inside) => {
  const a = text.indexOf(from), b = text.indexOf(to);
  if (a < 0 || b < a) throw new Error(`no "${from}" ... "${to}"`);
  return text.slice(0, a + from.length) + inside + text.slice(b);
};
export const outputs = () => ({
  'bin/ghostdev': between(read('bin/ghostdev'), '// <capabilities> made by scripts/capabilities.mjs from server/data/capabilities.json: change it there\n', '// </capabilities>',
    `const INDEX = ${quoted(c.index())};\nconst TOPICS = {\n${c.CATALOGUE.topics.map((t) => `${t.id}: { title: ${JSON.stringify(t.title.en)}, commands: ${quoted(c.commandsText(t))}, guide: ${quoted(t.guide)} }`).join(',\n')}\n};\n`),
  'agent-skill/ghostdev/SKILL.md': c.skill(),
  'agent-skill/ghostdev/AGENTS.md': `${c.index()}\n`,
  'docs/agent-cli.md': between(read('docs/agent-cli.md'), '<!-- capabilities: made by scripts/capabilities.mjs -->\n', '<!-- /capabilities -->', `${c.table()}\n`)
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const made = outputs();
  if (process.argv.includes('--size')) {
    const size = (text) => `${text.length} characters, about ${Math.round(text.length / 4)} tokens`;
    const tools = (when) => JSON.stringify(c.tools.filter((t) => !t.when || when.includes(t.when)).map((t) => c.toolView(t, [])));
    const names = (when) => c.tools.filter((t) => !t.when || when.includes(t.when)).map((t) => `mcp__ghostdev__${t.name}`).join('\n');
    console.log(`index:                       ${size(c.index())}`);
    console.log(`skill description:           ${size(/^description: (.*)$/m.exec(c.skill())[1])}`);
    console.log(`skill, when it is opened:    ${size(c.skill())}`);
    console.log(`tool names only:             ${size(names([]))}`);
    console.log(`tools with their schemas:    ${size(tools([]))}`);
    console.log(`  in a crew mission:         ${size(tools(['mission']))}`);
  } else {
    let stale = 0;
    for (const [file, text] of Object.entries(made)) {
      if (read(file) === text) continue;
      stale += 1;
      if (process.argv.includes('--check')) console.error(`out of date: ${file} (run node scripts/capabilities.mjs)`);
      else { writeFileSync(join(root, file), text); console.log(`wrote ${file}`); }
    }
    if (process.argv.includes('--check')) process.exitCode = stale ? 1 : 0;
  }
}
