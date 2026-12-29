'use strict';
// Follows an append-only JSONL file: each read hands over the complete lines written since the
// last one. A line still being written (no newline yet) waits for the next read.
const fs = require('fs');
const fsp = fs.promises;

const CHUNK = 1 << 20;
const MAX_LINE = 32 << 20;
const OPEN = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

async function open(file) {
  const handle = await fsp.open(file, OPEN);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EINVAL' });
    return { handle, stat };
  } catch (e) {
    await handle.close();
    throw e;
  }
}

function createTail(file, { chunk = CHUNK, maxLine = MAX_LINE } = {}) {
  let offset = 0;   // where the first line not handed over yet starts
  let ident = null; // "dev:ino" of the file the offset belongs to

  // onLine(buffer | null, { offset, length }): null for a line longer than maxLine.
  // onReset(): the file is another one, or shorter than what was read: start over.
  // Returns { size, bytes, reset, ident }; null when there is no file.
  async function read({ onLine, onReset = () => {} }) {
    let opened;
    try { opened = await open(file); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    const { handle, stat } = opened;
    try {
      const now = `${stat.dev}:${stat.ino}`;
      let reset = false;
      if ((ident !== null && ident !== now) || stat.size < offset) {
        offset = 0;
        reset = true;
        onReset();
      }
      ident = now;
      const start = offset;
      const end = stat.size; // what a writer adds meanwhile is for the next read
      const buffer = Buffer.allocUnsafe(Math.min(chunk, Math.max(end - offset, 1)));
      let parts = [];
      let held = 0;       // bytes of the unfinished line seen so far
      let tooLong = false;
      for (let pos = offset; pos < end;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - pos), pos);
        if (!bytesRead) break;
        const data = buffer.subarray(0, bytesRead);
        let from = 0;
        for (let nl = data.indexOf(10, from); nl !== -1; nl = data.indexOf(10, from)) {
          const length = held + nl - from;
          const ref = { offset, length };
          if (tooLong || length > maxLine) onLine(null, ref);
          else if (length) onLine(parts.length ? Buffer.concat([...parts, data.subarray(from, nl)], length) : data.subarray(from, nl), ref);
          offset += length + 1;
          parts = [];
          held = 0;
          tooLong = false;
          from = nl + 1;
        }
        if (from < bytesRead) {
          held += bytesRead - from;
          if (held > maxLine) { tooLong = true; parts = []; }
          else parts.push(Buffer.from(data.subarray(from)));
        }
        pos += bytesRead;
      }
      return { size: end, bytes: offset - start, reset, ident };
    } finally {
      await handle.close();
    }
  }

  // The bytes of one line handed over earlier; null when the file is no longer that one.
  async function range({ offset: at, length }) {
    let opened;
    try { opened = await open(file); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    const { handle, stat } = opened;
    try {
      if (`${stat.dev}:${stat.ino}` !== ident || at + length > stat.size || length > maxLine) return null;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, at);
      return bytesRead === length ? buffer : null;
    } finally {
      await handle.close();
    }
  }

  return { read, range, offset: () => offset };
}

module.exports = { createTail, MAX_LINE };
