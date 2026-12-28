// Right panel: the ports the dev servers of this workspace listen on, and opening one through
// the preview origin. Always in a new tab, with a one-use ticket; never framed.
import { h, reconcile, setAttr, setText } from '../core/dom.js';
import { post as apiPost } from '../core/api.js';
import { openExternal } from '../core/external.js';
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { button, isShown, stateBlock } from '../orch/ui.js';
import { errorText, failText } from '../orch/text.js';
import strings from '../i18n/orch.js';

const POLL_MS = 4000;

function mount(container, ctx) {
  let ws = ctx.workspace;
  let data = null;
  let error = null;
  let timer = null;
  let seq = 0;
  let dead = false;

  const note = h('p', { class: 'or-banner', hidden: true });
  const list = h('ul', { class: 'or-ports' });
  const fill = h('div', { class: 'or-fill', hidden: true });
  const stale = h('p', { class: 'or-banner is-warn', role: 'status', hidden: true });
  const root = h('div', { class: 'panel-body or-panel or-preview' }, stale, note, fill, list);
  container.append(root);

  async function open(port) {
    const id = ws.id;
    const desktop = !!window.ghostdevShell?.openExternal;
    // Opened inside the click, so a popup blocker lets it through; the address comes after.
    const w = desktop ? null : window.open('', '_blank');
    if (w) w.opener = null;
    else if (!desktop) { toast(t('or_popupBlocked'), 'error'); return; }
    try {
      const { url } = await apiPost('preview/ticket', { ws: id, port }, { timeout: 15000 });
      if (desktop) openExternal(url);
      else w.location.replace(url);
    } catch (e) {
      w?.close();
      failText(e);
      load();
    }
  }

  function copy(text) {
    if (!navigator.clipboard) { toast(t('or_copyFailed'), 'error'); return; }
    navigator.clipboard.writeText(text).then(() => toast(t('copied')), () => toast(t('or_copyFailed'), 'error'));
  }

  function createRow() {
    const port = h('span', { class: 'or-port-number' });
    const command = h('span', { class: 'or-port-command' });
    const address = h('span', { class: 'or-port-address muted' });
    const openButton = button(t('open'), () => open(node.port), { kind: 'or-mini primary', icon: 'link' });
    const copyButton = button(t('or_copyAddress'), () => copy(node.local), { kind: 'or-mini', icon: 'copy' });
    const prefix = h('input', { type: 'checkbox' });
    const prefixLabel = h('label', { class: 'or-check or-port-prefix', title: t('or_keepPrefixHint') }, prefix, h('span', { text: t('or_keepPrefix') }));
    prefix.addEventListener('change', async () => {
      const id = ws.id;
      const value = prefix.checked;
      try {
        await apiPost('preview/options', { ws: id, port: node.port, keepPrefix: value });
      } catch (e) {
        prefix.checked = !value;
        failText(e);
      }
      load();
    });
    const el = h('li', { class: 'or-port' },
      h('div', { class: 'or-port-head' }, port, command),
      address,
      h('div', { class: 'or-port-actions' }, openButton, copyButton),
      prefixLabel);
    const node = { el, portEl: port, command, address, openButton, copyButton, prefix, prefixLabel, port: 0, local: '' };
    return node;
  }

  function updateRow(node, p, proxy) {
    node.port = p.port;
    // What a terminal on the server would use to reach it.
    const host = p.address === '0.0.0.0' || p.address === '::' || p.address === '*' ? 'localhost' : p.address.includes(':') ? `[${p.address}]` : p.address;
    node.local = `http://${host}:${p.port}/`;
    setText(node.portEl, String(p.port));
    setText(node.command, p.command || '');
    setAttr(node.command, 'title', (p.command || '') + ' (pid ' + p.pid + ')');
    setText(node.address, t('or_listensOn', { address: p.address }));
    node.openButton.hidden = !proxy;
    node.copyButton.hidden = proxy;
    node.prefixLabel.hidden = !proxy;
    if (document.activeElement !== node.prefix) node.prefix.checked = p.keepPrefix;
    setAttr(node.openButton, 'aria-label', t('or_openPort', { port: p.port }));
    setAttr(node.copyButton, 'aria-label', t('or_copyPort', { port: p.port }));
  }

  function render() {
    let blocked = null;
    if (!ws) blocked = [t('or_openWorkspaceFirst'), 'empty'];
    else if (ws.status === 'archived') blocked = [t('or_previewArchived'), 'empty'];
    else if (!data && error) blocked = [errorText(error), 'error'];
    else if (!data) blocked = [t('or_lookingPorts'), 'loading'];
    else if (!data.ports.length) blocked = [t('or_noPorts'), 'empty'];
    fill.hidden = !blocked;
    list.hidden = !!blocked;
    if (blocked) {
      const key = blocked[0] + blocked[1];
      if (fill.dataset.sig !== key) {
        fill.dataset.sig = key;
        fill.replaceChildren(stateBlock(blocked[0], {
          kind: blocked[1],
          detail: data && !data.ports.length ? t('or_noPortsHint') : '',
          actions: blocked[1] === 'error' ? [button(t('git_retry'), () => load())] : [],
        }));
      }
    }
    note.hidden = !data || data.proxy;
    setText(note, t('or_previewOff'));
    stale.hidden = !(data && error);
    setText(stale, error ? t('or_portsStale', { message: errorText(error) }) : '');
    reconcile(list, blocked ? [] : data.ports, (p) => p.port, createRow, (node, p) => updateRow(node, p, data.proxy));
  }

  async function load() {
    clearTimeout(timer);
    const id = ws?.id;
    if (!id || ws.status !== 'ready' && ws.status !== 'creating') { render(); return; }
    const mine = ++seq;
    try {
      const next = await ctx.api.get('preview/ports', { ws: id }, { timeout: 10000 });
      if (dead || mine !== seq) return;
      data = next;
      error = null;
    } catch (e) {
      if (dead || mine !== seq) return;
      error = e;
    }
    render();
    schedule();
  }

  // Polled only while someone can see it.
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (dead) return;
      if (isShown(root) && !document.hidden) load();
      else schedule();
    }, POLL_MS);
  }

  render();
  load();

  return {
    update(next) {
      const changed = next.workspace?.id !== ws?.id || next.workspace?.status !== ws?.status;
      ws = next.workspace;
      if (changed) {
        data = null;
        error = null;
        seq += 1;
        render();
        load();
      }
    },
    shown: () => load(),
    destroy() {
      dead = true;
      clearTimeout(timer);
      root.remove();
    },
  };
}

export default {
  id: 'preview',
  title: (t2) => t2('or_ports'),
  icon: 'or-plug',
  where: 'right',
  strings,
  mount,
};
