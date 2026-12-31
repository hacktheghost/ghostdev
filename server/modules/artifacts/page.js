'use strict';
/*
 * How the files of an artifact reach a browser. An agent wrote them, so they are treated as the
 * page of a stranger: every answer carries `Content-Security-Policy: sandbox` without
 * allow-same-origin, which puts the document in an origin of its own. It has no cookies and no
 * storage of ghostdev, cannot read an answer of its API, cannot touch the page that frames it,
 * and what it requests is "cross-site" to the router, which refuses it. The policy also keeps
 * it from loading or sending anything outside its own address. See docs/artifacts.md.
 */
const { render, escape } = require('./markdown');

const TYPES = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
  md: 'text/plain; charset=utf-8', txt: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8', xml: 'text/plain; charset=utf-8'
};
const extension = (name) => { const m = /\.([A-Za-z0-9]{1,10})$/.exec(name); return m ? m[1].toLowerCase() : ''; };
const typeOf = (name) => TYPES[extension(name)] || 'application/octet-stream';
const isHtml = (name) => /^html?$/.test(extension(name));
const isImage = (name) => /^(png|jpe?g|gif|webp|avif|svg)$/.test(extension(name));
const isMarkdown = (name) => /^(md|markdown)$/.test(extension(name));

// The agent's own HTML: its scripts and styles run, in that origin apart, with nobody to talk to.
const CSP_HTML = "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "font-src 'self' data:; media-src 'self' data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
// The pages written here (Markdown, text, a picture): no script at all. Their links open a tab.
const CSP_PAGE = "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
// Any other file opened by itself, an SVG above all.
const CSP_FILE = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'";

const STYLE = `:root{color-scheme:light dark;--fg:#1c1e21;--dim:#5c6370;--bg:#fff;--soft:#f3f4f6;--line:#d9dce1;--link:#0b5cad}
@media (prefers-color-scheme:dark){:root{--fg:#e6e7ea;--dim:#a0a4ad;--bg:#0f1117;--soft:#1b1e25;--line:#33373f;--link:#8ab8ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere}
main{max-width:52rem;margin:0 auto;padding:1.5rem 1.25rem 3rem}h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.6em 0 .5em}main>:first-child{margin-top:0}
h1{font-size:1.8rem}h2{font-size:1.4rem;border-bottom:1px solid var(--line);padding-bottom:.25em}h3{font-size:1.15rem}h4,h5,h6{font-size:1rem}
a{color:var(--link)}code,pre{font:.875em/1.5 ui-monospace,Menlo,Consolas,monospace}code{background:var(--soft);padding:.1em .3em;border-radius:4px}
pre{background:var(--soft);padding:.8rem 1rem;border-radius:6px;overflow:auto;overflow-wrap:normal}pre code{background:none;padding:0;font-size:1em}
blockquote{margin:1em 0;padding:0 1em;border-left:3px solid var(--line);color:var(--dim)}img{max-width:100%;height:auto}hr{border:0;border-top:1px solid var(--line);margin:2em 0}
.table{overflow-x:auto}table{border-collapse:collapse}th,td{border:1px solid var(--line);padding:.35em .7em;text-align:left;vertical-align:top}th{background:var(--soft)}.center{text-align:center}.right{text-align:right}
li.task{list-style:none;margin-left:-1.3em}.raw{white-space:pre-wrap;background:none;padding:0;margin:0}.picture{display:grid;place-items:center;min-height:100vh;padding:1rem}
.none{display:grid;place-items:center;min-height:100vh;text-align:center;color:var(--dim);padding:1rem}`;

const shell = (title, body, lang = '') => `<!doctype html>
<html${lang ? ` lang="${lang}"` : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>${STYLE}</style></head><body>${body}</body></html>
`;

// The page of an artifact that is not HTML itself. text: what the file holds.
function pageFor(kind, { title, name, text }) {
  if (kind === 'image') return shell(title, `<div class="picture"><img src="${escape(encodeURIComponent(name))}" alt="${escape(title)}"></div>`);
  if (kind === 'markdown') return shell(title, `<main>${render(text)}</main>`);
  return shell(title, `<main><pre class="raw">${escape(text)}</pre></main>`);
}

// One answer for an address that never existed, a link that ended and one that was withdrawn.
const GONE = {
  en: 'There is nothing at this address. The link may have expired or been withdrawn.',
  es: 'No hay nada en esta dirección. Puede que el enlace haya caducado o se haya retirado.',
  pt: 'Não há nada neste endereço. O link pode ter expirado ou sido retirado.',
  fr: 'Il n’y a rien à cette adresse. Le lien a peut-être expiré ou été retiré.'
};
function gonePage(accept) {
  const lang = String(accept || '').split(',').map((l) => l.trim().slice(0, 2).toLowerCase()).find((l) => Object.hasOwn(GONE, l)) || 'en';
  return shell('404', `<div class="none"><p>${GONE[lang]}</p></div>`, lang);
}

function headers(res, csp) {
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=()');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  // A link that is withdrawn is gone: no copy stays behind, here or in a proxy.
  res.setHeader('Cache-Control', 'no-store');
  // Its own modules and fonts are requested from the origin apart. Whoever has the address may
  // read what is there anyway, and no cookie plays a part in it.
  res.setHeader('Access-Control-Allow-Origin', '*');
}

module.exports = { typeOf, extension, isHtml, isImage, isMarkdown, pageFor, gonePage, headers, CSP_HTML, CSP_PAGE, CSP_FILE };
