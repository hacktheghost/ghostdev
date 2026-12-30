// Shared pieces of the file explorer: the root, paths, and reading files.
import { get, apiUrl } from '../../core/api.js';
import { download as saveFile } from '../../core/external.js';
import { t } from '../../i18n/index.js';
import { toast } from '../../ui/toast.js';
import { subscribe } from '../../core/live.js';
import { toAbsolute, toRelative } from './paths.js';

export const EDIT_LIMIT = 2 * 1024 * 1024;
export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
export const BINARY_EXT = /\.(zip|gz|tgz|bz2|xz|7z|rar|tar|iso|img|bin|exe|dll|so|o|a|class|jar|pyc|wasm|pdf|docx?|xlsx?|pptx?|odt|mp[34]|m4a|mkv|mov|avi|webm|ogg|flac|wav|ttf|otf|woff2?|sqlite|db)$/i;

export const join = (a, b) => (a ? a + '/' + b : b);
export const parentOf = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));

// What the last listing said about the allowed folders; absolute paths are built from it.
export const info = { root: '', roots: [], rw: true };
// Another folder was allowed, or one no longer is: ask again before saying where something is.
let stale = false;
subscribe('roots', () => { stale = true; });

export async function list(path) {
  const data = await get('fs/list', { path });
  info.root = data.root || info.root;
  info.roots = data.roots || [];
  stale = false;
  info.rw = data.rw !== false;
  return data;
}

export async function ensureRoot() {
  if (!info.root || stale) await list('');
  return info.root;
}

export const absolute = (rel) => toAbsolute(info, rel);
// Absolute path to the explorer's own; null when it is in no allowed folder.
export const relative = (path) => toRelative(info, path);

export const readUrl = (rel, download) => apiUrl('fs/read', download ? { path: rel, dl: 1 } : { path: rel });

// A symlink that leaves the file root is listed as a file but the server refuses to read it.
export async function refused(rel, entry) {
  if (!entry?.link) return false;
  const res = await fetch(readUrl(rel), { method: 'HEAD', cache: 'no-store' }).catch(() => null);
  if (!res || res.ok) return false;
  toast(res.status === 403 ? t('linkOutside', { name: entry.name }) : 'HTTP ' + res.status, 'error');
  return true;
}

export async function download(rel, entry) {
  if (entry && await refused(rel, entry)) return;
  saveFile(readUrl(rel, true));
}

// Returns null for anything that would be damaged by a round trip through the textarea.
export async function readText(rel) {
  let res;
  try {
    res = await fetch(readUrl(rel), { cache: 'no-store' });
  } catch (e) {
    throw new Error(t('networkError'));
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error(data?.error || 'HTTP ' + res.status);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await res.arrayBuffer());
    return text.includes('\0') ? null : text;
  } catch (e) {
    return null;
  }
}
