'use strict';
// Test support (no tests here): a machine that cannot install agent CLIs as it is, as reported: a
// Node 20.19.2, an npm 9.2.0 whose global folder belongs to root, and a registry. All of it is
// stand-ins on a temporary PATH; nothing is downloaded or installed. Also used by
// scripts/ui-agent-install-check.mjs. POSIX only.
const fs = require('fs');
const P = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const PRIVATE_VERSION = '24.24.0';
const PACKAGES = {
  '@qwen-code/qwen-code': { version: '0.34.0', engines: { node: '>=22.0.0' }, bin: { qwen: 'cli-entry.js' } },
  '@google/gemini-cli': { version: '0.74.1', engines: { node: '>=20' }, bin: { gemini: 'bundle/gemini.js' } },
  '@earendil-works/pi-coding-agent': { version: '1.12.0', engines: { node: '>=22.19.0' }, bin: { pi: 'dist/cli.js' } }
};

const script = (file, text) => { fs.mkdirSync(P.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };
// A `node` that says it is `version`; whatever it runs sees that in FAKE_NODE.
const nodeText = (version) => `#!/bin/sh\n[ "$1" != --version ] || { echo v${version}; exit 0; }\nFAKE_NODE=${version} exec '${process.execPath}' "$@"\n`;

// An `npm` that writes what the real one would, below the prefix it is given.
const npmText = (log) => `#!/usr/bin/env node
const fs = require('fs'), P = require('path');
const PACKAGES = ${JSON.stringify(PACKAGES)};
const args = process.argv.slice(2), node = process.env.FAKE_NODE || '0.0.0';
if (args[0] === '--version') { console.log('9.2.0'); process.exit(0); }
if (args[0] === 'prefix') { console.log('/usr/local'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(log)}, 'node ' + node + ' npm ' + args.join(' ') + '\\n');
const i = args.indexOf('--prefix'), prefix = i < 0 ? null : args[i + 1];
const name = args[args.length - 1].replace(/@latest$/, ''), pkg = PACKAGES[name];
if (!pkg) { console.error("npm ERR! code E404\\nnpm ERR! 404 '" + name + "' is not in this registry."); process.exit(1); }
const need = Number(/\\d+/.exec(pkg.engines.node)[0]);
if (parseInt(node) < need) console.error('npm WARN EBADENGINE Unsupported engine {\\nnpm WARN EBADENGINE   package: \\'' + name + '@' + pkg.version + '\\',\\nnpm WARN EBADENGINE   required: { node: \\'' + pkg.engines.node + '\\' },\\nnpm WARN EBADENGINE   current: { node: \\'v' + node + '\\', npm: \\'9.2.0\\' }\\nnpm WARN EBADENGINE }');
if (!prefix) {
  const at = '/usr/local/lib/node_modules/' + name.split('/')[0];
  console.error('npm ERR! code EACCES\\nnpm ERR! syscall mkdir\\nnpm ERR! path ' + at + '\\nnpm ERR! errno -13\\nnpm ERR! Error: EACCES: permission denied, mkdir \\'' + at + '\\'\\nnpm ERR! The operation was rejected by your operating system.');
  process.exit(243);
}
const dir = P.join(prefix, 'lib', 'node_modules', name), [command, file] = Object.entries(pkg.bin)[0];
fs.mkdirSync(P.dirname(P.join(dir, file)), { recursive: true });
fs.mkdirSync(P.join(prefix, 'bin'), { recursive: true });
fs.writeFileSync(P.join(dir, 'package.json'), JSON.stringify({ name, ...pkg }));
fs.writeFileSync(P.join(dir, file), '#!/usr/bin/env node\\nconst v = process.env.FAKE_NODE || "0";\\nif (parseInt(v) < ' + need + ') { console.error("error: ' + command + ' requires Node.js ' + need + ' or newer. Found v" + v + "."); process.exit(1); }\\nif (process.argv[2] === "--which-node") { console.log(require("child_process").execSync("node --version") + v); process.exit(0); }\\nconsole.log("' + pkg.version + '");\\n', { mode: 0o755 });
const link = P.join(prefix, 'bin', command);
fs.rmSync(link, { force: true });
fs.symlinkSync(P.relative(P.dirname(link), P.join(dir, file)), link);
console.log('\\nadded 1 package in 1s');
`;

// Puts `node` and `npm` into `bin`. `log` gets a line for every installation.
function writeMachine(bin, log, { node = '20.19.2' } = {}) {
  script(P.join(bin, 'node'), nodeText(node));
  script(P.join(bin, 'npm'), npmText(log));
}

// An archive as nodejs.org publishes them, with a `node` and an `npm` of a few lines.
function nodeArchive(work, log, arch = process.arch) {
  const name = `node-v${PRIVATE_VERSION}-${process.platform === 'darwin' ? 'darwin' : 'linux'}-${arch}`;
  script(P.join(work, name, 'bin', 'node'), nodeText(PRIVATE_VERSION));
  script(P.join(work, name, 'bin', 'npm'), npmText(log));
  // Enough of it for a download that can be cut in the middle.
  fs.writeFileSync(P.join(work, name, 'LICENSE'), crypto.randomBytes(300000));
  const file = P.join(work, name + '.tar.gz');
  execFileSync('tar', ['-czf', file, '-C', work, name]);
  return { file: name + '.tar.gz', bytes: fs.readFileSync(file) };
}

/**
 * The registry and nodejs.org on one loopback port. `control` is read at every request:
 * hosts: { host: status } for the probes, badSum, cutAt (bytes sent before the line drops, once),
 * slow (ms between the pieces of the archive). `requests` has what was asked.
 */
async function startSources(archive, control = {}) {
  const requests = [];
  const sum = crypto.createHash('sha256').update(archive.bytes).digest('hex');
  const server = http.createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, range: req.headers.range || null });
    const host = /^\/-\/host\/(.+)$/.exec(req.url);
    if (host) { res.writeHead((control.hosts || {})[host[1]] || 404).end(); return; }
    const pkg = /^\/(.+)\/latest$/.exec(req.url);
    if (pkg) {
      const found = PACKAGES[pkg[1]];
      res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(found ? { name: pkg[1], ...found } : {}));
      return;
    }
    if (req.url === '/latest-v24.x/SHASUMS256.txt') { res.end(`${control.badSum ? '0'.repeat(64) : sum}  ${archive.file}\n`); return; }
    if (req.url !== `/v${PRIVATE_VERSION}/${archive.file}`) { res.writeHead(404).end(); return; }
    const from = Number((/bytes=(\d+)-/.exec(req.headers.range || '') || [])[1] || 0);
    const body = archive.bytes.subarray(from);
    res.writeHead(from ? 206 : 200, { 'content-length': body.length });
    if (control.cutAt) { const at = control.cutAt; control.cutAt = 0; res.write(body.subarray(0, at), () => setTimeout(() => res.destroy(), 100)); return; }
    if (!control.slow) { res.end(body); return; }
    for (let i = 0; i < body.length && !res.destroyed; i += 16384) { res.write(body.subarray(i, i + 16384)); await new Promise((r) => setTimeout(r, control.slow)); }
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => { server.close(); server.closeAllConnections(); } };
}

module.exports = { writeMachine, nodeArchive, startSources, PRIVATE_VERSION };

// As a program: BIN LOG WORK PORTFILE. Serves until it is stopped; for scripts/ui-stack.sh.
if (require.main === module && process.argv.length === 6) { // `node --test` runs every file below test/ without arguments
  const [bin, log, work, portFile] = process.argv.slice(2);
  writeMachine(bin, log);
  startSources(nodeArchive(work, log), { hosts: { 'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com': 503 }, slow: 60 })
    .then(({ url }) => fs.writeFileSync(portFile, new URL(url).port));
}
