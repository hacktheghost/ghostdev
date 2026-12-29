'use strict';
// SEC-03: a file of a repository, one megabyte at most, must not hold the server's only thread.
// Each of these inputs used to take minutes: a long run of blanks (or commas, or brackets)
// inside one line made a regular expression of the harness module take quadratic time.
const test = require('node:test');
const assert = require('node:assert');
const frontmatter = require('../modules/harness/frontmatter');
const secrets = require('../modules/harness/secrets');
const validate = require('../modules/harness/validate');
const { titleOf } = require('../modules/harness/inventory');
const { MAX_DOC } = require('../modules/harness/files');

const BUDGET_MS = 1500; // linear work on 1 MiB takes a few milliseconds
const N = MAX_DOC - 64;
const long = (unit) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
const timed = (what, work) => {
  const started = process.hrtime.bigint();
  const result = work();
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  if (process.env.GD_TIMES && ms > 150) console.log(`${what}: ${Math.round(ms)} ms`);
  assert.ok(ms < BUDGET_MS, `${what} took ${Math.round(ms)} ms`);
  return result;
};

const LINES = {
  blanks: `x${long(' ')}y`,
  tabs: `x${long('\t')}y`,
  'indented blanks': `  ${long(' ')}`,
  'bearer and blanks': `Bearer${long(' ')}!`,
  'header and blanks': `Authorization${long(' ')}:${long(' ').slice(0, 1000)}!`,
  'env key and blanks': `  API_TOKEN${long(' ')}x`,
  'capital letters': long('A'),
  'assignments': long('A_TOKEN=x '),
  'words and blanks': long('a  \t '),
  commas: long(','),
  brackets: long('['),
  braces: long('{,')
};

test('masking secrets takes linear time on a megabyte line', () => {
  for (const [name, line] of Object.entries(LINES)) {
    timed(`maskString on ${name}`, () => secrets.maskString(line));
    timed(`maskDocument on ${name}`, () => secrets.maskDocument(`{"a": "${line.replace(/[\\"\t]/g, ' ')}"`, true));
  }
  // The bounded patterns still find what they are for.
  const token = 'abcdefghij0123456789';
  for (const text of [`Authorization: Bearer ${token}`, `X-Api-Key:   ${token}`, `env:\n  MY_TOKEN:  "${token}"`, `curl -H "token \t ${token}"`]) {
    assert.ok(!secrets.maskString(text).includes(token), text);
  }
});

test('frontmatter, titles and rule globs take linear time on a megabyte line', () => {
  for (const [name, line] of Object.entries(LINES)) {
    timed(`frontmatter key on ${name}`, () => frontmatter.parse(`---\n${line}\n---\nbody\n`));
    timed(`frontmatter value on ${name}`, () => frontmatter.parse(`---\nname: ${line}\n---\nbody\n`));
    timed(`title heading on ${name}`, () => titleOf(`# a${line}b c\n`));
    timed(`title line on ${name}`, () => titleOf(`a${line}b c\n`));
    timed(`rule on ${name}`, () => validate.check('rule', `---\npaths: ${line}\n---\nbody\n`));
    timed(`skill on ${name}`, () => validate.check('skill', `---\nname: a\ndescription: ${line}\n---\n# t${line}\n`, { name: 'a' }));
    timed(`memory on ${name}`, () => validate.check('memory', `${line}\n@docs/${line}\n`));
  }
});

test('the rewritten readers read what the expressions read', () => {
  assert.deepStrictEqual(frontmatter.keyLine('name :  value  '), ['name :  value  ', 'name', 'value']);
  assert.deepStrictEqual(frontmatter.keyLine('"a: b":x'), null);
  assert.deepStrictEqual(frontmatter.keyLine('"a: b" : x').slice(1), ['"a: b"', 'x']);
  assert.deepStrictEqual(frontmatter.keyLine('key:').slice(1), ['key', undefined]);
  assert.strictEqual(frontmatter.keyLine('a:b'), null);
  assert.strictEqual(frontmatter.keyLine('- item'), null);
  assert.strictEqual(titleOf('\n## Title here ##  \ntext'), 'Title here');
  assert.strictEqual(titleOf('  first line  \n# later'), 'later');
  assert.strictEqual(titleOf('  first line  \nmore'), 'first line');
  assert.deepStrictEqual(validate.globs('src/**/*.{ts,tsx}, docs/*.md ,, a{b,c}d'), ['src/**/*.{ts,tsx}', 'docs/*.md', 'a{b,c}d']);
});
