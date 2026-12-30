'use strict';
/*
 * The copy of ghostdev that a machine added by SSH runs: this server's own files, without tests
 * and without the interface, which only home shows. It is named by a hash of its contents, so
 * "has the machine what this server would send" is one comparison.
 */
const crypto = require('crypto');
const fs = require('fs');
const P = require('path');
const zlib = require('zlib');

const SERVER = P.join(__dirname, '..', '..');
const SKIP = new Set(['test', 'node_modules']);
const PAGE = '<!doctype html><title>ghostdev</title><p>This ghostdev is used from another machine, through SSH.</p>\n';

function walk(dir, into, files) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
    const path = P.join(dir, entry.name), name = `${into}/${entry.name}`;
    if (entry.isDirectory()) walk(path, name, files);
    else if (entry.isFile()) files.set(name, fs.readFileSync(path));
  }
}
// In a checkout next to server/; in an install where install.sh puts it.
const firstOf = (...paths) => paths.find((path) => fs.existsSync(path));

let made = null;
// { id, version, installer }: the installer is a program for `node -` on the other side.
function bundle() {
  if (made) return made;
  const files = new Map([['web/index.html', Buffer.from(PAGE)]]);
  walk(SERVER, 'server', files);
  for (const name of ['ghostdev', 'ghostdev-hook', 'ghostdev-statusline']) {
    const path = firstOf(P.join(SERVER, '..', 'bin', name), `/usr/local/bin/${name}`);
    if (path) files.set(`bin/${name}`, fs.readFileSync(path));
  }
  const folder = (into, ...paths) => { const path = firstOf(...paths); if (path) walk(path, into, files); };
  folder('agent-skill/ghostdev', P.join(SERVER, '..', 'agent-skill', 'ghostdev'), '/usr/local/share/ghostdev/skill');
  folder('plugins', P.join(SERVER, '..', 'plugins'), '/usr/local/share/ghostdev/plugins');
  const conf = firstOf(P.join(SERVER, '..', 'config', 'tmux.conf'), '/etc/tmux.conf');
  if (conf) files.set('config/tmux.conf', fs.readFileSync(conf));

  const list = [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, bytes]) => [name, bytes.toString('base64')]);
  const text = JSON.stringify(list);
  const id = crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
  let version = '';
  try { version = require('../../package.json').version || ''; } catch (e) { /* installed without it */ }
  const packed = zlib.gzipSync(text).toString('base64');
  made = { id, version, installer: `(${install})(${JSON.stringify(id)}, ${JSON.stringify(version)}, ${JSON.stringify(packed)});\n` };
  return made;
}

// Runs on the other machine, by itself: nothing of this file is there. The new copy is complete
// before it takes the place of the old one.
/* istanbul ignore next */
function install(id, version, packed) {
  const fs = require('fs'), P = require('path'), crypto = require('crypto');
  const text = require('zlib').gunzipSync(Buffer.from(packed, 'base64')).toString();
  if (crypto.createHash('sha256').update(text).digest('hex').slice(0, 32) !== id) throw new Error('the copy arrived damaged');
  const root = P.join(process.env.HOME || require('os').homedir(), '.ghostdev', 'remote');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o700);
  const fresh = fs.mkdtempSync(P.join(root, '.new-')), old = fs.mkdtempSync(P.join(root, '.old-'));
  try {
    for (const [name, content] of JSON.parse(text)) {
      const file = P.join(fresh, name);
      fs.mkdirSync(P.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, Buffer.from(content, 'base64'), { mode: name.startsWith('bin/') ? 0o700 : 0o600 });
    }
    fs.writeFileSync(P.join(fresh, 'ready'), id + ' ' + (version || '0') + '\n');
    try { fs.renameSync(P.join(root, 'app'), P.join(old, 'app')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.renameSync(fresh, P.join(root, 'app'));
  } finally {
    fs.rmSync(old, { recursive: true, force: true });
    fs.rmSync(fresh, { recursive: true, force: true });
  }
  console.log('gd1 pushed ' + id);
}

module.exports = { bundle };
