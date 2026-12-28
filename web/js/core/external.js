// Every link out of the app and every download goes through here. A desktop shell can offer
// window.ghostdevShell = { openExternal(url), download(url, name) } to hand them to the
// system; in a browser, links open a new tab and downloads save as usual.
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
