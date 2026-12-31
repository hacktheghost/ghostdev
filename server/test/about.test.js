'use strict';
// Settings, About: who publishes ghostdev (lib/publisher.js), what the routes of lib/about.js
// say, and that the files made from the publisher and from the crates are up to date.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { execFileSync } = require('child_process');
const { FILE, readPublisher } = require('../lib/publisher');
const { parseChangelog, noticeText } = require('../lib/about');
const { RULES } = require('../lib/access');
const auth = require('../lib/auth');
const { createHarness } = require('./helpers/server-harness');

const ROOT = P.join(__dirname, '..', '..');
const read = (path) => fs.readFileSync(P.join(ROOT, path), 'utf8').replace(/\r\n/g, '\n');
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const RAW = JSON.parse(fs.readFileSync(FILE, 'utf8'));

test('the publisher file is valid, and every file made from it is up to date', () => {
  assert.deepStrictEqual(readPublisher(RAW).problems, []);
  execFileSync(process.execPath, [P.join(ROOT, 'scripts', 'publisher.mjs'), '--check'], { stdio: 'pipe' });
  const conf = JSON.parse(read('desktop/shell/src-tauri/tauri.conf.json'));
  assert.strictEqual(conf.bundle.publisher, RAW.legalName || RAW.publisher);
  assert.ok(conf.bundle.copyright.includes(conf.bundle.publisher));
});

test('a fact that is missing or wrong is null, and a document shows only once it is published', () => {
  const base = { ...RAW, website: null, supportUrl: null, supportEmail: null, legalName: null, terms: { published: false, url: 'https://example.com/terms' } };
  const plain = readPublisher(base);
  assert.deepStrictEqual([plain.problems, plain.facts.website, plain.facts.terms, plain.facts.copyright], [[], null, null, `© ${RAW.copyrightYear} ${RAW.publisher}`]);
  const full = readPublisher({ ...base, legalName: 'Example Name', website: 'https://example.com/', supportEmail: 'help@example.com', terms: { published: true, url: 'https://example.com/terms' } });
  assert.deepStrictEqual([full.problems, full.facts.copyright, full.facts.terms], [[], `© ${RAW.copyrightYear} Example Name`, 'https://example.com/terms']);
  const bad = readPublisher({ ...base, website: 'http://example.com', supportUrl: 'javascript:alert(1)', supportEmail: 'nobody', privacy: { published: true, url: null }, webiste: 'x' });
  assert.deepStrictEqual([bad.facts.website, bad.facts.supportUrl, bad.facts.supportEmail, bad.facts.privacy], [null, null, null, null]);
  assert.strictEqual(bad.problems.length, 5, bad.problems.join('; '));
  assert.strictEqual(readPublisher(null).facts.publisher, 'ghostdev');
  // Signed only when it says so.
  assert.deepStrictEqual([undefined, false, true, 'yes'].map((signed) => { const r = readPublisher({ ...base, signed }); return [r.facts.signed, r.problems.length]; }), [[false, 0], [false, 0], [true, 0], [false, 1]]);
});

test('the notices are those of this Cargo.lock, this list and the Node the workflow ships', () => {
  const { madeFrom, components } = JSON.parse(read('server/data/notices.json'));
  const again = 'run: node scripts/notices.mjs';
  assert.strictEqual(madeFrom.cargoLock, sha(read('desktop/Cargo.lock')), again);
  assert.strictEqual(madeFrom.components, sha(read('desktop/notices/components.json')), again);
  const node = components.find((c) => c.name === 'Node.js');
  assert.strictEqual(node.version, /NODE_VERSION: (\S+)/.exec(read('.github/workflows/desktop.yml'))[1]);
  assert.ok(read('web/term/vendor/VERSION').includes(`@xterm/xterm ${components.find((c) => c.name === '@xterm/xterm').version} `));
  const text = read('server/data/NOTICES.txt');
  for (const c of components) {
    assert.ok(c.license || c.note, `${c.name}: neither a licence nor why there is none`);
    for (const id of c.texts) assert.ok(noticeText(text, id), `${c.name}: text ${id}`);
  }
  assert.strictEqual(noticeText(text, '1.*'), null);
  assert.ok(text.includes(read('LICENSE').trim()), "ghostdev's own licence");
});

test('the changelog is read as releases, sections and entries', () => {
  const [a, b, ...rest] = parseChangelog('# Changelog\n\nAbout.\n\n## [2.0.0] - 2026-02-01 (unreleased)\n\nIntro\nmore.\n\n### Added\n\n- One: x\n  goes on\n- Two\n\n### Fixed\n- Three\n\n## [1.0.0] - 2026-01-01\n- lost\n\n## 0.9.0\n', 2);
  assert.deepStrictEqual(a, { version: '2.0.0', date: '2026-02-01', unreleased: true, intro: 'Intro more.', sections: [{ title: 'Added', items: ['One: x goes on', 'Two'] }, { title: 'Fixed', items: ['Three'] }] });
  assert.deepStrictEqual([b.version, b.unreleased, rest.length], ['1.0.0', false, 0]);
  assert.ok(parseChangelog(read('CHANGELOG.md'))[0].sections.length);
});

test('diagnostics name programs and versions, and nothing of the machine or its projects', async (t) => {
  const h = createHarness('gdabout-');
  const app = await h.boot({ GHOSTDEV_NODE_LABEL: 'label-of-this-node', GHOSTDEV_DESKTOP_VERSION: '0.1.0', GHOSTDEV_DESKTOP_PACKAGE: 'linux-x64-deb', GHOSTDEV_UPDATE_URL: 'off', GHOSTDEV_TELEGRAM_TOKEN: 'a-secret-value' });
  t.after(async () => { await app.close(); await h.cleanup(); });
  const main = (await app.api('GET', '/about')).json;
  assert.strictEqual(main.publisher.publisher, RAW.publisher);
  assert.strictEqual(main.version, require('../package.json').version);
  assert.deepStrictEqual(main.desktop, { version: '0.1.0', package: 'linux-x64-deb' });
  assert.ok(main.commit === null || /^[0-9a-f]{7,40}$/.test(main.commit));
  const res = await app.api('GET', '/about/diagnostics');
  assert.deepStrictEqual(Object.keys(res.json).sort(), ['agents', 'commit', 'desktop', 'interface', 'node', 'product', 'signIn', 'system', 'terminal', 'version']);
  for (const a of res.json.agents) assert.deepStrictEqual(Object.keys(a).sort(), ['broken', 'name', 'version']);
  for (const word of [h.root, os.homedir(), os.hostname(), 'label-of-this-node', 'a-secret-value']) assert.ok(!res.text.includes(word), word);
  assert.ok((await app.api('GET', '/about/news')).json.releases.length);
  const { components } = (await app.api('GET', '/about/notices')).json;
  assert.match((await app.api('GET', `/about/notices/text?id=${components[0].texts[0]}`)).json.text, /Node\.js/);
  for (const id of ['', '0', '99999', '../x']) assert.strictEqual((await app.api('GET', `/about/notices/text?id=${encodeURIComponent(id)}`)).status, 404, id);
});

test('a Viewer sees About, and diagnostics without the machine', async (t) => {
  const h = createHarness('gdaboutv-');
  await auth.setPassword(h.env.GHOSTDEV_STATE_DIR, { user: 'nora', password: 'correct horse battery staple', scrypt: { N: 1 << 14 } });
  const app = await h.boot({ GHOSTDEV_AUTH: 'password' });
  t.after(async () => { await app.close(); await h.cleanup(); });
  const cookie = (res) => String(res.headers['set-cookie'][0]).split(';')[0];
  const sign = async (path, body, headers) => cookie(await app.api('POST', path, { body, headers }));
  assert.strictEqual((await app.api('GET', '/about')).status, 401);
  const owner = await sign('/auth/login', { user: 'nora', password: 'correct horse battery staple' });
  h.repo('mine', { 'README.md': 'x\n' });
  const project = (await app.api('POST', '/projects/add', { body: { path: 'mine' }, headers: { Cookie: owner } })).json;
  const { token } = (await app.api('POST', '/people/invite', { body: { user: 'vera', role: 'viewer', projects: [project.id] }, headers: { Cookie: owner } })).json;
  const viewer = await sign('/auth/accept', { token, password: 'correct horse battery staple' });
  const get = (path, who) => app.api('GET', path, { headers: { Cookie: who } });
  assert.ok((await get('/about/diagnostics', owner)).json.system.platform);
  assert.deepStrictEqual(Object.keys((await get('/about/diagnostics', viewer)).json).sort(), ['commit', 'desktop', 'product', 'version']);
  for (const path of ['/about', '/about/news', '/about/notices', '/about/notices/text?id=1']) assert.strictEqual((await get(path, viewer)).status, 200, path);
  assert.strictEqual(RULES.get('GET /about/diagnostics').least, 'viewer');
});
