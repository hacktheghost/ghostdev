// The Database panel: a right panel, the same view as a tab next to the terminal, a command.
import { $, h } from '../core/dom.js';
import * as store from '../core/store.js';
import { addStrings, has, onLang, t } from '../i18n/index.js';
import { COMMANDS } from '../app/commands.js';
import { failTexts } from '../ui/toast.js';
import * as host from '../panels/host.js';
import { errorKey } from './model.js';
import strings from './i18n.js';
import { createView } from './view.js';

const SIZE = { w: 1100, h: 720, minW: 340, minH: 360 };

// The sprite has no picture of a database.
function registerIcon() {
  const sprite = $('i-blank')?.parentNode;
  if (!sprite || $('i-database')) return;
  const NS = 'http://www.w3.org/2000/svg';
  const symbol = document.createElementNS(NS, 'symbol');
  symbol.id = 'i-database';
  symbol.setAttribute('viewBox', '0 0 24 24');
  for (const d of ['M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3z', 'M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6', 'M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3']) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    symbol.append(path);
  }
  sprite.append(symbol);
}

function openLarge(ctx) {
  const id = ctx.workspace?.id;
  if (!id) return;
  const tab = ctx.openTab({
    type: 'database', id, title: t('db_title'), icon: 'i-database', split: 'right', size: SIZE,
    mount(el) {
      let view = createView(el, { ctx, large: true });
      const off = onLang(() => { view.destroy(); view = createView(el, { ctx, large: true }); tab?.setTitle(t('db_title')); });
      return { destroy() { off(); view.destroy(); } };
    },
  });
  ctx.close();
}

const panel = {
  id: 'database',
  title: (t2) => t2('db_title'),
  icon: 'database',
  where: 'right',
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
  addStrings(strings);
  registerIcon();
  document.head.append(h('link', { rel: 'stylesheet', href: 'css/database.css?v=3.0.0' }));
  register(panel);
  COMMANDS.push({ id: 'database.open', title: () => t('showPanelNamed', { name: t('db_title') }), icon: 'database', run: () => host.open('database'), when: () => store.data.supported && host.hasPanel('database') });
  failTexts.push((e) => { const said = errorKey(e, has); return said ? t(said.key, said.vars) : null; });
}
