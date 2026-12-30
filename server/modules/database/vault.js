'use strict';
/*
 * <state>/database/connections.json (0600, folder 0700): the connections with their passwords. The
 * folder is protected (lib/paths.js), so the file explorer cannot read or move it; nothing that
 * answers over HTTP gives a password back. Not in state.json, and never in the project.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { protect } = require('../../lib/paths');
const { renameRetrySync } = require('../../lib/util');

function createVault(dir) {
  const file = P.join(dir, 'connections.json');
  protect(dir);
  let list = [];
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(read.connections)) throw new Error('unexpected layout');
    list = read.connections;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`[database] ${file} cannot be read (${e.code || 'not JSON'}); it is set aside`);
      try { fs.renameSync(file, `${file}.damaged`); } catch (e2) { /* unreadable folder */ }
    }
  }
  return {
    list: () => list,
    // Written, or as it was.
    set(next) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, connections: next }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        renameRetrySync(tmp, file);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch (e2) { /* never made */ }
        throw e;
      }
      list = next;
    }
  };
}

module.exports = { createVault };
