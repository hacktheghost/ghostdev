'use strict';
// API keys the user chose to use instead of a sign-in. Write-only: a key goes in, and comes out
// only as the environment of that agent's sessions. Kept in <state>/secrets/api-keys.json (0600,
// folder 0700), which the file explorer refuses to open (lib/paths.js, protect); no answer,
// event, notice or log line carries more than the last four characters.
const fs = require('fs');
const P = require('path');
const { HttpError } = require('./http');

const KEY_RE = /^[\x21-\x7e]{16,512}$/;

// `name`: the file; the key of a model provider has one of its own (lib/providers), which goes
// away with it.
function createAccountKeys({ stateDir, name = 'api-keys.json' }) {
  const dir = P.join(stateDir, 'secrets');
  const file = P.join(dir, name);

  function load() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return new Map(Object.entries(data).filter(([, v]) => v && typeof v.key === 'string'));
    } catch (e) { return new Map(); }
  }
  const keys = load();

  function save() {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    // Should the files root be a git repository, its changes view must not list this folder.
    fs.writeFileSync(P.join(dir, '.gitignore'), '*\n', { mode: 0o600 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(keys)), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  return {
    dir,
    // { last4, savedAt } or null: all that is ever told about a key.
    describe(id) {
      const entry = keys.get(id);
      return entry ? { last4: entry.key.slice(-4), savedAt: entry.savedAt } : null;
    },
    // For the environment of a session, and nothing else.
    reveal: (id) => (keys.has(id) ? keys.get(id).key : null),
    set(id, value) {
      const key = typeof value === 'string' ? value.trim() : '';
      if (!KEY_RE.test(key)) throw new HttpError(400, 'that does not look like an API key (16 to 512 characters, no spaces)', { code: 'account.badKey', params: {} });
      keys.set(id, { key, savedAt: Date.now() });
      save();
    },
    remove(id) {
      if (!keys.delete(id)) return;
      if (keys.size || name === 'api-keys.json') save();
      else fs.rmSync(file, { force: true });
    }
  };
}

module.exports = { createAccountKeys };
