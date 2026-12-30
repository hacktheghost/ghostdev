'use strict';
// The parts of artifacts that need no server: Markdown, the .zip and the policies of the pages.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { execFileSync } = require('child_process');
const { render } = require('../modules/artifacts/markdown');
const { zip, crc32 } = require('../modules/artifacts/zip');
const page = require('../modules/artifacts/page');

test('Markdown: the usual pieces', () => {
  assert.strictEqual(render('# Title #\n\nSome *one* and **two _three_** `a<b`.  \nnext'),
    '<h1 id="title">Title</h1>\n<p>Some <em>one</em> and <strong>two <em>three</em></strong> <code>a&lt;b</code>.<br>\nnext</p>');
  assert.strictEqual(render('***both*** *a **b** c* snake_case_name 2 * 3 * 4 ~~old~~'),
    '<p><strong><em>both</em></strong> <em>a <strong>b</strong> c</em> snake_case_name 2 * 3 * 4 <del>old</del></p>');
  assert.strictEqual(render('- a\n- b\n  - c\n- [x] d'), '<ul><li>a</li>\n<li>b\n<ul><li>c</li></ul></li>\n<li class="task"><input type="checkbox" disabled checked> d</li></ul>');
  assert.strictEqual(render('3. a\n4. b'), '<ol start="3"><li>a</li>\n<li>b</li></ol>');
  assert.strictEqual(render('```js\nlet a = "<b>";\n```\n> quoted\n\n---'), '<pre><code>let a = &quot;&lt;b&gt;&quot;;</code></pre>\n<blockquote><p>quoted</p></blockquote>\n<hr>');
  assert.match(render('| a | b |\n|---|--:|\n| 1 | `x|y` |'), /<thead><tr><th>a<\/th><th class="right">b<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td class="right"><code>x\|y<\/code><\/td>/);
  assert.match(render('# A\n# A'), /id="a".*\n.*id="a-1"/);
  assert.match(render('[site](https://a.example/x_y) https://b.example/q?a=1&b=2.'), /<a href="https:\/\/a\.example\/x_y" target="_blank" rel="noopener noreferrer">site<\/a> <a href="https:\/\/b\.example\/q\?a=1&amp;b=2"[^>]*>https:\/\/b\.example\/q\?a=1&amp;b=2<\/a>\./);
});

test('Markdown: nothing the agent wrote becomes markup', () => {
  const hostile = [
    '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '[a](javascript:alert(1))', '[a](JaVaScRiPt:alert(1))', '[a](data:text/html,<script>1</script>)', '![a](x" onerror="alert(1))',
    '![x](data:image/svg+xml;base64,PHN2Zz4=)', '[a](https://x" onmouseover="alert(1))', '[<b>](https://x.example/"><script>)', '# <script>x</script>', '| <script> | b |\n|---|---|\n| <img src=x> | "onload="x" |',
    '```"><script>\n</code></pre><script>\n```', '`</code><script>`', '- <script>\n> <script>', '    <script>', '[a]( vbscript:x)', '\\<script>', '**<svg onload=x>**', '[x](//evil.example)', '[x](/api/sessions)', 'https://x.example/"onclick="x'
  ];
  for (const text of hostile) {
    // Every tag is one this renderer writes, with the attributes it writes.
    const rest = render(text).replace(/<\/?(?:p|h[1-6]|em|strong|del|code|pre|ul|ol|li|blockquote|table|thead|tbody|tr|th|td|div|hr|br)(?: (?:id|class|start)="[^"<>]*")*>/g, '')
      .replace(/<a href="(?:https?:\/\/|#)[^"<>]*"(?: target="_blank" rel="noopener noreferrer")?>|<\/a>/g, '');
    assert.doesNotMatch(rest, /[<>]/, `${text} -> ${render(text)}`);
  }
});

test('Markdown: no text takes long, however it is made', () => {
  const lines = { stars: '*a '.repeat(3e5), brackets: '['.repeat(1e6), links: '[a]('.repeat(2.5e5), ticks: '` `` '.repeat(2e5), spaces: `${' '.repeat(1e6)}x-`, table: `a|b\n${' '.repeat(5e5)}|-${' '.repeat(5e5)}x`,
    fence: `\`\`\`${' '.repeat(1e6)}\``, quotes: '>'.repeat(1e6), items: '- '.repeat(5e5), code: `\` ${'a'.repeat(1e6)}\``, nested: Array.from({ length: 1400 }, (_, i) => `${' '.repeat(i)}- x`).join('\n'), hashes: `# ${' #'.repeat(5e5)}x`, doubles: '**a *b '.repeat(1.4e5) };
  for (const [name, text] of Object.entries(lines)) {
    const start = Date.now();
    render(text);
    assert.ok(Date.now() - start < 3000, `${name}: ${Date.now() - start} ms`);
  }
});

test('the .zip opens with another program', () => {
  assert.strictEqual(crc32(Buffer.from('123456789')), 0xcbf43926);
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdzip-'));
  try {
    fs.writeFileSync(P.join(dir, 'a.zip'), zip([{ name: 'index.html', data: Buffer.from('<p>') }, { name: 'img/ñ.txt', data: Buffer.alloc(0) }]));
    let out;
    try { out = execFileSync('python3', ['-I', '-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip(), ascii(z.namelist()), z.read("index.html"))', P.join(dir, 'a.zip')], { encoding: 'utf8' }); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    assert.strictEqual(out.trim(), "None ['index.html', 'img/\\xf1.txt'] b'<p>'");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('every page is in an origin apart, and only HTML runs scripts', () => {
  for (const csp of [page.CSP_HTML, page.CSP_PAGE, page.CSP_FILE]) {
    assert.match(csp, /^sandbox[ ;]/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
    assert.doesNotMatch(csp, /allow-same-origin|allow-top-navigation|allow-forms|https?:|\*/);
  }
  assert.match(page.CSP_HTML, /connect-src 'none'/);
  for (const csp of [page.CSP_PAGE, page.CSP_FILE]) assert.doesNotMatch(csp, /allow-scripts|script-src/);
});
