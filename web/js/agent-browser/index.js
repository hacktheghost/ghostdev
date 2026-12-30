// The agent browser in the interface: a right panel, the same view as a tab next to the
// terminal, a command, a mark on the panel's tab while an agent uses the browser, settings.
import { h } from '../core/dom.js';
import * as store from '../core/store.js';
import { subscribe } from '../core/live.js';
import { addStrings, has, onLang, t } from '../i18n/index.js';
import orchStrings from '../i18n/orch.js';
import { COMMANDS } from '../app/commands.js';
import { failTexts } from '../ui/toast.js';
import { registerIcons } from '../orch/ui.js';
import * as host from '../panels/host.js';
import { errorKey } from './model.js';
import strings from './i18n.js';
import { createView } from './view.js';
import { buildSettings } from './settings.js';

const SIZE = { w: 1100, h: 780, minW: 340, minH: 360 };
const news = new Map(); // workspace id -> { running, control, acting }, as the server tells

function openLarge(ctx) {
  const id = ctx.workspace?.id;
  if (!id) return;
  const tab = ctx.openTab({
    type: 'agent-browser', id, title: t('ab_title'), icon: 'or-globe', split: 'right', size: SIZE,
    mount(el) {
      let view = createView(el, { ctx, large: true });
      const off = onLang(() => { view.destroy(); view = createView(el, { ctx, large: true }); tab?.setTitle(t('ab_title')); });
      return { destroy() { off(); view.destroy(); } };
    },
  });
  ctx.close();
}

const panel = {
  id: 'agent-browser',
  title: (t2) => t2('ab_title'),
  icon: 'or-globe',
  where: 'right',
  badge: (ctx) => (news.get(ctx.workspace?.id)?.running ? '●' : null),
  mount(container, ctx) {
    let current = ctx;
    const view = createView(container, { ctx, openLarge: () => openLarge(current) });
    return {
      update(next) { current = next; view.setWorkspace(next); },
      destroy: () => view.destroy(),
    };
  },
};

export function init(register) {
  addStrings(orchStrings); // the pieces shared with the ports panel, whoever loads first
  addStrings(strings);
  registerIcons();
  document.head.append(h('link', { rel: 'stylesheet', href: 'css/agent-browser.css?v=3.0.0' }));
  register(panel);
  buildSettings();
  COMMANDS.push({ id: 'browser.open', title: () => t('showPanelNamed', { name: t('ab_title') }), icon: 'or-globe', run: () => host.open('agent-browser'), when: () => store.data.supported });
  failTexts.push((e) => { const said = errorKey(e, has); return said ? t(said.key, said.vars) : null; });
  subscribe('browser', (d) => { news.set(d.ws, d); host.render(); });
  store.on('removed', (d) => news.delete(d?.id || d));
}
