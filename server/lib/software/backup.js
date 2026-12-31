'use strict';
// The files of a copy that is changed where it is, kept aside before: what is put back when the
// new version does not start, or when the user goes back to the one before. posix only: what the
// installers of Windows write (MSI packages, WinGet) cannot be put back by copying files.
const fs = require('fs');
const P = require('path');

const fsp = fs.promises;

function createBackup({ dirs }) {
  const folder = (id) => P.join(dirs.backup, id);
  return {
    // files: absolute paths, which may not exist. -> a note for restore().
    async take(id, files, version) {
      const into = folder(id) + '.new';
      await fsp.rm(into, { recursive: true, force: true });
      await fsp.mkdir(into, { recursive: true, mode: 0o700 });
      const list = [];
      for (const [i, path] of [...new Set(files)].entries()) {
        const stat = await fsp.lstat(path).catch(() => null);
        if (!stat) { list.push({ path, kind: 'none' }); continue; }
        if (stat.isSymbolicLink()) {
          const target = await fsp.readlink(path);
          list.push({ path, kind: 'link', target });
          continue;
        }
        if (!stat.isFile()) continue;
        await fsp.copyFile(path, P.join(into, String(i)), fs.constants.COPYFILE_FICLONE);
        list.push({ path, kind: 'file', copy: String(i), mode: stat.mode & 0o777 });
      }
      await fsp.writeFile(P.join(into, 'backup.json'), JSON.stringify({ version, files: list }), { mode: 0o600 });
      return { version, files: list, from: into };
    },
    // As it was. A file is put in place by a rename: a program that runs keeps the one it has.
    async restore(note) {
      for (const f of note.files) {
        if (f.kind === 'none') { await fsp.rm(f.path, { force: true }).catch(() => {}); continue; }
        const next = `${f.path}.ghostdev-${process.pid}`;
        await fsp.mkdir(P.dirname(f.path), { recursive: true });
        await fsp.rm(next, { force: true });
        if (f.kind === 'link') await fsp.symlink(f.target, next);
        else { await fsp.copyFile(P.join(note.from, f.copy), next, fs.constants.COPYFILE_FICLONE); await fsp.chmod(next, f.mode); }
        await fsp.rename(next, f.path);
      }
    },
    // The new version works: what was kept is what can be gone back to.
    async keep(id) { await fsp.rm(folder(id), { recursive: true, force: true }); await fsp.rename(folder(id) + '.new', folder(id)); },
    async drop(id) { await fsp.rm(folder(id) + '.new', { recursive: true, force: true }); },
    async forget(id) { await fsp.rm(folder(id), { recursive: true, force: true }); },
    // { version, files, from } of the version before, or null.
    async read(id) {
      try {
        const doc = JSON.parse(await fsp.readFile(P.join(folder(id), 'backup.json'), 'utf8'));
        return doc.version ? Object.assign(doc, { from: folder(id) }) : null;
      } catch (e) { return null; }
    }
  };
}

module.exports = { createBackup };
