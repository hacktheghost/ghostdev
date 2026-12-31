// The preview browser: a tab next to the terminal that shows what a dev server of the workspace
// answers on a local port, framed from the preview origin. The frame is another origin, so
// ghostdev cannot read where its page goes: the bar shows, and back/forward walk, the addresses
// opened from the bar itself. "Pick element" does not change that: the proxy adds a script to
// the page, which tells this panel what the user pointed at (docs/SECURITY.md, preview proxy).
import { h, iconButton, setAttr, setText } from '../core/dom.js';
import { get as apiGet, post as apiPost } from '../core/api.js';
import { openExternal } from '../core/external.js';
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { copyWithToast } from '../ui/clipboard.js';
import { sendToAgent } from '../sessions/send.js';
import { sessionLabel } from '../sessions/labels.js';
import { pickFacts, pickPrompt, readPick } from '../orch/preview-pick.js';
import { button, isShown, stateBlock } from '../orch/ui.js';
import { errorText, failText } from '../orch/text.js';
import { WIDTHS, addressText, commandLabel, createHistory, parseAddress } from '../orch/preview-address.js';

const POLL_MS = 4000;
const PICK_WAIT_MS = 12000; // for the picker to say it runs in the reloaded page
// Scripts, forms and storage of its own origin, as in a tab; it cannot navigate ghostdev away.
const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads';
const SIZE = { w: 980, h: 720, minW: 340, minH: 300 };

const views = new Map();      // workspace id -> the open browser of that workspace
const remembered = new Map(); // workspace id -> { entry, width }, for the next time it opens

const widthLabel = (id) => (id === 'phone' ? t('or_widthPhone') : id === 'tablet' ? t('or_widthTablet') : t('or_widthDesktop'));

// Opens a port in a browser tab of its own, through a one-use ticket. False when it could not.
export async function openInNewTab(ws, port, path = '/', hash = '') {
  const desktop = !!window.ghostdevShell?.openExternal;
  // Opened inside the click, so a popup blocker lets it through; the address comes after.
  const w = desktop ? null : window.open('', '_blank');
  if (w) w.opener = null;
  else if (!desktop) { toast(t('or_popupBlocked'), 'error'); return false; }
  try {
    const { url } = await apiPost('preview/ticket', { ws, port, path }, { timeout: 15000 });
    if (desktop) openExternal(url + hash);
    else w.location.replace(url + hash);
    return true;
  } catch (e) {
    w?.close();
    failText(e);
    return false;
  }
}

function mount(container, wsId, first) {
  const saved = remembered.get(wsId) || {};
  const history = createHistory();
  let ports = null;     // what the workspace listens on; null until the first answer
  let proxy = true;     // the server has a preview origin
  let listError = null;
  let width = saved.width || 'desktop';
  let failure = null;   // why the address could not be opened
  let loading = false;
  let seq = 0;
  let listSeq = 0;
  let timer = null;
  let dead = false;
  // Picking an element: { stage: 'arming' | 'ready' | 'review', nonce, origin, frame, timer, found, port }.
  let pick = null;

  const back = iconButton('left', t('or_browserBack'), () => step(-1));
  const forward = iconButton('right', t('or_browserForward'), () => step(1));
  const reload = iconButton('refresh', t('or_browserReload'), () => load());
  const portSelect = h('select', { class: 'or-browser-port', 'aria-label': t('or_browserPort') });
  const address = h('input', {
    type: 'text', class: 'or-browser-path', 'aria-label': t('or_browserPath'), placeholder: '/',
    spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', inputmode: 'url', enterkeyhint: 'go',
  });
  const form = h('form', { class: 'or-browser-address' }, h('span', { class: 'or-browser-host', 'aria-hidden': 'true', text: 'localhost:' }), portSelect, address);
  const widthButtons = WIDTHS.map((w) => {
    const el = iconButton(w.icon, widthLabel(w.id), () => setWidth(w.id));
    el.dataset.width = w.id;
    return el;
  });
  const widths = h('div', { class: 'or-browser-widths', role: 'group', 'aria-label': t('or_browserWidth') }, widthButtons);
  const external = iconButton('or-external', t('or_browserNewTab'), () => {
    const at = history.current();
    if (at) openInNewTab(wsId, at.port, at.path, at.hash);
  });
  const picker = iconButton('or-pick', t('or_pick'), () => (pick ? dropPick() : startPick()), 'or-browser-pick');
  picker.title = t('or_pickHint');
  const bar = h('div', { class: 'or-browser-bar' }, h('div', { class: 'or-browser-nav' }, back, forward, reload), form, picker, widths, external);
  const note = h('p', { class: 'or-banner is-warn', role: 'status', hidden: true });
  const pickBar = h('div', { class: 'or-pick', hidden: true });
  const fill = h('div', { class: 'or-fill', hidden: true });
  const device = h('div', { class: 'or-browser-device' });
  const stage = h('div', { class: 'or-browser-stage' }, device);
  const root = h('div', { class: 'or-browser' }, bar, note, pickBar, fill, stage);
  container.append(root);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const entry = parseAddress(address.value, history.current()?.port ?? Number(portSelect.value));
    setAttr(address, 'aria-invalid', entry ? null : 'true');
    if (!entry) { toast(t('or_browserBadAddress'), 'error'); return; }
    address.blur();
    go(entry);
  });
  address.addEventListener('input', () => setAttr(address, 'aria-invalid', null));
  address.addEventListener('focus', () => address.select());
  portSelect.addEventListener('change', () => go({ port: Number(portSelect.value), path: '/', hash: '' }));

  function setWidth(id) {
    width = id;
    remember();
    render();
  }

  const remember = () => remembered.set(wsId, { entry: history.current(), width });

  function go(entry) {
    history.push(entry);
    remember();
    load();
  }

  function step(by) {
    if (!history.step(by)) return;
    remember();
    load();
  }

  // Every load asks for a new ticket: the frame's cookie may have gone with a server restart.
  // A new frame each time, so the browser's own history does not fill with the old ones.
  // `picking`: the page is loaded with the element picker in it.
  async function load({ picking = false } = {}) {
    const at = history.current();
    if (!at) { render(); return; }
    // The frame is about to be replaced: a pick that waits in it is over. One already under
    // review stays, it no longer needs the page.
    if (pick && !picking && pick.stage !== 'review') dropPick({ tell: false });
    const mine = ++seq;
    failure = null;
    loading = true;
    render();
    try {
      const { url, pick: nonce } = await apiPost('preview/ticket', { ws: wsId, port: at.port, path: at.path, embed: true, ...(picking ? { pick: true } : {}) }, { timeout: 15000 });
      if (dead || mine !== seq) return;
      const frame = h('iframe', {
        class: 'or-browser-frame', title: t('or_browserFrame', { port: at.port }), sandbox: SANDBOX,
        referrerpolicy: 'no-referrer', src: url + at.hash,
      });
      frame.addEventListener('load', () => {
        if (dead || mine !== seq) return;
        loading = false;
        render();
      });
      device.replaceChildren(frame);
      if (picking && pick) {
        if (!nonce) failPick();
        else Object.assign(pick, { nonce, origin: new URL(url).origin, frame, timer: setTimeout(failPick, PICK_WAIT_MS) });
      }
    } catch (e) {
      if (dead || mine !== seq) return;
      if (picking) dropPick({ tell: false });
      failure = e;
      loading = false;
      device.replaceChildren();
      refresh();
    }
    render();
  }

  // ---- pick element ----
  function startPick() {
    if (!history.current()) return;
    pick = { stage: 'arming', nonce: null, origin: null, frame: null, timer: null, found: null, port: history.current().port };
    load({ picking: true });
  }

  // Ends the pick; `tell` lets the picker in the page know, so that it lets go of the page.
  function dropPick({ tell = true } = {}) {
    if (!pick) return;
    const { frame, nonce, origin, stage: at } = pick;
    clearTimeout(pick.timer);
    pick = null;
    if (tell && at !== 'review' && nonce && frame?.contentWindow) {
      try { frame.contentWindow.postMessage({ ghostdevPick: 1, nonce, type: 'stop' }, origin); } catch (e) { /* the frame is gone */ }
    }
    render();
  }

  function failPick() {
    if (!pick || pick.stage !== 'arming') return;
    toast(t('or_pickFailed'), 'error');
    dropPick();
  }

  // What the frame says. Only while a pick waits, only from that frame, and never trusted for
  // more than text to show (orch/preview-pick.js): the page's own scripts can send the same.
  function onMessage(event) {
    if (!pick || pick.stage === 'review' || !pick.frame) return;
    const got = readPick(event, { origin: pick.origin, source: pick.frame.contentWindow, nonce: pick.nonce });
    if (!got) return;
    if (got.type === 'cancel') dropPick({ tell: false });
    else if (got.type === 'ready' && pick.stage === 'arming') {
      clearTimeout(pick.timer);
      pick.stage = 'ready';
      render();
    } else if (got.type === 'picked' && pick.stage === 'ready') {
      pick.stage = 'review';
      pick.found = got.pick;
      render();
    }
  }
  window.addEventListener('message', onMessage);
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !pick) return;
    e.preventDefault();
    e.stopPropagation();
    dropPick();
  });

  // The picked element, as the agent would get it, with room for what to do about it. Nothing
  // is sent before the button is pressed.
  function reviewPick() {
    const { found, port } = pick;
    const facts = pickFacts(found, { port });
    const noteBox = h('textarea', { class: 'or-pick-note', rows: '2', 'aria-label': t('or_pickNote'), placeholder: t('or_pickNote') });
    const message = () => pickPrompt(found, { port, note: noteBox.value });
    const send = button(t('or_pickSend'), async () => {
      send.disabled = true;
      try {
        const name = await sendToAgent(wsId, message(), { enter: true });
        toast(t('or_pickSent', { agent: sessionLabel(name) }));
        dropPick();
      } catch (e) {
        toast(e.message, 'error');
        send.disabled = false;
      }
    }, { kind: 'primary' });
    noteBox.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send.click();
    });
    return [
      h('div', { class: 'or-pick-head' }, h('h3', { text: t('or_pickTitle') }), h('span', { class: 'or-pick-warn', text: t('or_pickReview') })),
      h('dl', { class: 'or-pick-facts' },
        h('dt', { text: t('or_pickPage') }), h('dd', {}, h('code', { text: facts.page })),
        h('dt', { text: t('or_pickSelector') }), h('dd', {}, h('code', { text: facts.selector })),
        h('dt', { text: t('or_pickText') }), h('dd', { class: facts.text ? null : 'muted', text: facts.text || t('or_pickNoText') }),
        facts.html ? [h('dt', { text: t('or_pickHtml') }), h('dd', {}, h('pre', { class: 'or-pick-html', tabindex: '0', text: facts.html }))] : null),
      noteBox,
      h('div', { class: 'or-pick-actions' },
        button(t('cancel'), () => dropPick()),
        button(t('or_pickCopy'), () => copyWithToast(message())),
        send),
    ];
  }

  function renderPick() {
    setAttr(picker, 'aria-pressed', pick ? 'true' : 'false');
    pickBar.hidden = !pick;
    const shown = pick ? pick.stage : '';
    if (pickBar.dataset.stage === shown) return;
    pickBar.dataset.stage = shown;
    if (!pick) pickBar.replaceChildren();
    else if (pick.stage === 'review') {
      pickBar.replaceChildren(...reviewPick().flat());
      pickBar.querySelector('.or-pick-note').focus({ preventScroll: true });
    } else {
      pickBar.replaceChildren(
        h('span', { class: 'or-pick-status', role: 'status', text: pick.stage === 'arming' ? t('or_pickArming') : t('or_pickReady') }),
        button(t('cancel'), () => dropPick()));
    }
  }

  function renderPorts(at) {
    const list = (ports || []).map((p) => ({ port: p.port, label: [p.port, commandLabel(p.command)].filter(Boolean).join('\u2003') }));
    // The one on show stays in the list after its server stops.
    if (at && !list.some((p) => p.port === at.port)) list.unshift({ port: at.port, label: String(at.port) });
    const sig = list.map((p) => p.label).join('\n');
    if (portSelect.dataset.sig !== sig) {
      portSelect.dataset.sig = sig;
      portSelect.replaceChildren(...list.map((p) => h('option', { value: String(p.port), text: p.label })));
    }
    if (at && document.activeElement !== portSelect) portSelect.value = String(at.port);
    portSelect.disabled = !list.length;
  }

  function render() {
    const ws = store.workspace(wsId);
    const at = history.current();
    let blocked = null;
    if (!ws || ws.status === 'archived') blocked = [t('or_previewArchived'), 'empty'];
    else if (!proxy) blocked = [t('or_previewOff'), 'empty'];
    else if (failure) blocked = [errorText(failure), 'error'];
    else if (!at && !ports && listError) blocked = [errorText(listError), 'error'];
    else if (!at && !ports) blocked = [t('or_lookingPorts'), 'loading'];
    else if (!at) blocked = [t('or_noPorts'), 'empty'];
    fill.hidden = !blocked;
    stage.hidden = !!blocked;
    if (blocked) {
      const key = blocked.join('\n');
      if (fill.dataset.sig !== key) {
        fill.dataset.sig = key;
        fill.replaceChildren(stateBlock(blocked[0], {
          kind: blocked[1],
          detail: !at && ports && !ports.length && proxy ? t('or_noPortsHint') : '',
          actions: blocked[1] === 'error' ? [button(t('git_retry'), () => (at ? load() : refresh()))] : [],
        }));
      }
    }
    const usable = !!at && proxy && !!ws && ws.status !== 'archived';
    back.disabled = !history.canBack();
    forward.disabled = !history.canForward();
    reload.disabled = !usable;
    external.disabled = !usable;
    picker.disabled = !usable && !pick;
    renderPick();
    address.disabled = !proxy || (!at && !(ports && ports.length));
    renderPorts(at);
    if (document.activeElement !== address) address.value = addressText(at);
    for (const el of widthButtons) setAttr(el, 'aria-pressed', el.dataset.width === width ? 'true' : 'false');
    device.className = 'or-browser-device is-' + width;
    bar.classList.toggle('is-loading', loading);
    setAttr(stage, 'aria-busy', loading ? 'true' : null);
    // The server on show has stopped: say so above what is left of the page.
    const gone = !!at && !failure && !!ports && !ports.some((p) => p.port === at.port);
    note.hidden = !gone || !!blocked;
    setText(note, gone ? t('or_c_preview_notListening', { port: at.port }) : '');
  }

  async function refresh() {
    clearTimeout(timer);
    const ws = store.workspace(wsId);
    if (!ws || ws.status === 'archived') { render(); return; }
    const mine = ++listSeq;
    try {
      const next = await apiGet('preview/ports', { ws: wsId }, { timeout: 10000, expect: 'any' });
      if (dead || mine !== listSeq) return;
      ports = next.ports;
      proxy = next.proxy;
      listError = null;
      // Nothing on show yet: the first port found opens by itself.
      if (!history.current() && proxy && ports.length) { go({ port: ports[0].port, path: '/', hash: '' }); schedule(); return; }
    } catch (e) {
      if (dead || mine !== listSeq) return;
      listError = e;
    }
    render();
    schedule();
  }

  // Polled only while someone can see it.
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (dead) return;
      if (isShown(root) && !document.hidden) refresh();
      else schedule();
    }, POLL_MS);
  }

  const start = first || saved.entry;
  if (start) history.push(start);
  render();
  if (start) load();
  refresh();

  const view = {
    go,
    destroy() {
      dead = true;
      clearTimeout(timer);
      clearTimeout(pick?.timer);
      window.removeEventListener('message', onMessage);
      if (views.get(wsId) === view) views.delete(wsId);
      root.remove();
    },
  };
  views.set(wsId, view);
  return view;
}

// Shows the browser of the panel's workspace next to its terminal; `port` opens that port in it,
// at `at` ({ path, hash }) when given.
export function openBrowser(ctx, port, at = {}) {
  const id = ctx.workspace?.id;
  if (!id) return null;
  const want = port ? { port, path: at.path || '/', hash: at.hash || '' } : null;
  const open = views.get(id);
  const tab = ctx.openTab({
    type: 'browser', id, title: t('or_browser'), icon: 'or-globe', split: 'right', size: SIZE,
    mount: (el) => mount(el, id, want),
  });
  if (open && want) open.go(want);
  return tab;
}
