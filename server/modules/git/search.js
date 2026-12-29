'use strict';
// POST /git/search and /git/replace: text or a regular expression in the files of a workspace.
// git names the files (tracked, and untracked ones that .gitignore does not exclude), a worker
// thread reads and matches them (search-worker.js), and only this file writes.
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { renameRetry } = require('../../lib/util');
const { Worker } = require('worker_threads');
const { compile, checkReplacement } = require('./search-core');
const { clientPath, confine, lstatOrNull } = require('./paths');

const fsp = fs.promises;

const LIMITS = {
  matches: 2000, // described in one answer
  perFile: 200,
  fileBytes: 2 << 20, // larger files are not searched
  totalBytes: 64 << 20 // of rewritten text in one replacement
};
const SEARCH_MS = 10 * 1000;
const REPLACE_MS = 30 * 1000;
const MAX_FILES = 50000; // candidates handed to the worker
const MAX_REPLACE_FILES = 1000;
const MAX_INCLUDE = 20;
const MAX_WORKERS = 2;
const WORKER = P.join(__dirname, 'search-worker.js');

// At most MAX_WORKERS searches at a time; the others wait their turn.
let running = 0;
const waiting = [];
async function turn(fn) {
  if (running >= MAX_WORKERS) await new Promise((resolve) => waiting.push(resolve));
  running += 1;
  try { return await fn(); }
  finally {
    running -= 1;
    const next = waiting.shift();
    if (next) next();
  }
}

// Runs the worker to its end or to `timeout`. Resolves with { files, skipped, done, timedOut }.
function runWorker(data, timeout) {
  return turn(() => new Promise((resolve, reject) => {
    const out = { files: [], skipped: [], done: null, timedOut: false };
    const worker = new Worker(WORKER, { workerData: data });
    const timer = setTimeout(() => { out.timedOut = true; worker.terminate(); }, timeout);
    worker.on('message', (message) => {
      if (message.file) out.files.push(message.file);
      else if (message.skipped) out.skipped.push(message.skipped);
      else if (message.done) out.done = message.done;
    });
    worker.on('error', (e) => { clearTimeout(timer); reject(e); });
    worker.on('exit', () => { clearTimeout(timer); resolve(out); });
  }));
}

// What to search for, from a request body.
function specOf(repo, body) {
  const spec = { query: body.query, regex: body.regex === true, matchCase: body.matchCase === true, word: body.word === true };
  try { compile(spec); }
  catch (e) {
    if (!e.invalid) throw e;
    throw repo.fail(400, e.message, { invalidPattern: true });
  }
  return spec;
}

function replacementOf(repo, value) {
  try { return checkReplacement(value); }
  catch (e) { throw repo.fail(400, e.message); }
}

// "src, *.js, !dist" as git pathspecs. A name matches at any depth, and what is below it.
function pathspecs(repo, include) {
  if (include === undefined || include === null || include === '') return [];
  if (typeof include !== 'string' || include.length > 2000 || include.includes('\0')) throw repo.fail(400, 'invalid include pattern');
  const patterns = include.split(',').map((s) => s.trim()).filter(Boolean);
  if (patterns.length > MAX_INCLUDE) throw repo.fail(400, `too many include patterns (${MAX_INCLUDE} at most)`);
  const specs = [];
  let positive = false;
  for (const pattern of patterns) {
    const exclude = pattern.startsWith('!');
    let glob = (exclude ? pattern.slice(1) : pattern).replace(/^(?:\.?\/)+/, '').replace(/\/+$/, '');
    if (!glob || glob.split('/').includes('..')) throw repo.fail(400, 'invalid include pattern');
    if (!glob.includes('/')) glob = `**/${glob}`;
    const magic = exclude ? ':(exclude,glob)' : ':(glob)';
    specs.push(magic + glob, `${magic}${glob}/**`);
    positive = positive || !exclude;
  }
  return positive ? specs : [':(glob)**', ...specs];
}

const names = (result) => result.stdout.toString('utf8').split('\0').filter(Boolean);

// The files that may hold a match: for plain text git grep already knows which ones do.
async function candidates(repo, spec, specs) {
  // Case folding differs between git and JavaScript outside ASCII; then every file is read.
  const plain = !spec.regex && (spec.matchCase || /^[\x20-\x7e]+$/.test(spec.query));
  if (plain) {
    const args = ['grep', '-l', '-z', '-I', '--untracked', '--no-recurse-submodules', '-F', ...(spec.matchCase ? [] : ['-i']), '-e', spec.query, '--', ...specs];
    const result = await repo.read(args, { timeout: SEARCH_MS });
    if (result.code === 0 && !result.truncated && !result.timedOut) return names(result);
    if (result.code === 1 && !result.stdout.length && !result.stderr.length) return []; // no file has it
  }
  const result = await repo.read(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate', '--', ...specs], { timeout: SEARCH_MS });
  if (result.code !== 0 && /pathspec|outside repository/i.test(result.stderr)) throw repo.fail(400, 'invalid include pattern');
  if (result.code !== 0 || result.truncated) throw repo.failure(result, 'ls-files');
  return names(result);
}

// POST /git/search { query, regex?, matchCase?, word?, include?, replace? }
async function search(repo, body) {
  const spec = specOf(repo, body);
  const replacement = body.replace === undefined || body.replace === null ? null : replacementOf(repo, body.replace);
  const all = await candidates(repo, spec, pathspecs(repo, body.include));
  const files = all.slice(0, MAX_FILES);
  const result = await runWorker({ root: repo.root, mode: 'search', spec, replacement, limits: LIMITS, files }, SEARCH_MS);
  const done = result.done || { scanned: 0, skipped: { large: 0, binary: 0 }, truncated: false };
  return {
    files: result.files,
    matches: result.files.reduce((sum, f) => sum + f.count, 0),
    // Not everything was searched or listed: the numbers are a lower bound.
    truncated: done.truncated || result.timedOut || all.length > files.length,
    timedOut: result.timedOut,
    skipped: done.skipped
  };
}

// Replaces a file's content atomically, keeping its permissions. `existing` is its lstat.
async function writeFile(abs, content, existing) {
  const temporary = P.join(P.dirname(abs), `.ghostdev-replace-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fsp.writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    await fsp.chmod(temporary, existing.mode & 0o777);
    await renameRetry(temporary, abs);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

// What a replacement request names: [{ path, rev, except }].
async function replaceTargets(repo, list) {
  if (!Array.isArray(list) || !list.length || list.length > MAX_REPLACE_FILES) {
    throw repo.fail(400, `files must be a list of 1 to ${MAX_REPLACE_FILES} files`);
  }
  const targets = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.rev !== 'string') throw repo.fail(400, 'each file needs its path and rev');
    const except = item.except === undefined ? [] : item.except;
    if (!Array.isArray(except) || except.length > 100000 || !except.every((n) => Number.isInteger(n) && n >= 0)) {
      throw repo.fail(400, 'except must be a list of match indexes');
    }
    targets.push({ path: await clientPath(repo, item.path), rev: item.rev, except });
  }
  return targets;
}

// POST /git/replace { query, regex?, matchCase?, word?, replace, files: [{ path, rev, except? }] }
// `rev` is what the search said about the file: one that changed since is left alone.
async function replace(repo, body) {
  if (repo.ctx.app.cfg.filesRw === false) throw repo.fail(403, 'read-only mode', { code: 'files.readOnly', params: {} });
  const spec = specOf(repo, body);
  const replacement = replacementOf(repo, body.replace);
  const targets = await replaceTargets(repo, body.files);
  // Everything is worked out before anything is written: a pattern that runs out of time changes nothing.
  const result = await runWorker({ root: repo.root, mode: 'replace', spec, replacement, limits: LIMITS, files: targets }, REPLACE_MS);
  if (result.timedOut || !result.done) throw repo.fail(504, 'the replacement took too long: nothing was changed', { timedOut: true });
  if (result.done.tooMuch) throw repo.fail(413, 'too much text to replace at once: nothing was changed. Select fewer files');

  const skipped = result.skipped.slice();
  const files = [];
  for (const { path, content, count } of result.files) {
    try {
      const abs = await confine(repo.fail, repo.root, path);
      const existing = await lstatOrNull(abs);
      if (!existing || !existing.isFile()) { skipped.push({ path, reason: 'missing' }); continue; }
      await writeFile(abs, content, existing);
      files.push({ path, replaced: count });
    } catch (e) {
      skipped.push({ path, reason: 'failed' });
    }
  }
  return { ok: true, files, replaced: files.reduce((sum, f) => sum + f.replaced, 0), skipped };
}

module.exports = { search, replace, pathspecs, LIMITS };
