'use strict';
// Taking a file or a folder of a workspace as one version of an artifact: which files, within
// which limits, and a copy of them. The copies are named by number and found through a list, so
// no name an agent or a browser sends is ever made into a path of the state directory.
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { resolveIn, relBelow } = require('../../lib/paths');
const { clip, oneLine } = require('../orchestration/common');
const { typeOf, isHtml, isImage, isMarkdown } = require('./page');

const fsp = fs.promises;
const SKIP = new Set(['node_modules']);
const MAX_TEXT = 1024 * 1024; // rendered in one go

const quoted = (path) => clip(oneLine(path), 100);

function createCollector({ refuse, limits }) {
  // -> { rel, dir, path } of what the agent named, inside its workspace, links resolved.
  async function locate(root, input) {
    if (typeof input !== 'string' || !input || input.includes('\0')) throw refuse(400, 'artifacts.badPath', 'name a file or a folder');
    const real = await fsp.realpath(P.resolve(root, input)).catch(() => null);
    if (!real) throw refuse(404, 'fs.notFound', `not found: ${quoted(input)}`);
    const rel = real === root ? '' : relBelow(root, real);
    if (rel === null) throw refuse(403, 'fs.outsideRoot', `not in this workspace: ${quoted(input)}`);
    const path = await resolveIn(root, rel);
    // .env, .git and the like are never meant to be shown; ghostdev's own folder has screenshots.
    if (rel.split('/').some((part, n) => part.startsWith('.') && !(n === 0 && part === '.ghostdev'))) throw refuse(403, 'artifacts.hidden', `hidden files are not published: ${quoted(input)}`);
    const st = await fsp.stat(path);
    if (!st.isFile() && !st.isDirectory()) throw refuse(400, 'fs.notFile', `not a regular file: ${quoted(input)}`);
    return { rel, dir: st.isDirectory(), path };
  }

  const tooMany = () => refuse(413, 'artifacts.tooMany', `an artifact has at most ${limits.files} files`, { max: limits.files });
  const tooLarge = () => refuse(413, 'artifacts.tooLarge', `an artifact takes at most ${Math.round(limits.size / 1048576 * 100) / 100} MB`, { max: limits.size });

  // Regular files below `dir`, in order. Links, hidden names and node_modules stay out.
  async function walk(dir) {
    const files = [];
    let skipped = 0, seen = 0;
    const visit = async (at, prefix, depth) => {
      if (depth > 20) { skipped++; return; }
      const entries = (await fsp.readdir(at, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const entry of entries) {
        if (++seen > limits.files * 20) throw tooMany();
        if (entry.name.startsWith('.') || SKIP.has(entry.name) || !(entry.isFile() || entry.isDirectory())) { skipped++; continue; }
        const path = P.join(at, entry.name);
        if (entry.isDirectory()) await visit(path, `${prefix}${entry.name}/`, depth + 1);
        else {
          if (files.length >= limits.files) throw tooMany();
          files.push({ path: `${prefix}${entry.name}`, from: path });
        }
      }
    };
    await visit(dir, '', 0);
    return { files, skipped };
  }

  // Copies to `to`, counting what is really read: a file may grow meanwhile.
  async function copy(from, to, left) {
    const source = await fsp.open(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const st = await source.stat();
      if (!st.isFile()) throw refuse(400, 'fs.notFile', `not a regular file: ${quoted(P.basename(from))}`);
      if (st.size > left) throw tooLarge();
      const hash = crypto.createHash('sha256');
      const target = await fsp.open(to, 'wx', 0o600);
      let size = 0;
      try {
        const buffer = Buffer.allocUnsafe(256 * 1024);
        for (;;) {
          const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          size += bytesRead;
          if (size > left) throw tooLarge();
          const part = buffer.subarray(0, bytesRead);
          hash.update(part);
          for (let done = 0; done < part.length;) done += (await target.write(part, done)).bytesWritten;
        }
      } finally { await target.close(); }
      return { size, hash: hash.digest('hex') };
    } finally { await source.close(); }
  }

  async function kindOf(file, name, size) {
    if (isHtml(name)) return 'html';
    if (isImage(name)) return 'image';
    if (size <= MAX_TEXT) {
      const data = await fsp.readFile(file);
      let text = null;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch (e) { /* not text */ }
      if (text !== null && !text.includes('\0')) return isMarkdown(name) ? 'markdown' : 'text';
      throw refuse(400, 'artifacts.badKind', 'publish HTML, Markdown, an image, plain text (UTF-8) or a folder with index.html; hand over other files with "ghostdev files offer"');
    }
    throw refuse(413, 'artifacts.textTooLarge', 'text and Markdown take at most 1 MB', { max: MAX_TEXT });
  }

  // What the page will miss, because its policy lets it load only what is published with it.
  async function warningsFor(to, files) {
    const warnings = [];
    for (const [n, file] of files.entries()) {
      if (!isHtml(file.path) || file.size > MAX_TEXT) continue;
      const text = await fsp.readFile(P.join(to, String(n)), 'utf8');
      const found = /<(?:script|link|img|iframe|source|video|audio)\b[^<>]{0,500}?\s(?:src|href)\s*=\s*["']?((?:https?:)?\/\/[^\s"'<>]{1,200})/i.exec(text);
      if (found) warnings.push(`${quoted(file.path)} loads ${clip(oneLine(found[1]), 120)}: pages load nothing from other sites, so put it in the folder or in the page`);
    }
    return warnings.slice(0, 5);
  }

  // Copies what `located` names into the new folder `to` (files 0, 1, 2...).
  // -> { kind, entry, files: [{ path, size, type }], size, hash, skipped, warnings }
  async function take(located, to) {
    const { files: found, skipped } = located.dir ? await walk(located.path) : { files: [{ path: P.basename(located.path), from: located.path }], skipped: 0 };
    if (located.dir && !found.some((f) => f.path === 'index.html')) throw refuse(400, 'artifacts.noIndex', 'the folder has no index.html to start from');
    await fsp.mkdir(to, { recursive: true, mode: 0o700 });
    const files = [];
    const all = crypto.createHash('sha256');
    let total = 0;
    for (const [n, f] of found.entries()) {
      const { size, hash } = await copy(f.from, P.join(to, String(n)), limits.size - total);
      total += size;
      all.update(`${JSON.stringify(f.path)}:${hash}\n`);
      files.push({ path: f.path, size, type: typeOf(f.path) });
    }
    const kind = located.dir ? 'site' : await kindOf(P.join(to, '0'), files[0].path, files[0].size);
    return { kind, entry: located.dir ? 'index.html' : files[0].path, files, size: total, hash: all.digest('hex'), skipped, warnings: await warningsFor(to, files) };
  }

  return { locate, take };
}

module.exports = { createCollector };
