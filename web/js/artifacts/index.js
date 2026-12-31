// Artifacts in the interface: a right panel, one of them as a tab next to the terminal, and what
// the inbox says when an agent publishes.
import { subscribe } from '../core/live.js';
import * as store from '../core/store.js';
import { addStrings, has, onLang, t } from '../i18n/index.js';
import orchStrings from '../i18n/orch.js';
import { registerIcons } from '../orch/ui.js';
import * as host from '../panels/host.js';
import { noticeOpeners, noticeTexts } from '../topbar/inbox.js';
import { failTexts } from '../ui/toast.js';
import * as wb from '../workbench/index.js';
import { find, freshCount, load, onChange, want } from './data.js';
import strings from './i18n.js';
import { errorKey } from './model.js';
import { createView } from './view.js';

const SIZE = { w: 1000, h: 760, minW: 340, minH: 360 };

function openLarge(ctx, id) {
  const ws = ctx.workspace?.id;
  if (!ws || !id) return;
  const name = () => find(id)?.title || t('ar_title');
  const tab = ctx.openTab({
    type: 'artifact', id: `${ws}-${id}`, title: name(), icon: 'file', split: 'right', size: SIZE,
    mount(el) {
      let view = createView(el, { ws, id });
      const offLang = onLang(() => { view.destroy(); view = createView(el, { ws, id }); });
      const offData = onChange(() => tab?.setTitle(name()));
      return { destroy() { offLang(); offData(); view.destroy(); } };
    },
  });
  ctx.close();
}

const panel = {
  id: 'artifacts',
  title: (t2) => t2('ar_title'),
  icon: 'file',
  where: 'right',
  badge: (ctx) => (ctx.workspace ? freshCount(ctx.workspace.id) : 0),
  mount(container, ctx) {
    let current = ctx;
    const view = createView(container, { ws: ctx.workspace?.id || null, enlarge: (id) => openLarge(current, id) });
    return {
      update(next) { current = next; view.setWorkspace(next.workspace?.id || null); },
      shown: () => view.shown(),
      destroy: () => view.destroy(),
    };
  },
};

export function init(register) {
  addStrings(orchStrings); // the pieces shared with the orchestration views, whoever loads first
  addStrings(strings);
  registerIcons();
  register(panel);
  failTexts.push((e) => { const key = errorKey(e, has); return key ? t(key) : null; });
  noticeTexts.push((n) => (n.code === 'artifact.published' ? { title: n.title, body: t('ar_published', { title: n.params?.title || '', n: n.params?.version || 1 }) } : null));
  noticeOpeners.push((n) => {
    if (n.code !== 'artifact.published' || !find(n.params?.id) || !store.workspace(n.workspaceId)) return false;
    wb.select(n.workspaceId);
    host.open('artifacts');
    want(n.params.id);
    return true;
  });
  onChange(() => host.render());
  subscribe('artifacts', load);
  // What was published while the event stream was down.
  store.on('online', load);
  load();
}
