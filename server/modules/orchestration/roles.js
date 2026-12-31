'use strict';
// The role catalogue (server/data/roles.json): cached, and read again when the file changes.
// An install without it still works; roles are then free text.
const fs = require('fs');
const P = require('path');

const FILE = P.join(__dirname, '..', '..', 'data', 'roles.json');

function createRoles(file = FILE) {
  const none = () => ({ version: 0, domains: [], roles: [] });
  let catalogue = none(), byId = new Map(), seen = null;

  function load() {
    let stamp = '';
    try {
      const stat = fs.statSync(file);
      stamp = `${stat.mtimeMs} ${stat.size} ${stat.ino}`;
    } catch (e) {
      if (e.code !== 'ENOENT') return catalogue;
    }
    if (stamp === seen) return catalogue;
    seen = stamp;
    let read = none();
    if (stamp) {
      try {
        read = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(read.roles)) throw new Error('no list of roles');
      } catch (e) {
        // Perhaps caught half written: the last good one stays until the file changes again.
        console.error(`[crews] roles catalogue: ${e.message}`);
        return catalogue;
      }
    }
    catalogue = read;
    byId = new Map(read.roles.map((r) => [r.id, r]));
    return catalogue;
  }

  const get = (id) => { load(); return byId.get(id) || null; };
  return {
    all: load,
    get,
    // How a member's `role` (a catalogue id or free text) reads in English.
    title: (role) => { const r = get(role); return r && r.name && r.name.en ? r.name.en : String(role || ''); },
    summary: (role) => { const r = get(role); return r && r.summary && r.summary.en ? r.summary.en : ''; }
  };
}

module.exports = { createRoles };
