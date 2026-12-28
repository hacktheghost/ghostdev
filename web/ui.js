'use strict';
// Shared building blocks: DOM, API, settings, toasts, dialogs, menus, formatting.

(() => {
  const { t } = GD;
  const $ = (id) => document.getElementById(id);

  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
    }
    el.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function iconButton(name, label, onclick, extra = '') {
    return h('button', { type: 'button', class: ('iconbtn ' + extra).trim(), 'aria-label': label, title: label, onclick }, icon(name));
  }

  // ---- API ----
  async function api(path, { body, method = body ? 'POST' : 'GET', timeout } = {}) {
    const headers = {};
    if (method !== 'GET') headers['X-Ghostdev'] = '1';
    if (body) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch('api/' + path, {
        method, headers, cache: 'no-store',
        body: body ? JSON.stringify(body) : undefined,
        signal: timeout ? AbortSignal.timeout(timeout) : undefined,
      });
    } catch (e) {
      throw new Error(t('networkError'));
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data.error === 'string') {
      const err = new Error((data && data.error) || 'HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---- settings ----
  const LS_SETTINGS = 'ghost.dev.settings';
  const settings = { fontSize: null, notifications: false, sound: false, keybar: null, showHidden: false, filesWidth: 320 };
  try { Object.assign(settings, JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}')); } catch (e) { /* keep defaults */ }
  function saveSetting(key, value) {
    settings[key] = value;
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(settings)); } catch (e) { /* storage blocked */ }
  }

  // ---- toasts ----
  // A manual popover lives in the top layer, so notices stay visible above open dialogs.
  function toast(message, type = 'info') {
    const host = $('toasts');
    const note = h('div', { class: 'toast ' + type, role: type === 'error' ? 'alert' : 'status' },
      h('span', { text: message }),
      iconButton('x', t('dismiss'), () => dismiss()));
    const dismiss = () => {
      note.remove();
      if (!host.childElementCount && host.matches(':popover-open')) host.hidePopover();
    };
    host.append(note);
    while (host.childElementCount > 3) host.firstElementChild.remove();
    if (host.matches(':popover-open')) host.hidePopover();
    host.showPopover();
    setTimeout(dismiss, type === 'error' ? 7000 : 3000);
  }
  const fail = (err) => toast(err.message || String(err), 'error');

  // ---- dialogs ----
  let onDialogsClosed = () => {};
  function openDialog(dialog) {
    closeMenu();
    closePopovers();
    if (!dialog.open) dialog.showModal();
  }
  const anyDialogOpen = () => !!document.querySelector('dialog[open]');
  function wireDialog(dialog) {
    dialog.addEventListener('close', () => { if (!anyDialogOpen()) onDialogsClosed(); });
    // Clicking the backdrop targets the dialog element itself.
    dialog.addEventListener('pointerdown', (e) => {
      if (e.target === dialog && !dialog.dataset.sticky) dialog.close();
    });
  }

  function askDialog({ title, body, field, okLabel, danger }) {
    return new Promise((resolve) => {
      const input = field !== undefined ? h('input', { type: 'text', value: field, 'aria-label': title, spellcheck: 'false', autocapitalize: 'off' }) : null;
      let result = null;
      const form = h('form', { class: 'ask', method: 'dialog' },
        h('h2', { text: title }),
        body ? h('p', { text: body }) : null,
        input,
        h('div', { class: 'ask-actions' },
          h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }),
          h('button', { type: 'submit', class: 'btn ' + (danger ? 'danger' : 'primary'), text: okLabel || t('ok') })));
      form.addEventListener('submit', () => { result = input ? input.value.trim() : true; });
      const dialog = h('dialog', { class: 'modal small' }, form);
      document.body.append(dialog);
      wireDialog(dialog);
      dialog.addEventListener('close', () => { dialog.remove(); resolve(result); });
      openDialog(dialog);
      if (input) input.select();
      else form.querySelector(danger ? '.btn:not(.danger)' : '.btn.primary').focus();
    });
  }

  // ---- context menu ----
  let menu = null;
  function closeMenu(restoreFocus) {
    if (!menu) return;
    const { el, opener } = menu;
    menu = null;
    el.remove();
    if (restoreFocus && opener && opener.isConnected) opener.focus();
  }
  function openMenu(items, x, y) {
    closeMenu();
    closePopovers();
    const el = h('div', { class: 'menu', role: 'menu', popover: 'manual' });
    for (const item of items.filter(Boolean)) {
      if (item === '-') { el.append(h('hr')); continue; }
      el.append(h('button', {
        type: 'button', role: 'menuitem', class: item.danger ? 'danger' : '',
        disabled: item.disabled,
        onclick: () => { closeMenu(); item.action(); },
      }, icon(item.icon), h('span', { text: item.label })));
    }
    el.addEventListener('keydown', (e) => {
      const list = [...el.querySelectorAll('button:not(:disabled)')];
      const at = list.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') list[(at + 1) % list.length].focus();
      else if (e.key === 'ArrowUp') list[(at - 1 + list.length) % list.length].focus();
      else if (e.key === 'Escape' || e.key === 'Tab') closeMenu(true);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    menu = { el, opener: document.activeElement };
    document.body.append(el);
    el.showPopover();
    const box = el.getBoundingClientRect();
    el.style.left = Math.max(4, Math.min(x, window.innerWidth - box.width - 4)) + 'px';
    el.style.top = Math.max(4, Math.min(y, window.innerHeight - box.height - 4)) + 'px';
    el.querySelector('button:not(:disabled)').focus({ preventScroll: true });
  }
  function closePopovers() {
    for (const el of document.querySelectorAll('.pop:popover-open')) el.hidePopover();
  }
  document.addEventListener('pointerdown', (e) => { if (menu && !menu.el.contains(e.target)) closeMenu(); }, true);
  window.addEventListener('resize', () => closeMenu());
  // Clicks inside a terminal never reach this document; losing window focus is the only signal.
  window.addEventListener('blur', () => { closeMenu(); closePopovers(); });

  // Replaces `target` with a text field until Enter/blur (commit) or Escape (cancel).
  function inlineInput(target, value, label, onDone) {
    const input = h('input', { type: 'text', class: 'inline', value, 'aria-label': label, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const next = input.value.trim();
      input.replaceWith(target);
      onDone(commit && next && next !== value ? next : null);
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    for (const type of ['click', 'dblclick', 'pointerdown', 'contextmenu']) input.addEventListener(type, (e) => e.stopPropagation());
    input.addEventListener('blur', () => finish(true));
    target.replaceWith(input);
    input.focus();
    input.select();
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // Clipboard API is missing on plain-http LAN installs.
      const area = h('textarea', { class: 'offscreen', readonly: true });
      area.value = text;
      (document.querySelector('dialog[open]') || document.body).append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    }
  }

  // ---- formatting ----
  function duration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const [n, unit] = s < 60 ? [s, 'second'] : s < 3600 ? [s / 60, 'minute'] : s < 86400 ? [s / 3600, 'hour'] : [s / 86400, 'day'];
    return new Intl.NumberFormat(GD.lang(), { style: 'unit', unit, unitDisplay: 'narrow', maximumFractionDigits: 0 }).format(Math.floor(n));
  }
  function ago(ms) {
    const s = Math.round((ms - Date.now()) / 1000);
    const abs = Math.abs(s);
    const [n, unit] = abs < 60 ? [s, 'second'] : abs < 3600 ? [s / 60, 'minute'] : abs < 86400 ? [s / 3600, 'hour'] : abs < 2592000 ? [s / 86400, 'day'] : abs < 31536000 ? [s / 2592000, 'month'] : [s / 31536000, 'year'];
    return new Intl.RelativeTimeFormat(GD.lang(), { numeric: 'auto', style: 'narrow' }).format(Math.round(n), unit);
  }
  function bytes(n) {
    const units = ['B', 'K', 'M', 'G', 'T'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
    return (i && n < 10 ? n.toFixed(1) : Math.round(n)) + ' ' + units[i];
  }

  Object.assign(GD, {
    $, h, icon, iconButton, api, settings, saveSetting, toast, fail,
    openDialog, wireDialog, anyDialogOpen, askDialog, openMenu, closeMenu, closePopovers, inlineInput, copyText,
    duration, ago, bytes,
    set onDialogsClosed(fn) { onDialogsClosed = fn; },
    coarsePointer: window.matchMedia('(pointer: coarse)'),
  });
})();
