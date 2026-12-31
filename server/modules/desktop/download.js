'use strict';
// Fetches one update package to a file: never more than it may be, continued where it was cut,
// and only kept when its length, checksum and signature are right.
const crypto = require('crypto');
const fs = require('fs');
const { open, refuse, failure } = require('./manifest');
const { verifyFile } = require('./minisign');

const fsp = fs.promises;
const MAX_PACKAGE = 600 * 1024 * 1024; // three times what a package is today

const local = (e) => (e.code === 'ENOSPC' || e.code === 'EDQUOT' ? refuse('desktopUpdate.disk', 'the disk is full')
  : ['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(e.code) ? refuse('desktopUpdate.write', e.message) : null);

const sha256 = (file) => new Promise((resolve, reject) => {
  const hash = crypto.createHash('sha256');
  fs.createReadStream(file).on('error', reject).on('data', (d) => hash.update(d)).on('end', () => resolve(hash.digest('hex')));
});

/**
 * download({ url, signature, size, sha256 }, file, { version, keys, signal, onProgress }) writes
 * `file`. onProgress(got, total | null) is called for every piece. Rejects with one of the
 * desktopUpdate.* codes; what arrived stays in `<file>.part` when trying again may complete it.
 */
async function download(pack, file, { version, keys, signal, onProgress = () => {}, max = MAX_PACKAGE }) {
  const part = `${file}.part`;
  const limit = pack.size || max;
  if (limit > max) throw refuse('desktopUpdate.size', 'the package is larger than any may be');
  let had = await fsp.stat(part).then((s) => s.size, () => 0);
  if (had > limit) had = 0;
  if (!(had && had === pack.size)) {
    const res = await open(new URL(pack.url), { signal, accept: 'application/octet-stream', headers: had ? { Range: `bytes=${had}-` } : {} });
    const status = res.statusCode;
    if (status !== 200 && !(status === 206 && had && String(res.headers['content-range']).startsWith(`bytes ${had}-`))) {
      res.destroy();
      if (had) await fsp.rm(part, { force: true }); // nothing to continue there: the next try starts anew
      throw refuse('desktopUpdate.unreachable', `http ${status}`);
    }
    if (status === 200) had = 0;
    const length = Number(res.headers['content-length']) || 0;
    const total = pack.size || (length ? had + length : null);
    let got = had;
    let out;
    try {
      out = await fsp.open(part, had ? 'a' : 'w', 0o600);
      onProgress(got, total);
      for await (const chunk of res) {
        got += chunk.length;
        if (got > limit) throw refuse('desktopUpdate.size', 'more arrived than was announced');
        await out.write(chunk);
        onProgress(got, total);
      }
      if (total !== null && got !== total) throw refuse('desktopUpdate.unreachable', 'the connection was cut');
    } catch (e) {
      res.destroy();
      if (e.code === 'desktopUpdate.size') { await out.close(); out = null; await fsp.rm(part, { force: true }); }
      throw local(e) || failure(e);
    } finally { if (out) await out.close(); }
  }
  try {
    if (pack.sha256 && await sha256(part) !== pack.sha256) throw refuse('desktopUpdate.checksum', 'the checksum does not match');
    if (await verifyFile(part, pack.signature, keys, version) < 0) throw refuse('desktopUpdate.signature', 'the signature is not from the publisher of this application');
    await fsp.rename(part, file);
  } catch (e) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw local(e) || e;
  }
}

module.exports = { download, MAX_PACKAGE };
