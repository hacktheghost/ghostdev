// Sending files in pieces (docs/files-drop.md). A piece that is lost on the way is sent again
// from where the server has it, so a tunnel, a phone between two networks or a server that
// restarts costs a piece and not the file.
import { ApiError, apiUrl, post, get } from '../core/api.js';

const SMALLEST = 512 * 1024, LARGEST = 8 * 1024 * 1024; // the relay's client holds one piece in memory
const PIECE_MS = 2500;        // what a piece should take: often enough for a moving bar
const STALL_MS = 45000;
const GIVE_UP_MS = 120000;    // without a byte getting through
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Cancelled extends Error {}
export class Unreadable extends Error { constructor(name) { super(name); this.file = name; } }

function sendPiece(url, blob, { onSent, onXhr }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    onXhr(xhr);
    let stalled = setTimeout(() => xhr.abort(), STALL_MS);
    const alive = () => { clearTimeout(stalled); stalled = setTimeout(() => xhr.abort(), STALL_MS); };
    const lost = () => { clearTimeout(stalled); reject(new ApiError('', 0)); };
    xhr.open('PUT', url);
    xhr.setRequestHeader('X-Ghostdev', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { alive(); onSent(e.loaded); };
    xhr.onerror = xhr.onabort = lost;
    xhr.onload = () => {
      clearTimeout(stalled);
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { /* a proxy's error page */ }
      if (xhr.status === 200 && data) resolve(data);
      else reject(new ApiError(data?.error || 'HTTP ' + xhr.status, data ? xhr.status : xhr.status === 413 ? 413 : 0, data));
    };
    xhr.send(blob);
  });
}

/**
 * One drop on its way: { run(), finish(options), cancel() }. `target` says for whom
 * ({ s } | { ws } | { request } | { dir }). onProgress({ sent, total, waiting }). run() and
 * finish() can be called again after a failure: they go on.
 */
export function createUpload(target, items, onProgress = () => {}) {
  const total = items.reduce((n, item) => n + item.file.size, 0);
  let id = null, have = [], piece = 1024 * 1024, xhr = null, cancelled = false;
  const sent = (extra = 0) => Math.min(total, have.reduce((n, x) => n + x, 0) + extra);
  const stop = () => { if (cancelled) throw new Cancelled('cancelled'); };

  async function one(n) {
    const { file, path } = items[n];
    let quiet = Date.now(), pause = 500;
    while (have[n] < file.size) {
      stop();
      const at = have[n], end = Math.min(file.size, at + piece), started = Date.now();
      try {
        const answer = await sendPiece(apiUrl('drops/chunk', { id, n, at }), file.slice(at, end), {
          onSent: (bytes) => onProgress({ sent: sent(Math.min(bytes, end - at)), total, waiting: false }), onXhr: (x) => { xhr = x; },
        });
        have[n] = answer.have;
        const took = Math.max(1, Date.now() - started);
        piece = Math.round(Math.min(LARGEST, Math.max(SMALLEST, piece * Math.min(2, Math.max(0.5, PIECE_MS / took)))));
        quiet = Date.now();
        pause = 500;
        onProgress({ sent: sent(), total, waiting: false });
      } catch (e) {
        stop();
        if (e.data?.code === 'drops.offset' && Number.isSafeInteger(e.data.have)) { have[n] = e.data.have; continue; }
        if (e.status !== 0 && e.data?.code !== 'fs.aborted') throw e;
        // A file that changed or went away meanwhile looks like a lost connection.
        try { await file.slice(at, at + 1).arrayBuffer(); } catch (err) { throw new Unreadable(path); }
        if (Date.now() - quiet > GIVE_UP_MS) throw e;
        onProgress({ sent: sent(), total, waiting: true });
        await wait(pause);
        pause = Math.min(8000, pause * 2);
        piece = SMALLEST;
        try { have[n] = (await get('drops/state', { id }, { timeout: 15000 })).files[n].have; } catch (err) { if (err.status) throw err; }
      }
    }
  }

  return {
    total,
    async run() {
      if (!id) {
        const begun = await post('drops/begin', { ...target, items: items.map((item) => ({ path: item.path, size: item.file.size })) }, { timeout: 60000 });
        id = begun.id;
        have = begun.files.map((f) => f.have);
      }
      stop();
      for (let n = 0; n < items.length; n++) await one(n);
    },
    finish: (options = {}) => post('drops/finish', { id, ...options }, { timeout: 120000 }),
    cancel() {
      cancelled = true;
      xhr?.abort();
      if (id) post('drops/cancel', { id }).catch(() => { /* the server forgets it by itself */ });
    },
  };
}
