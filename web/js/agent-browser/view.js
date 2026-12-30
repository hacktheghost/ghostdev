// The browser of a workspace, live: its tabs, a bar, who is driving, and the page as the
// browser on the server paints it. Watching is all a view does until the user takes over; from
// then on mouse, touch and keyboard go to the page and the agent's commands are refused.
import { h, icon, iconButton, reconcile, setAttr, setText } from '../core/dom.js';
import { apiUrl, get, post } from '../core/api.js';
import * as store from '../core/store.js';
import { has, t } from '../i18n/index.js';
import { fail } from '../ui/toast.js';
import { askDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { button, stateBlock } from '../orch/ui.js';
import { openBrowser } from '../panels/preview-browser.js';
import {
  HOLD_MS, KEYS, createOutbox, createTouch, driver, editInput, errorKey, fit, glideStep, keyInput, lastAction, localPage, modsOf, pointIn, shownUrl, sizeFor,
} from './model.js';

const HIDE_MS = 400;        // out of sight for so long: the picture is no longer asked for
const SEED = '\u00a0\u00a0'; // the hidden field is never empty, so Backspace always says something
const SIZES = { desktop: '1280x800', tablet: '820x1180', phone: '390x844' };
const BUTTONS = ['left', 'middle', 'right'];
const coarse = window.matchMedia('(pointer: coarse)');

const say = (e) => { const said = errorKey(e, has); return said ? t(said.key, said.vars) : e?.error || e?.message || String(e); };

/*
 * createView(container, { ctx, large }) -> { setWorkspace(ctx), destroy() }. `large` is the tab
 * next to the terminal; the panel offers to open it.
 */
export function createView(container, { ctx, large = false, openLarge = null }) {
  let current = ctx;
  let ws = ctx.workspace;
  let source = null, viewer = null, state = null, lost = false, problem = null;
  let seen = false, dead = false, hideTimer = null, retryTimer = null;
  let drove = false;       // this view was driving when its stream ended
  let fresh = false;       // the address typed next opens in a new tab
  let working = 0;         // requests of the bar under way
  let page = { width: 1280, height: 800 };
  let painted = false;

  // ---- parts ----

  const tabs = h('div', { class: 'ab-tabs', role: 'tablist', 'aria-label': t('ab_tabs') });
  const addTab = iconButton('plus', t('ab_newTab'), () => { fresh = true; address.value = ''; address.focus(); });
  const strip = h('div', { class: 'ab-strip' }, tabs, addTab);
  const back = iconButton('left', t('ab_back'), () => act({ do: 'back' }));
  const forward = iconButton('right', t('ab_forward'), () => act({ do: 'forward' }));
  const reload = iconButton('refresh', t('ab_reload'), () => act({ do: 'reload' }));
  const address = h('input', { type: 'text', class: 'ab-address', inputmode: 'url', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go', 'aria-label': t('ab_address'), placeholder: t('ab_addressHint') });
  const more = iconButton('dots', t('ab_more'), (e) => openMenu(menu(), e.currentTarget));
  const bar = h('form', { class: 'ab-bar' }, h('div', { class: 'ab-nav' }, back, forward, reload), address, more);

  const who = h('strong', { class: 'ab-who' });
  const what = h('span', { class: 'ab-what' });
  const takeButton = button(t('ab_take'), () => control(true), { kind: 'or-mini primary ab-take' });
  const backButton = button(t('ab_handBack'), () => control(false), { kind: 'or-mini primary ab-hand-back' });
  const drive = h('div', { class: 'ab-drive' }, h('span', { class: 'ab-light', 'aria-hidden': 'true' }), h('p', { class: 'ab-line', role: 'status' }, who, what), takeButton, backButton);
  const problemBar = h('p', { class: 'ab-problem', role: 'alert', hidden: true });

  const canvas = h('canvas', { class: 'ab-canvas', role: 'img', 'aria-label': t('ab_picture') });
  const field = h('textarea', { class: 'ab-field', 'aria-label': t('ab_typeHere'), autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', rows: '1', tabindex: '-1' });
  const stage = h('div', { class: 'ab-stage' }, field, canvas);
  const fill = h('div', { class: 'ab-fill or-fill', hidden: true });

  const dialogText = h('p', { class: 'ab-dialog-text' });
  const dialogTitle = h('strong', {});
  const dialogInput = h('input', { type: 'text', 'aria-label': t('ab_dialog') });
  const cancelButton = button(t('ab_cancel'), () => answer(false));
  const dialog = h('form', { class: 'ab-dialog', role: 'alertdialog', 'aria-label': t('ab_dialog'), hidden: true }, dialogTitle, dialogText, dialogInput,
    h('div', { class: 'ab-dialog-actions' }, cancelButton, h('button', { type: 'submit', class: 'btn primary', text: t('ab_ok') })));

  // Keys an on-screen keyboard does not have, and the way to open it.
  const keyboard = button(t('ab_keyboard'), () => { if (document.activeElement === field) field.blur(); else field.focus({ preventScroll: true }); }, { kind: 'or-mini', icon: 'keyboard' });
  const key = (name, label, sprite) => h('button', { type: 'button', class: 'btn or-mini ab-key', 'aria-label': name, onclick: () => outbox.push(KEYS[name]) }, sprite ? icon(sprite) : label);
  const keys = h('div', { class: 'ab-keys', role: 'group', 'aria-label': t('ab_keys'), hidden: true }, keyboard, key('Tab', 'Tab'), key('Escape', 'Esc'), key('ArrowLeft', '', 'left'), key('ArrowUp', '', 'up'), key('ArrowDown', '', 'down'), key('ArrowRight', '', 'right'));
  // The keyboard on screen stays while its helpers are tapped.
  keys.addEventListener('pointerdown', (e) => { if (document.activeElement === field) e.preventDefault(); });

  const root = h('div', { class: 'ab-view' + (large ? ' is-large' : '') }, strip, bar, drive, problemBar, h('div', { class: 'ab-main' }, stage, fill, dialog), keys);
  container.append(root);

  // ---- requests ----

  const failed = (e) => {
    // The stream was replaced meanwhile, or the browser is gone: the next state says so.
    if (['browser.noViewer', 'browser.notDriving', 'browser.archived'].includes(e?.data?.code)) return;
    if (e?.data?.code === 'browser.blocked' || !e?.data?.code?.startsWith?.('browser.')) { problem = say(e); render(); } else fail({ message: say(e) });
  };
  const send = (path, body, options) => post('browser/' + path, { ws: ws.id, viewer, ...body }, options);
  const outbox = createOutbox((events) => send('input', { events }), failed);

  async function act(body) {
    if (!viewer) return false;
    working++;
    problem = null;
    render();
    try {
      await send('do', body, { timeout: 60000 });
      return true;
    } catch (e) { failed(e); return false; } finally { working--; render(); }
  }
  async function control(take) {
    if (!viewer) return;
    outbox.clear();
    problem = null;
    try { await send('control', { take }); } catch (e) { failed(e); return; }
    if (take && !coarse.matches) field.focus({ preventScroll: true });
  }
  const answer = (accept) => act({ do: 'dialog', accept, text: dialogInput.value });

  bar.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = address.value.trim();
    if (!url) return;
    const starting = !state?.running;
    // A page opened by hand on a phone is made for it; the agent keeps the size it chose.
    const body = { do: 'open', url, fresh: fresh && !starting, ...(starting && coarse.matches ? { size: sizeFor(stageBox()) } : {}) };
    address.blur();
    if (await act(body)) fresh = false;
  });
  address.addEventListener('focus', () => address.select());
  address.addEventListener('blur', () => { if (!address.value.trim()) fresh = false; render(); });
  address.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); fresh = false; address.value = shownUrl(activeTab()?.url); address.blur(); } });
  dialog.addEventListener('submit', (e) => { e.preventDefault(); answer(true); });

  function menu() {
    const running = !!state?.running;
    const size = running ? `${state.viewport.width}x${state.viewport.height}` : '';
    const local = running ? localPage(activeTab()?.url) : null;
    const sizeItem = (label, value) => ({ label, checked: size === value, disabled: !running, action: () => act({ do: 'size', size: value }) });
    return [
      openLarge && { label: t('ab_large'), icon: 'split-right', action: openLarge },
      local && { label: t('ab_pick'), icon: 'or-pick', action: () => openBrowser(current, local.port, local) },
      '-', { header: t('ab_size') },
      sizeItem(t('ab_sizeDesktop'), SIZES.desktop), sizeItem(t('ab_sizeTablet'), SIZES.tablet), sizeItem(t('ab_sizePhone'), SIZES.phone), sizeItem(t('ab_sizeFit'), sizeFor(stageBox())),
      '-',
      { label: t('ab_stop'), icon: 'x', disabled: !running, action: () => stop(false) },
      { label: t('ab_forget'), icon: 'trash', danger: true, action: () => stop(true) },
    ];
  }
  async function stop(forget) {
    if (forget && !(await askDialog({ title: t('ab_forgetTitle'), body: t('ab_forgetBody'), okLabel: t('ab_forgetDo'), danger: true }))) return;
    try { await post('browser/stop', { ws: ws.id, forget }); } catch (e) { failed(e); }
  }

  // ---- the stream ----

  const usable = () => !!ws && ws.status !== 'archived' && !store.isTemp(ws.id);

  function connect() {
    clearTimeout(retryTimer);
    if (source || dead || !seen || !usable()) return;
    const width = Math.min(1600, Math.max(480, Math.round(stageBox().width * Math.min(2, window.devicePixelRatio || 1))));
    const mine = source = new EventSource(apiUrl('browser/stream', { ws: ws.id, w: width }));
    const on = (type, fn) => mine.addEventListener(type, (e) => { if (source === mine) fn(JSON.parse(e.data)); });
    on('hello', (d) => {
      const again = drove;
      viewer = d.viewer;
      lost = drove = false;
      drawnUpTo = 0;
      // The connection was cut while the user was driving: this view goes on as itself.
      if (again) control(true);
    });
    on('state', (next) => {
      const was = driver(state, viewer);
      state = next;
      if (state.running && state.viewport) page = { width: state.viewport.width, height: state.viewport.height };
      if (was === 'you' && driver(state, viewer) !== 'you') release();
      render();
    });
    on('frame', frame);
    mine.addEventListener('error', () => {
      if (source !== mine) return;
      drove = drove || driver(state, viewer) === 'you';
      viewer = null;
      lost = true;
      if (mine.readyState === EventSource.CLOSED) {
        // Refused, not cut: ask again for the reason.
        source = null;
        const id = ws.id;
        get('browser/status', { ws: id }).then(() => { problem = null; }, (e) => { if (ws?.id === id) problem = say(e); }).then(() => { if (!dead) { render(); retryTimer = setTimeout(connect, 3000); } });
      }
      render();
    });
    render();
  }
  function disconnect() {
    clearTimeout(retryTimer);
    if (source) source.close();
    drove = driver(state, viewer) === 'you';
    source = null;
    viewer = null;
    waiting = null;
  }
  function look() {
    const now = onScreen && !document.hidden;
    clearTimeout(hideTimer);
    if (now) { seen = true; connect(); } else hideTimer = setTimeout(() => { seen = false; disconnect(); }, HIDE_MS);
  }
  let onScreen = false;
  const watcher = new IntersectionObserver((entries) => { onScreen = entries[entries.length - 1].isIntersecting; look(); });
  watcher.observe(root);
  document.addEventListener('visibilitychange', look);

  // ---- the picture ----

  const pen = canvas.getContext('2d', { alpha: false });
  let waiting = null, drawing = false, drawnUpTo = 0, telling = false;

  // Only the newest frame is drawn; what was drawn is reported, which is what asks for more.
  function frame(d) { waiting = d; if (!drawing) draw(); }
  async function draw() {
    drawing = true;
    while (waiting) {
      const d = waiting;
      waiting = null;
      try {
        const bytes = Uint8Array.from(atob(d.data), (c) => c.charCodeAt(0));
        const picture = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        if (canvas.width !== picture.width || canvas.height !== picture.height) { canvas.width = picture.width; canvas.height = picture.height; }
        pen.drawImage(picture, 0, 0);
        picture.close();
        if (!painted) { painted = true; render(); }
      } catch (e) { /* a broken frame: the next one comes */ }
      drawnUpTo = d.seq;
      tellDrawn();
    }
    drawing = false;
  }
  async function tellDrawn() {
    if (telling) return;
    telling = true;
    for (let told = 0; viewer && told !== drawnUpTo;) {
      told = drawnUpTo;
      await send('drawn', { seq: told }).catch(() => {});
    }
    telling = false;
  }

  const stageBox = () => { const { width, height } = stage.getBoundingClientRect(); return width && height ? { width, height } : { width: 390, height: 600 }; };
  let scale = 1, restingScale = 0, focusY = 0.5;
  function layout() {
    const box = stageBox();
    const typing = coarse.matches && document.activeElement === field;
    const at = fit(box, page, { keep: typing ? restingScale : 0, focus: focusY });
    scale = at.scale || 1;
    if (!typing) restingScale = scale;
    Object.assign(canvas.style, { width: at.width + 'px', height: at.height + 'px', transform: `translate(${at.left}px, ${at.top}px)` });
  }
  const sizes = new ResizeObserver(layout);
  sizes.observe(stage);

  // ---- input ----

  const driving = () => driver(state, viewer) === 'you' && !state.dialog;
  const place = (e) => pointIn(canvas.getBoundingClientRect(), e.clientX, e.clientY);
  const nudge = () => { drive.classList.remove('is-asking'); void drive.offsetWidth; drive.classList.add('is-asking'); };

  let pressed = null; // { id, button } of the mouse or pen
  let lastClick = { time: 0, x: 0, y: 0, count: 0 };
  let finger = null, holdTimer = null, gliding = 0;
  const touch = createTouch({ scale: () => scale });

  function glide(from) {
    let last = performance.now(), now = from;
    const step = (time) => {
      if (!gliding || !driving()) { gliding = 0; return; }
      const next = glideStep(now, Math.max(1, time - last));
      last = time;
      now = next.glide;
      outbox.push(next.input);
      gliding = now ? requestAnimationFrame(step) : 0;
    };
    gliding = requestAnimationFrame(step);
  }
  const stopGlide = () => { cancelAnimationFrame(gliding); gliding = 0; };
  const fingerAt = (e) => { const p = place(e); return p && { x: p.x, y: p.y, px: e.clientX, py: e.clientY, time: e.timeStamp }; };

  stage.addEventListener('pointerdown', (e) => {
    const p = place(e);
    if (!state?.running || !p) return;
    if (!driving()) { if (p.inside) nudge(); return; }
    if (!p.inside) return;
    e.preventDefault();
    focusY = p.y;
    if (e.pointerType === 'touch') {
      stopGlide();
      if (finger !== null) return; // one finger drives
      finger = e.pointerId;
      stage.setPointerCapture(e.pointerId);
      touch.down(fingerAt(e));
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => { outbox.push(touch.hold()); navigator.vibrate?.(10); }, HOLD_MS);
      return;
    }
    field.focus({ preventScroll: true });
    if (pressed) return;
    const near = e.timeStamp - lastClick.time < 450 && Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) < 5;
    lastClick = { time: e.timeStamp, x: e.clientX, y: e.clientY, count: near ? Math.min(3, lastClick.count + 1) : 1 };
    pressed = { id: e.pointerId, button: BUTTONS[e.button] || 'left' };
    stage.setPointerCapture(e.pointerId);
    outbox.push([{ t: 'down', x: p.x, y: p.y, button: pressed.button, clicks: lastClick.count, mods: modsOf(e) }]);
  });
  stage.addEventListener('pointermove', (e) => {
    if (!driving()) return;
    if (e.pointerType === 'touch') {
      if (e.pointerId !== finger) return;
      const input = touch.move(fingerAt(e));
      if (touch.mode() !== 'maybe') clearTimeout(holdTimer);
      outbox.push(input);
      return;
    }
    const p = place(e);
    if (p && (p.inside || pressed)) outbox.push([{ t: 'move', x: p.x, y: p.y, mods: modsOf(e), ...(pressed ? { button: pressed.button } : {}) }]);
  });
  const lift = (e, cancelled) => {
    if (e.pointerType === 'touch') {
      if (e.pointerId !== finger) return;
      finger = null;
      clearTimeout(holdTimer);
      const p = fingerAt(e);
      if (cancelled || !driving()) { outbox.push(touch.cancel(p)); return; }
      const end = touch.up(p);
      outbox.push(end.input);
      if (end.glide) glide(end.glide);
      return;
    }
    if (!pressed || pressed.id !== e.pointerId) return;
    const p = place(e), was = pressed.button;
    pressed = null;
    if (driving() && p) outbox.push([{ t: 'up', x: p.x, y: p.y, button: was, clicks: lastClick.count, mods: modsOf(e) }]);
  };
  stage.addEventListener('pointerup', (e) => lift(e, false));
  stage.addEventListener('pointercancel', (e) => lift(e, true));
  // The press itself would take the focus from the field that receives the keys.
  stage.addEventListener('mousedown', (e) => { if (driving()) e.preventDefault(); });
  stage.addEventListener('contextmenu', (e) => { if (state?.running) e.preventDefault(); });
  stage.addEventListener('wheel', (e) => {
    if (!driving()) return;
    e.preventDefault();
    const p = place(e);
    if (!p?.inside) return;
    const unit = (e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? page.height : 1) / (e.deltaMode ? 1 : Math.max(scale, 0.25));
    outbox.push([{ t: 'wheel', x: p.x, y: p.y, dx: e.deltaX * unit, dy: e.deltaY * unit, mods: modsOf(e) }]);
  }, { passive: false });

  // Keys go through a field nobody sees: it is what makes a phone show its keyboard, and what
  // input methods write into.
  let held = SEED;
  const reseed = () => { held = SEED; field.value = SEED; field.setSelectionRange(SEED.length, SEED.length); };
  for (const type of ['keydown', 'keyup']) {
    field.addEventListener(type, (e) => {
      if (!driving()) return;
      if (e.key === 'Escape' && e.shiftKey) { if (type === 'keydown') { e.preventDefault(); backButton.focus(); } return; }
      e.stopPropagation();
      const input = keyInput(e, type === 'keydown');
      if (!input) return;
      e.preventDefault();
      stopGlide();
      outbox.push([input]);
    });
  }
  field.addEventListener('input', (e) => {
    if (!driving()) { reseed(); return; }
    outbox.push(editInput(held, field.value));
    held = field.value;
    if (!e.isComposing && (held.length > 200 || held.length < SEED.length || /\n/.test(held))) reseed();
  });
  field.addEventListener('compositionend', () => { if (held.length > 200) reseed(); });
  field.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain').replace(/\r\n?/g, '\n').slice(0, 20000);
    if (text && driving()) outbox.push([{ t: 'text', text }]);
  });
  field.addEventListener('focus', () => { reseed(); stage.classList.add('has-keys'); render(); });
  field.addEventListener('blur', () => { stage.classList.remove('has-keys'); layout(); render(); });

  function release() {
    stopGlide();
    clearTimeout(holdTimer);
    finger = null;
    pressed = null;
    outbox.clear();
    if (document.activeElement === field) field.blur();
  }

  // ---- painting the rest ----

  const activeTab = () => state?.tabs?.find((tab) => tab.id === state.active) || null;

  function renderTabs() {
    strip.hidden = !state?.running;
    reconcile(tabs, state?.running ? state.tabs : [], (tab) => tab.id, () => {
      const label = h('span', {});
      const node = { id: '' };
      node.main = h('button', { type: 'button', role: 'tab', class: 'ab-tab-main', onclick: () => { if (node.id !== state?.active) act({ do: 'tab', tab: node.id }); } }, label);
      node.x = iconButton('x', '', () => act({ do: 'closeTab', tab: node.id }), 'ab-tab-x');
      node.label = label;
      node.el = h('div', { class: 'ab-tab', role: 'presentation' }, node.main, node.x);
      return node;
    }, (node, tab) => {
      const name = tab.title || shownUrl(tab.url).replace(/^https?:\/\//, '') || t('ab_blank');
      node.id = tab.id;
      setText(node.label, name);
      setAttr(node.main, 'title', shownUrl(tab.url) || name);
      setAttr(node.main, 'aria-selected', tab.id === state.active ? 'true' : 'false');
      for (const [what2, text] of [['aria-label', t('ab_closeTab', { name })], ['title', t('ab_closeTab', { name })]]) setAttr(node.x, what2, text);
      node.el.classList.toggle('is-active', tab.id === state.active);
      node.el.classList.toggle('is-loading', !!tab.loading);
    });
  }

  function renderDrive(mode) {
    drive.hidden = !state?.running;
    drive.dataset.mode = root.dataset.mode = mode;
    const last = lastAction(state?.last);
    const lastText = last ? last.text || t(last.key, last.vars) : '';
    setText(who, t({ you: 'ab_youDrive', other: 'ab_otherDrives', agent: 'ab_agentDrives' }[mode] || 'ab_agentIdle'));
    setText(what, mode === 'you' ? t('ab_youDriveHint') : mode === 'other' ? '' : lastText);
    setAttr(what, 'title', what.textContent || null);
    takeButton.hidden = mode === 'you';
    setText(takeButton.lastElementChild, t(mode === 'other' ? 'ab_takeHere' : 'ab_take'));
    backButton.hidden = mode !== 'you';
    takeButton.disabled = backButton.disabled = !viewer;
  }

  function renderFill(mode) {
    let show = null;
    if (!ws) show = [t('ab_noWorkspace')];
    else if (ws.status === 'archived') show = [t('ab_archived')];
    else if (mode === 'loading') show = problem ? null : [t('ab_loading'), 'loading'];
    else if (mode === 'starting' || (mode === 'closed' && working)) show = [t('ab_starting'), 'loading'];
    else if (mode === 'unavailable') show = [t('ab_none'), 'empty', t('ab_none_' + (state.reason || 'missing'))];
    else if (mode === 'closed') show = [t(state.ended === 'idle' ? 'ab_closedIdle' : 'ab_closed'), 'empty', state.last?.verb === 'memory' && state.ended ? t('ab_did_memory', { target: state.last.target }) : t('ab_closedHint')];
    fill.hidden = !show;
    stage.classList.toggle('is-empty', !!show || !painted);
    if (!show) return;
    const sig = show.join('|');
    if (fill.dataset.sig === sig) return;
    fill.dataset.sig = sig;
    fill.replaceChildren(stateBlock(show[0], { kind: show[1], detail: show[2] || '', art: show[1] === 'empty' ? 'browser-empty' : null }));
  }

  let dialogSig = '';
  function render() {
    if (dead) return;
    const mode = driver(state, viewer);
    const running = !!state?.running;
    if (!running) painted = false;
    const tab = activeTab();
    renderTabs();
    renderDrive(mode);
    renderFill(mode);
    const can = !!viewer && !working;
    back.disabled = !can || !running || !state.history?.back;
    forward.disabled = !can || !running || !state.history?.forward;
    reload.disabled = !can || !running;
    addTab.disabled = !can;
    more.disabled = !ws || !state;
    address.disabled = !viewer || mode === 'unavailable';
    if (document.activeElement !== address && !fresh && !working) address.value = shownUrl(tab?.url);
    bar.classList.toggle('is-loading', !!working || !!tab?.loading);
    const trouble = problem || (lost && ws ? t('ab_retrying') : '');
    problemBar.hidden = !trouble;
    setText(problemBar, trouble);
    keys.hidden = !(mode === 'you' && coarse.matches);
    setAttr(keyboard, 'aria-pressed', document.activeElement === field ? 'true' : 'false');
    field.disabled = mode !== 'you';
    // A dialog stops the page until somebody answers; the agent's are answered by themselves.
    const ask = mode === 'you' ? state.dialog : null;
    dialog.hidden = !ask;
    const sig = ask ? ask.type + ask.message : '';
    if (sig !== dialogSig) {
      dialogSig = sig;
      if (ask) {
        setText(dialogTitle, t(ask.type === 'beforeunload' ? 'ab_dialogLeave' : 'ab_dialog'));
        setText(dialogText, ask.message);
        dialogInput.hidden = ask.type !== 'prompt';
        dialogInput.value = ask.value || '';
        cancelButton.hidden = ask.type === 'alert';
        (ask.type === 'prompt' ? dialogInput : dialog.querySelector('[type="submit"]')).focus({ preventScroll: true });
      }
    }
    layout();
  }

  render();

  return {
    setWorkspace(next) {
      const changed = next.workspace?.id !== ws?.id || next.workspace?.status !== ws?.status;
      current = next;
      if (!changed) return;
      if (driver(state, viewer) === 'you') control(false);
      release();
      disconnect();
      ws = next.workspace;
      state = problem = null;
      drove = lost = painted = fresh = false;
      render();
      connect();
    },
    destroy() {
      if (driver(state, viewer) === 'you') control(false);
      release();
      dead = true;
      disconnect();
      clearTimeout(hideTimer);
      watcher.disconnect();
      sizes.disconnect();
      document.removeEventListener('visibilitychange', look);
      root.remove();
    },
  };
}
