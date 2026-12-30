'use strict';
/*
 * <state>/machines/machines.json (0600, folder 0700): who this server is (a random id), the
 * machines it may use with their tokens, and who may use it, by the SHA-256 of their token.
 * The folder is protected (lib/paths.js), so the file explorer cannot read or move it. Not in
 * state.json, which it can.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { protect } = require('../../lib/paths');
const { renameRetrySync } = require('../../lib/util');

function createVault(stateDir) {
  const dir = P.join(stateDir, 'machines');
  const file = P.join(dir, 'machines.json');
  protect(dir);
  let data = { version: 1, uid: '', machines: [], grants: [] };
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    data = { version: 1, uid: String(read.uid || ''), machines: Array.isArray(read.machines) ? read.machines : [], grants: Array.isArray(read.grants) ? read.grants : [] };
  } catch (e) {
    // Never written over: a damaged file is set aside, and everybody pairs again.
    if (e.code !== 'ENOENT') {
      console.error(`[machines] ${file} cannot be read (${e.code || 'not JSON'}); it is set aside`);
      try { fs.renameSync(file, `${file}.damaged`); } catch (e2) { /* unreadable folder */ }
    }
  }

  function save() {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameRetrySync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* never made */ }
      throw e;
    }
  }

  return {
    uid() {
      if (!data.uid) { data.uid = crypto.randomBytes(16).toString('base64url'); save(); }
      return data.uid;
    },
    machines: () => data.machines,
    grants: () => data.grants,
    // set({ machines } | { grants }): replaced and written, or neither.
    set(patch) {
      const before = data;
      data = Object.assign({}, data, patch);
      try { save(); } catch (e) { data = before; throw e; }
    }
  };
}

module.exports = { createVault };
