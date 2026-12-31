'use strict';
// The documents of the repository: links that lead somewhere, two READMEs that say the same,
// and release notes that can be written.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { pathToFileURL } = require('url');

const ROOT = P.join(__dirname, '..', '..');
const read = (path) => fs.readFileSync(P.join(ROOT, path), 'utf8').replace(/\r\n/g, '\n');

function documents(dir = '') {
  const skip = new Set(['node_modules', 'target', '.git', '.claude', '.local', 'data', 'fixtures']);
  return fs.readdirSync(P.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) return skip.has(e.name) ? [] : documents(path);
    return e.name.endsWith('.md') ? [path] : [];
  });
}

const withoutCode = (text) => text.replace(/^( *)(```|~~~)[^]*?^\1\2 *$/gm, '').replace(/(`+)(?:(?!\1)[^])*?\1/g, (code) => 'x'.repeat(code.length));
const headings = (text) => [...text.replace(/^( *)(```|~~~)[^]*?^\1\2 *$/gm, '').matchAll(/^#{1,6} +(.*?) *#*$/gm)].map((m) => m[1]);

// The name GitHub gives a heading.
function anchors(text) {
  const seen = new Map();
  const out = new Set([...text.matchAll(/<a (?:id|name)="([^"]+)"/g)].map((m) => m[1]));
  for (const heading of headings(text)) {
    const slug = heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '').toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').trim().replace(/\s/g, '-');
    const n = seen.get(slug) || 0;
    seen.set(slug, n + 1);
    out.add(n ? `${slug}-${n}` : slug);
  }
  return out;
}

function links(text) {
  const plain = withoutCode(text);
  return [
    ...[...plain.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]),
    ...[...plain.matchAll(/^\[[^\]]+\]: +(\S+)/gm)].map((m) => m[1]),
    ...[...plain.matchAll(/<(?:img|a|source)\b[^>]*?\b(?:src|href|srcset)="([^"\s]+)"/g)].map((m) => m[1])
  ];
}

test('every link inside the repository leads to a file and a heading that exist', () => {
  const broken = [];
  const known = new Map();
  let count = 0;
  for (const doc of documents()) {
    for (const link of links(read(doc))) {
      if (/^[a-z][a-z+.-]*:/i.test(link)) continue;
      count++;
      const [path, anchor] = link.split('#');
      const target = path ? P.posix.normalize(P.posix.join(path.startsWith('/') ? '' : P.posix.dirname(doc), decodeURIComponent(path))) : doc;
      if (target.startsWith('..') || !fs.existsSync(P.join(ROOT, target))) { broken.push(`${doc}: ${link}`); continue; }
      if (!anchor || !target.endsWith('.md')) continue;
      if (!known.has(target)) known.set(target, anchors(read(target)));
      if (!known.get(target).has(decodeURIComponent(anchor))) broken.push(`${doc}: ${link} (no such heading)`);
    }
  }
  assert.ok(count > 500, `only ${count} links were found`);
  assert.deepStrictEqual(broken, []);
});

test('every guide can be reached from the index', () => {
  const index = new Set(links(read('docs/README.md')).map((link) => P.posix.join('docs', link.split('#')[0])));
  assert.deepStrictEqual(documents('docs').filter((doc) => doc !== 'docs/README.md' && doc !== 'docs/images/README.md' && !index.has(doc)), []);
});

test('README.es.md has what README.md has', () => {
  const [en, es] = ['README.md', 'README.es.md'].map(read);
  const levels = (text) => [...text.replace(/^```[^]*?^```$/gm, '').matchAll(/^(#+) /gm)].map((m) => m[1].length);
  const commands = (text) => [...text.matchAll(/^```bash\n([^]*?)^```$/gm)].map((m) => m[1].replace(/ +#.*$/gm, ''));
  // Links in the order they come; those to a heading of the page itself and to the other language aside.
  const places = (text) => links(text).filter((link) => !link.startsWith('#') && !/^README(\.es)?\.md$/.test(link));
  const items = (text) => [...text.matchAll(/^(- |\| )/gm)].length;
  assert.deepStrictEqual(levels(es), levels(en), 'sections');
  assert.deepStrictEqual(commands(es), commands(en), 'commands');
  assert.deepStrictEqual(places(es), places(en), 'links and pictures');
  assert.strictEqual(items(es), items(en), 'items of lists and tables');
});

test('no document names a real machine', () => {
  // 10.x and 172.16-31.x are only used by the tests; an example is 192.0.2.x or example.com.
  const found = documents().flatMap((doc) => [...read(doc).matchAll(/\b192\.168\.\d+\.\d+\b|\/home\/dev\b/g)].map((m) => `${doc}: ${m[0]}`));
  assert.deepStrictEqual(found, []);
});

test('the notes of a release', async () => {
  const { section, absolute, notes } = await import(pathToFileURL(P.join(ROOT, 'scripts', 'release-notes.mjs')).href);
  const log = '# Changelog\n\n## [2.1.0] - 2026-01-02\n\nText.\n\n### Added\n\n- One.\n\n## [2.0.0] - 2026-01-01\n\n- Old.\n\n[2.0.0]: https://example.com\n';
  assert.strictEqual(section(log, '2.1.0'), 'Text.\n\n### Added\n\n- One.');
  assert.strictEqual(section(log, '2.0.0'), '- Old.');
  assert.strictEqual(section(log, '2.1'), null);
  assert.strictEqual(absolute('[a](docs/a.md#b) [c](https://example.com/) [d](#e)', 'v1.0.0'),
    '[a](https://github.com/hacktheghost/ghostdev/blob/v1.0.0/docs/a.md#b) [c](https://example.com/) [d](#e)');
  const { version } = JSON.parse(read('server/package.json'));
  assert.match(notes(`v${version}`), /### Added/);
  assert.match(notes('desktop-v0.1.0-preview.99'), /SHA256SUMS/);
  assert.throws(() => notes('v0.0.1'), /server\/package\.json says/);
  assert.throws(() => notes('something'), /a tag is/);
});

test('the server is tested on Windows with the Node of the desktop application', () => {
  const version = (file) => /NODE_VERSION: ([\d.]+)/.exec(read(`.github/workflows/${file}`))[1];
  assert.strictEqual(version('server-tests-windows.yml'), version('desktop.yml'));
});
