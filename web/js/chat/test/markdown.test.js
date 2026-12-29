// The safe markdown subset: what becomes structure, and what must stay text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, parseInline, safeUrl } from '../markdown.js';

const text = (nodes) => nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.text : text(n.children))).join('');

test('inline: bold, italic, code and links', () => {
  assert.deepEqual(parseInline('I will read `app.js` **first**, *then* test.'), [
    { t: 'text', text: 'I will read ' }, { t: 'code', text: 'app.js' }, { t: 'text', text: ' ' },
    { t: 'bold', children: [{ t: 'text', text: 'first' }] }, { t: 'text', text: ', ' }, { t: 'em', children: [{ t: 'text', text: 'then' }] }, { t: 'text', text: ' test.' },
  ]);
  assert.deepEqual(parseInline('see [the docs](https://example.com/a?b=1) and https://x.test/y.'), [
    { t: 'text', text: 'see ' }, { t: 'link', url: 'https://example.com/a?b=1', children: [{ t: 'text', text: 'the docs' }] }, { t: 'text', text: ' and ' },
    { t: 'link', url: 'https://x.test/y.', children: [{ t: 'text', text: 'https://x.test/y.' }] },
  ]);
  assert.deepEqual(parseInline('snake_case_name and 2 * 3 * 4'), [{ t: 'text', text: 'snake_case_name and 2 * 3 * 4' }]);
  assert.deepEqual(parseInline('``a ` b``'), [{ t: 'code', text: 'a ` b' }]);
  assert.deepEqual(parseInline('**unclosed and `code'), [{ t: 'text', text: '**unclosed and `code' }]);
});

test('only http and https become links; an image becomes a link, never a request', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', '//evil.test', 'vbscript:x', ' https://a.test']) assert.equal(safeUrl(url), null, url);
  assert.equal(safeUrl('https://a.test/x'), 'https://a.test/x');
  assert.deepEqual(parseInline('[click](javascript:alert(1))'), [{ t: 'text', text: '[click](javascript:alert(1))' }]);
  const image = parseInline('![logo](https://a.test/logo.png)');
  assert.deepEqual(image.map((n) => n.t), ['link']);
  assert.equal(image[0].url, 'https://a.test/logo.png');
});

test('raw HTML is text', () => {
  const blocks = parse('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)> and <a href="javascript:x">y</a>');
  assert.deepEqual(blocks.map((b) => b.t), ['p', 'p']);
  assert.equal(text(blocks[0].lines[0]), '<script>alert(1)</script>');
  assert.ok(blocks.every((b) => b.lines.flat().every((n) => n.t === 'text')));
});

test('blocks: paragraphs, headings, rules, quotes and code fences', () => {
  const blocks = parse('# Title\n\nFirst line\nsecond line\n\n---\n\n> quoted **text**\n> more\n\n```js\nconst a = 1;\n\n<b>not html</b>\n```\nafter');
  assert.deepEqual(blocks.map((b) => b.t), ['heading', 'p', 'rule', 'quote', 'code', 'p']);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].lines.length, 2);
  assert.equal(blocks[3].children[0].t, 'p');
  assert.deepEqual([blocks[4].lang, blocks[4].text], ['js', 'const a = 1;\n\n<b>not html</b>']);
});

test('a fence left open by a reply cut short still ends', () => {
  const blocks = parse('text\n```\nnpm test\nmore');
  assert.deepEqual(blocks.map((b) => b.t), ['p', 'code']);
  assert.equal(blocks[1].text, 'npm test\nmore');
});

test('lists, ordered and not, two levels deep', () => {
  const blocks = parse('Steps:\n1. Export `greet`\n2. Update the test\n   - the import\n   - the name\n3. Run\n\n- a\n- b');
  assert.deepEqual(blocks.map((b) => b.t), ['p', 'list', 'list']);
  assert.deepEqual([blocks[1].ordered, blocks[1].items.length, blocks[2].ordered, blocks[2].items.length], [true, 3, false, 2]);
  assert.deepEqual(blocks[1].items[1].sub.items.map((i) => text(i.children)), ['the import', 'the name']);
  assert.equal(text(blocks[1].items[0].children), 'Export greet');
  assert.equal(parse('5. five\n6. six')[0].start, 5);
});

test('tables', () => {
  const [table, after] = parse('| File | Lines |\n|---|---:|\n| `a.js` | 12 |\n| b.js | 3 |\n\nend');
  assert.equal(table.t, 'table');
  assert.deepEqual(table.head.map(text), ['File', 'Lines']);
  assert.deepEqual(table.rows.map((r) => r.map(text)), [['a.js', '12'], ['b.js', '3']]);
  assert.equal(after.t, 'p');
  assert.equal(parse('| not | a table |')[0].t, 'p');
});

test('nothing is lost: every character of plain prose comes back', () => {
  const source = 'A line with [brackets], under_scores, a * star, a ` tick and h letters http.';
  assert.equal(text(parse(source)[0].lines[0]), source);
});
