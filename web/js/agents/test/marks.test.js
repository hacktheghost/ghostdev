import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { LETTERS, MARKS } from '../../ui/service-mark.js';
import { MARKS as AGENT_MARKS } from '../model.js';

const web = new URL('../../../', import.meta.url);
const { BUILTINS } = createRequire(import.meta.url)('../../../../server/lib/agents.js');

test('every mark has its file, and the file is a picture that loads nothing and runs nothing', () => {
  for (const [id, mark] of Object.entries(MARKS)) {
    const svg = readFileSync(new URL(`brand/services/${mark.file}.svg`, web), 'utf8');
    assert.match(svg, /<svg[\s>]/, id);
    assert.doesNotMatch(svg, /<script|<foreignObject|\son\w+=|href="(?!#|data:image\/)/i, id);
    for (const where of ['bar', 'card']) assert.equal(mark[where].length, 2, `${id} ${where}`);
  }
});

test('every built-in agent has a mark, the same in every view, or letters on purpose', () => {
  const lettersOnPurpose = ['shell'];
  for (const { id } of BUILTINS) {
    const agent = AGENT_MARKS[id];
    assert.ok(agent?.letters, `${id} has no letters in agents/model.js`);
    if (lettersOnPurpose.includes(id)) { assert.equal(agent.img, undefined, id); continue; }
    assert.ok(MARKS[id], `${id} has no mark`);
    assert.equal(agent.img, `brand/services/${MARKS[id].file}.svg`, id);
    assert.equal(agent.letters, LETTERS[id], id);
  }
});
