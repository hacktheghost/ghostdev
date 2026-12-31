'use strict';
// Stand-ins for the tests of updates: a signing key made on the spot (minisign's format, as
// `cargo tauri signer` writes it) and an update server on loopback whose answers can be bent.
const crypto = require('crypto');
const http = require('http');

const line = (...parts) => Buffer.concat(parts).toString('base64');

// pem: a key this made before, to go on signing with it in another process.
function makeKey(pem = null) {
  const privateKey = pem ? crypto.createPrivateKey(pem) : crypto.generateKeyPairSync('ed25519').privateKey;
  const raw = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  const id = crypto.createHash('sha256').update(raw).digest().subarray(0, 8);
  const pub = Buffer.from(`untrusted comment: minisign public key: STAND-IN\n${line(Buffer.from('Ed'), id, raw)}\n`).toString('base64');
  function sign(content, version, file = 'package') {
    const signature = crypto.sign(null, crypto.createHash('blake2b512').update(content).digest(), privateKey);
    const comment = `timestamp:1700000000\tfile:${file}${version ? `\tversion:${version}` : ''}`;
    const global = crypto.sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
    return Buffer.from(`untrusted comment: signature from a stand-in\n${line(Buffer.from('ED'), id, signature)}\ntrusted comment: ${comment}\n${line(global)}\n`).toString('base64');
  }
  return { pub, sign, pem: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
}

const TARGETS = { 'windows-x86_64-nsis': 'exe', 'linux-x86_64-appimage': 'AppImage', 'linux-x86_64-deb': 'deb', 'linux-x86_64-rpm': 'rpm' };

// The manifest of one version whose every package is `content`.
function manifest(key, version, content, more = {}) {
  const platforms = {}, files = {};
  for (const [target, ext] of Object.entries(TARGETS)) {
    platforms[target] = { url: `../releases/${version}/ghostdev.${ext}`, signature: key ? key.sign(content, version) : '' };
    files[target] = { size: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex') };
  }
  const { ghostdev, ...top } = more;
  return { version, notes: 'New things', pub_date: '2026-12-31T10:00:00Z', platforms, ...top,
    ghostdev: { notes: { en: 'New things', es: 'Novedades' }, rollout: 100, minimumVersion: null, hostProtocol: 1, files, ...ghostdev } };
}

// site.channels: { stable, preview } -> manifest. site.content: what every package is.
// site.answer(req, res): replaces the answer when it returns true. site.asked: the requests.
// site.slow: milliseconds between two pieces of a package.
async function updateSite({ content = crypto.randomBytes(200000), port = 0 } = {}) {
  const site = { asked: [], channels: {}, content, answer: null, slow: 0 };
  const server = http.createServer(async (req, res) => {
    site.asked.push({ method: req.method, url: req.url, headers: req.headers });
    if (site.answer && site.answer(req, res)) return;
    const channel = /^\/(\w+)\/latest\.json$/.exec(req.url);
    if (channel) {
      const found = site.channels[channel[1]];
      res.writeHead(found ? 200 : 404).end(JSON.stringify(found || {}));
      return;
    }
    if (!req.url.startsWith('/releases/')) { res.writeHead(404).end(); return; }
    const from = Number((/^bytes=(\d+)-$/.exec(req.headers.range || '') || [])[1] || 0);
    const body = site.content.subarray(from);
    res.writeHead(from ? 206 : 200, { 'Content-Length': body.length, ...(from ? { 'Content-Range': `bytes ${from}-${site.content.length - 1}/${site.content.length}` } : {}) });
    if (!site.slow) { res.end(body); return; }
    const step = Math.ceil(site.content.length / 50);
    for (let at = 0; at < body.length && !res.destroyed; at += step) { res.write(body.subarray(at, at + step)); await new Promise((r) => setTimeout(r, site.slow)); }
    res.end();
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  site.url = `http://127.0.0.1:${server.address().port}`;
  site.close = () => { server.closeAllConnections(); server.close(); };
  return site;
}

module.exports = { makeKey, manifest, updateSite, TARGETS };
