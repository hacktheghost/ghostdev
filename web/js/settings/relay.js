// Remote access: the relay's state, pairing a phone with a QR code, and the phones that are
// paired. How it works: docs/remote-access.md.
import { h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { ago } from '../core/format.js';
import { subscribe } from '../core/live.js';
import { qrPath } from '../core/qr.js';
import { onLang, t } from '../i18n/index.js';
import { askDialog, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { closePopovers } from '../ui/menu.js';
import { fail, toast } from '../ui/toast.js';

const POLL_MS = 3000; // the event says it first; this is for when events do not arrive
const hostOf = (url) => { try { return new URL(url).host; } catch (e) { return url; } };
export const leftText = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function qrImage(link) {
  const { size, path } = qrPath(link);
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  const dark = document.createElementNS(NS, 'path');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', t('relay_qr'));
  svg.setAttribute('class', 'relay-qr');
  svg.setAttribute('shape-rendering', 'crispEdges');
  dark.setAttribute('d', path);
  svg.append(dark);
  return svg;
}

export function openRelay() {
  if (dialogShowing('relay-dialog')) return;
  const body = h('div', { class: 'form-body relay-body' });
  const dialog = createDialog('modal form-dialog', body);
  dialog.id = 'relay-dialog';
  dialog.prepend(dialogHead(t('relay'), dialog, 'relay-title'));
  dialog.setAttribute('aria-labelledby', 'relay-title');

  let view = null, code = null, drawn = '', busy = false;
  const left = h('p', { class: 'field-hint relay-left', role: 'timer' });

  const act = (fn) => async () => {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (e) { fail(e); }
    busy = false;
    await load();
  };
  const startPairing = act(async () => { code = await post('relay/pair'); });
  const stopPairing = act(async () => { code = null; await post('relay/pair/cancel'); });
  const unpair = (d) => act(async () => {
    if (await askDialog({ title: t('relay_unpairTitle', { name: d.name }), body: t('relay_unpairBody'), okLabel: t('relay_unpair'), danger: true })) await post('relay/revoke', { id: d.id });
  });
  const rotate = act(async () => {
    if (await askDialog({ title: t('relay_rotateTitle'), body: t('relay_rotateBody'), okLabel: t('relay_rotate'), danger: true })) { code = null; await post('relay/rotate'); }
  });

  function phone(d) {
    const self = d.id === view.self;
    return h('li', { class: 'relay-phone' },
      h('div', {}, h('strong', { text: d.name }), h('span', { class: 'field-hint', text: self ? t('relay_this') : d.connected ? t('relay_now') : t('relay_seen', { when: ago(d.seen) }) })),
      view.remote ? null : h('button', { type: 'button', class: 'btn', 'aria-label': t('relay_unpairName', { name: d.name }), text: t('relay_unpair'), onclick: unpair(d) }));
  }

  function pairing() {
    if (!code) return [h('button', { type: 'button', class: 'btn primary wide', id: 'relay-pair', text: t('relay_pair'), disabled: view.state !== 'online', onclick: startPairing })];
    return [
      h('p', { text: t('relay_scan') }), qrImage(code.link), left,
      h('div', { class: 'relay-actions' },
        h('button', { type: 'button', class: 'btn', id: 'relay-copy', text: t('relay_copy'), onclick: () => navigator.clipboard.writeText(code.link).then(() => toast(t('relay_copied')), fail) }),
        h('button', { type: 'button', class: 'btn', id: 'relay-cancel', text: t('cancel'), onclick: stopPairing }))
    ];
  }

  function render() {
    // Drawn again only when something changed: a poll must not take the focus from a button.
    const now = JSON.stringify([view, code]);
    if (now === drawn) return;
    drawn = now;
    const intro = h('p', { text: t('relay_intro') });
    if (!view.enabled) {
      body.replaceChildren(intro, h('p', { class: 'field-hint', id: 'relay-off', text: t('relay_offBody') }), view.problem ? h('p', { class: 'note', role: 'alert', text: t('relay_problem', { problem: view.problem }) }) : '');
      return;
    }
    const state = ['online', 'refused'].includes(view.state) ? view.state : 'connecting';
    body.replaceChildren(...[
      intro,
      h('p', { class: `relay-state is-${state}`, role: 'status', 'data-state': state, text: t('relay_' + state, { relay: hostOf(view.relay), problem: view.problem }) }),
      ...(view.remote ? [h('p', { class: 'field-hint', text: t('relay_remote') })] : pairing()),
      h('h3', { class: 'field-label', text: t('relay_phones') }),
      view.devices.length ? h('ul', { class: 'relay-phones' }, ...view.devices.map(phone)) : h('p', { class: 'field-hint', text: t('relay_none') }),
      h('p', { class: 'field-hint', text: t('relay_trust', { page: hostOf(view.page) }) }),
      view.remote ? null : h('button', { type: 'button', class: 'btn', id: 'relay-rotate', text: t('relay_rotate'), onclick: rotate })
    ].filter(Boolean));
    tick();
  }

  function tick() {
    if (!code) return;
    const ms = code.expires - Date.now();
    left.textContent = t('relay_left', { time: leftText(ms) });
    if (ms <= 0) { code = null; toast(t('relay_expired')); render(); }
  }

  async function load() {
    try { view = await get('relay', null, { timeout: 8000 }); } catch (e) { if (!view) { dialog.close(); fail(e); } return; }
    if (!dialog.isConnected) return;
    if (code && view.paired?.code === code.id) {
      const d = view.devices.find((x) => x.id === view.paired.device);
      code = null;
      toast(t('relay_paired', { name: d ? d.name : '' }));
    } else if (code && view.pairing?.id !== code.id) code = null; // replaced from another window
    render();
  }

  const timers = [setInterval(load, POLL_MS), setInterval(tick, 1000)];
  const off = [subscribe('relay', () => { load(); }), onLang(() => { drawn = ''; if (view) render(); })];
  dialog.addEventListener('close', () => {
    timers.forEach(clearInterval);
    off.forEach((fn) => fn());
    if (code) post('relay/pair/cancel').catch(() => {}); // the code is not on screen any more
  });
  openDialog(dialog);
  load();
}

/** Adds the button after `anchor`, in the settings popover. */
export function initRelay(anchor) {
  anchor.after(h('button', { type: 'button', class: 'btn wide', id: 'set-relay', 'data-i18n': 'relay', text: t('relay'), onclick: () => { closePopovers(); openRelay(); } }));
}
