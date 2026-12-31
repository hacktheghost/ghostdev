// What the desktop application's update notice shows for what the server knows
// (server/modules/desktop.js). Pure: runs under node.

// The code of a failure, the server's or the application's -> its text.
const CAUSES = {
  'desktopUpdate.unreachable': 'upd_errUnreachable', 'desktopUpdate.manifest': 'upd_errAnswer', 'desktopUpdate.origin': 'upd_errAnswer', 'desktopUpdate.size': 'upd_errAnswer',
  'desktopUpdate.checksum': 'upd_errSignature', 'desktopUpdate.signature': 'upd_errSignature', 'desktopUpdate.disk': 'upd_errDisk', 'desktopUpdate.write': 'upd_errWrite',
  'desktopUpdate.notInstalled': 'upd_errInstall', 'desktopUpdate.notReady': 'upd_errNotReady', 'desktopUpdate.noKey': 'upd_byKey',
};
export const cause = (code) => CAUSES[code] || 'upd_errInstall';
const BY_HAND = { package: 'upd_byPackage', tooOld: 'upd_byOld', noKey: 'upd_byKey', unsigned: 'upd_byUnsigned', noPackage: 'upd_byNone', notPackaged: 'upd_howNone' };
const HOW = { 'windows-x64': 'upd_howSelf', 'linux-x64-appimage': 'upd_howSelf', 'linux-x64-deb': 'upd_howDeb', 'linux-x64-rpm': 'upd_howRpm' };
export const how = (kind) => HOW[kind] || 'upd_howNone';
export const replacesItself = (kind) => how(kind) === 'upd_howSelf';
const FIXED = { off: 'upd_fixedOff', notConfigured: 'upd_fixedNone', badAddress: 'upd_fixedBad' };
export const fixedText = (fixed) => FIXED[fixed] || null;

/**
 * The notice, or null when there is nothing to show:
 *   { kind, chip, version, why, act, link, skip, onQuit, news }
 * chip: its title. why: a text about what cannot be done or went wrong. act: the main button,
 * 'restart', 'download' or 'retry'. link: { text, url } to a file or page outside. skip: the text
 * of the button that turns this version down.
 */
export function notice(state) {
  const { update, news } = state || {};
  if (!update || update.skipped) return news ? { kind: 'done', chip: 'upd_done', version: news.version } : null;
  const { version, status, byHand, download, page } = update;
  const link = (text) => (download ? { text, url: download } : page ? { text: 'upd_page', url: page } : null);
  const base = { version, why: null, act: null, link: null, skip: 'upd_skip', onQuit: false, news: page };
  if (byHand) return { ...base, kind: 'byHand', chip: 'upd_available', why: BY_HAND[byHand] || 'upd_byNone', link: link('upd_installer'), news: download ? page : null };
  if (status === 'downloading') return { ...base, kind: 'downloading', chip: 'upd_downloading', skip: 'upd_cancel' };
  if (status === 'failed') return { ...base, kind: 'failed', chip: 'upd_failedChip', why: cause(update.failure.code), act: 'retry', link: link('upd_installer'), news: null };
  if (status === 'ready') return { ...base, kind: 'ready', chip: 'upd_ready', act: 'restart', onQuit: true };
  return { ...base, kind: 'available', chip: 'upd_available', act: 'download' };
}

/** What runs now and what an update does to it: the body of the question, or null for no question. */
export function question(update, statuses) {
  const n = statuses.length, busy = statuses.filter((s) => s === 'busy').length;
  if (!n) return null;
  if (update.sessions === 'end') return { key: 'upd_askEnd', params: { n, busy }, danger: true };
  return n === 1 ? { key: 'upd_askKeepOne', params: {}, danger: false } : { key: 'upd_askKeep', params: { n, busy }, danger: false };
}
