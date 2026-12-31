// Every link out of the app and every download goes through here. A desktop shell can offer
// window.ghostdevShell = { openExternal(url), download(url, name), reveal(ticket), pickFolder(start),
// installUpdate(version) } to hand them to the system (the last one: app/update.js); in a browser, links open a new tab and downloads save as usual.
import { post } from './api.js';
import { isOwner } from './role.js';
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';

const shell = () => window.ghostdevShell;
const absolute = (url) => new URL(url, document.baseURI).href;

export function openExternal(url) {
  const href = absolute(url);
  if (!/^(https?|mailto):/i.test(href)) return;
  if (shell()?.openExternal) shell().openExternal(href);
  else window.open(href, '_blank', 'noopener,noreferrer');
}

export function download(url, name = '') {
  if (shell()?.download) {
    shell().download(absolute(url), name);
    return;
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.dataset.direct = '';
  document.body.append(a);
  a.click();
  a.remove();
}

// "Show in folder": only the desktop application can, and its server is always the one of this
// machine. The server checks the path and gives a ticket for it; the shell gets nothing else.
// `endpoint`: fs/reveal or drops/reveal.
// The Owner's: it opens a window on the machine of the server.
export const canReveal = () => isOwner() && typeof shell()?.reveal === 'function';
export async function reveal(endpoint, body) {
  try {
    const { ticket } = await post(endpoint, body);
    await shell().reveal(ticket);
  } catch (e) { toast(t('revealFailed', { error: e?.message || String(e) }), 'error'); }
}

// The system's own dialog for choosing a folder, which only the desktop application has: its
// server is on this machine, so what is chosen there is a folder here. Resolves its path, or null
// when it was cancelled; rejects when there is no dialog after all.
export const canPickFolder = () => isOwner() && typeof shell()?.pickFolder === 'function';
export const pickFolder = (start) => shell().pickFolder(start);

// Links anywhere in the app (panels included) that would leave it.
export function initExternalLinks() {
  document.addEventListener('click', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a || e.defaultPrevented || a.dataset.direct !== undefined) return;
    const url = new URL(a.href, document.baseURI);
    const isDownload = a.hasAttribute('download');
    if (!isDownload && url.origin === location.origin && a.target !== '_blank') return;
    e.preventDefault();
    if (isDownload) download(url.href, a.getAttribute('download'));
    else openExternal(url.href);
  });
}
