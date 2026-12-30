// The panel of a plugin: its page in a frame that has no origin (sandbox without
// allow-same-origin), so it cannot reach this document, its cookies or the API. A line above the
// frame, outside its reach, says whose page it is.
import { h } from '../core/dom.js';
import { apiUrl } from '../core/api.js';
import { readStore, writeStore } from '../core/settings.js';
import { coloursInUse, onTheme } from '../core/theme.js';
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { contextFor, createBridge } from './bridge.js';

const SILENT_MS = 6000;
export const storeKey = (id) => `ghost.dev.plugin.${id}`;
export const panelId = (id) => `plugin-${id}`;

/** `current()` is the plugin as the server last listed it; `watch(fn)` tells when that changes. */
export function panelOf(plugin, { current, watch }) {
  return {
    id: panelId(plugin.id),
    title: () => current()?.panel?.title || plugin.panel.title,
    icon: 'plugin',
    where: 'right',
    mount(container, first) {
      let ctx = first, frame = null, port = null, shown = null, silent = null;
      const by = h('p', { class: 'plugin-by' });
      const note = h('p', { class: 'muted pad', role: 'status', hidden: true });
      const box = h('div', { class: 'plugin-panel' }, by, note);
      container.append(box);

      const context = () => contextFor({ permissions: shown.panel.permissions, lang: ctx.lang, colors: coloursInUse(), workspace: ctx.workspace, project: ctx.project });
      const tell = () => port?.postMessage({ event: 'context', context: context() });
      const say = (key) => { note.textContent = t(key, { name: shown.name }); note.hidden = false; };
      function stop() {
        clearTimeout(silent);
        port?.close();
        port = null;
        frame?.remove();
        frame = null;
      }
      function start() {
        stop();
        shown = current();
        if (!shown?.panel) return;
        by.textContent = t('pl_by', { name: shown.name });
        note.hidden = true;
        frame = h('iframe', { class: 'plugin-frame', title: shown.panel.title, sandbox: 'allow-scripts', allow: '', referrerpolicy: 'no-referrer', src: apiUrl('plugins/page', { id: shown.id, v: shown.digest.slice(0, 12) }) });
        let loads = 0;
        // It is one page: a second load is the page going somewhere else.
        frame.addEventListener('load', () => { if (++loads > 1) { stop(); say('pl_left'); } });
        silent = setTimeout(() => say('pl_silent'), SILENT_MS);
        box.append(frame);
      }
      function hello(event) {
        if (!frame || event.source !== frame.contentWindow || event.data?.ghostdev !== 1 || event.data.type !== 'hello') return;
        clearTimeout(silent);
        note.hidden = true;
        port?.close();
        const channel = new MessageChannel();
        port = channel.port1;
        const { id, name, panel: { permissions } } = shown;
        const answer = createBridge({
          permissions, context,
          read: () => { const all = readStore(storeKey(id)); return all && typeof all === 'object' ? all : {}; },
          write: (all) => { writeStore(storeKey(id), all); return JSON.stringify(readStore(storeKey(id))) === JSON.stringify(all); },
          notify: (text) => toast(`${name}: ${text}`),
          now: () => performance.now(),
        });
        const mine = port;
        port.onmessage = ({ data }) => { const said = answer(data); if (said) mine.postMessage(said); };
        // A page of no origin can only be addressed as "*"; event.source is that very page.
        event.source.postMessage({ ghostdev: 1, version: 1, context: context() }, '*', [channel.port2]);
      }
      window.addEventListener('message', hello);
      const off = [onTheme(tell), watch(() => { if (current()?.digest !== shown?.digest) start(); })];
      start();
      return {
        update(next) { ctx = next; if (shown) by.textContent = t('pl_by', { name: shown.name }); tell(); },
        destroy() { window.removeEventListener('message', hello); off.forEach((fn) => fn()); stop(); box.remove(); },
      };
    },
  };
}
