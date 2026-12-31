// What Settings, About works out (about-model.js), and its texts (i18n/about.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diagnosticsText, headline, noticeGroups } from '../about-model.js';
import strings from '../../i18n/about.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();

test('diagnostics are lines of text, without what the server left out', () => {
  const owner = { product: 'ghostdev', version: '3.0.0', commit: 'abc1234', desktop: { version: '0.1.0', package: 'windows-x64' }, node: 'v20.19.2', terminal: 'host', interface: 'gateway', signIn: 'off',
    system: { platform: 'win32', name: 'Windows_NT', release: '10.0.26100', arch: 'x64' }, agents: [{ name: 'Claude Code', version: '2.1.0', broken: false }, { name: 'Codex', version: null, broken: true }] };
  assert.equal(diagnosticsText(owner, { agent: 'UA', language: 'es', size: '390x844', role: 'owner' }), [
    'ghostdev: 3.0.0 (abc1234)', 'Desktop app: 0.1.0 (windows-x64)', 'System: Windows_NT, win32 10.0.26100, x64', 'Node: v20.19.2', 'Terminals: host', 'Interface: gateway', 'Sign-in: off',
    'Agents: Claude Code 2.1.0; Codex (version unknown) (does not start)', 'Role: owner', 'Browser: UA', 'Window: 390x844, es'].join('\n'));
  assert.equal(diagnosticsText({ product: 'ghostdev', version: '3.0.0', commit: null, desktop: null }), 'ghostdev: 3.0.0');
  assert.match(diagnosticsText({ ...owner, agents: [] }), /^Agents: none found$/m);
});

test('an entry of the changelog is cut at its first sentence, not inside code, brackets or a number', () => {
  assert.deepEqual(headline('Search in files: a panel. More'), { head: 'Search in files', rest: 'A panel. More' });
  assert.deepEqual(headline('Desktop 3.0 for Linux (`.deb`, x: y). See [the guide](docs/a.md#b) or [web](https://example.com/)'),
    { head: 'Desktop 3.0 for Linux (`.deb`, x: y)', rest: 'See the guide or [web](https://example.com/)' });
  assert.deepEqual(headline('`a: b` stays'), { head: '`a: b` stays', rest: '' });
  assert.deepEqual(headline('One sentence.'), { head: 'One sentence', rest: '' });
});

test('the line under the name is the one of the publisher file, translated', () => {
  assert.equal(strings.about_summary[0], JSON.parse(read('../../../../server/data/publisher.json')).summary);
  assert.equal(new Set(strings.about_summary).size, 4);
});

test('components are found by name, licence and group', () => {
  const list = [{ group: 'rust', name: 'serde', version: '1.0.0', license: 'MIT OR Apache-2.0' }, { group: 'interface', name: '@xterm/xterm', version: '5.5.0', license: 'MIT' }, { group: 'interface', name: 'Icons', version: null, license: null }];
  const found = (q) => noticeGroups(list, q, (c) => c.group).map(([g, items]) => [g, items.map((c) => c.name)]);
  assert.deepEqual(found(''), [['rust', ['serde']], ['interface', ['@xterm/xterm', 'Icons']]]);
  assert.deepEqual(found('mit interface'), [['interface', ['@xterm/xterm']]]);
  assert.deepEqual(found('zlib'), []);
});

test('every text exists in the four languages, and every key is used', () => {
  for (const [key, values] of Object.entries(strings)) {
    assert.equal(values.length, 4, key);
    for (const value of values) { assert.ok(value.trim(), key); assert.equal(placeholders(value), placeholders(values[0]), key); }
  }
  const groups = ['about_runtime', 'about_interface', 'about_rust']; // by the group of the component
  const named = new Set([...(read('../about.js') + read('../../app/commands.js')).matchAll(/['"](about_\w+)['"]/g)].map((m) => m[1]));
  assert.deepEqual([...named, ...groups].sort(), Object.keys(strings).sort());
});
