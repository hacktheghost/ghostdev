// The artifacts of a workspace: the list, and one of them with its versions and comments. The
// page itself is in a frame with an origin of its own (sandboxed here and by the server's
// policy), so nothing it does reaches ghostdev; see docs/artifacts.md.
import { h, icon, iconButton, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import { apiUrl, post } from '../core/api.js';
import { download, openExternal } from '../core/external.js';
import { ago } from '../core/format.js';
import { isOwner, myName } from '../core/role.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { fail, sayError, toast } from '../ui/toast.js';
import { isShown, stateBlock, when } from '../orch/ui.js';
import { find, fresh, load, look, onChange, state, takeWanted } from './data.js';
import { latest, ofWorkspace, pickVersion, sandboxFor } from './model.js';
import { openShare } from './share.js';

const ICONS = { html: 'globe', site: 'globe', markdown: 'file', image: 'eye', text: 'file' };
const drafts = new Map(); // artifact id -> a comment not sent yet

export function createView(container, { ws, id = null, enlarge = null }) {
  let workspace = ws;
  let current = id;      // the artifact that shows, or null for the list
  let version = null;    // the version asked for; null: the newest, also when another arrives
  let framed = '';       // what the frame holds: "id:version"
  let failure = null;
  let seq = 0;

  const list = h('ul', { class: 'ar-list' });
  const fill = h('div', { class: 'or-fill' });
  const back = iconButton('left', t('ar_back'), () => show(null));
  const title = h('h3', { class: 'ar-name' });
  const more = iconButton('dots', t('ar_more'), (e) => openMenu([
    { label: t('ar_download'), icon: 'download', action: save },
    '-',
    { needs: 'owner', label: t('ar_remove'), icon: 'trash', danger: true, action: remove },
  ], e.currentTarget), 'ar-more');
  const versions = h('select', { class: 'ar-versions', 'aria-label': t('ar_version') });
  const tab = iconButton('or-external', t('ar_newTab'), openTab, 'ar-tab');
  const share = iconButton('link', t('ar_share'), () => { const a = find(current); if (a) openShare(a.id, pickVersion(a, version).n); }, 'ar-share-button');
  share.dataset.needs = 'owner';
  const large = enlarge ? iconButton('maximize', t('ar_large'), () => enlarge(current), 'ar-large') : null;
  const stage = h('div', { class: 'ar-stage' });
  const toggle = h('button', { type: 'button', class: 'ar-toggle', 'aria-expanded': 'false', onclick: () => fold(toggle.getAttribute('aria-expanded') === 'true') });
  const thread = h('ol', { class: 'ar-comments' });
  const box = h('textarea', { rows: '2', maxlength: '4000', 'aria-label': t('ar_commentHint'), placeholder: t('ar_commentHint') });
  const send = h('button', { type: 'submit', class: 'btn primary', text: t('ar_send') });
  const form = h('form', { class: 'ar-form', 'data-needs': 'editor' }, box, send);
  const talk = h('div', { class: 'ar-talk', hidden: true }, thread, form);
  const detail = h('div', { class: 'ar-detail', hidden: true },
    h('div', { class: 'ar-bar' }, back, title, more),
    h('div', { class: 'ar-bar' }, versions, h('span', { class: 'spacer' }), tab, share, large),
    stage, h('div', { class: 'ar-foot' }, toggle, talk));
  const root = h('div', { class: 'ar-view' }, fill, list, detail);
  container.append(root);

  versions.addEventListener('change', () => {
    const a = find(current);
    version = a && Number(versions.value) !== latest(a).n ? Number(versions.value) : null;
    render();
  });
  box.addEventListener('input', () => { drafts.set(current, box.value); send.disabled = !box.value.trim(); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const a = find(current), text = box.value.trim();
    if (!a || !text || form.inert) return;
    form.inert = true;
    try {
      await post('artifacts/comment', { id: a.id, version: pickVersion(a, version).n, text });
      drafts.delete(a.id);
      if (current === a.id) box.value = '';
      await load();
      thread.lastElementChild?.scrollIntoView({ block: 'nearest' });
    } catch (err) { fail(err); } finally { form.inert = false; send.disabled = !box.value.trim(); }
  });

  function fold(closed) {
    setAttr(toggle, 'aria-expanded', String(!closed));
    talk.hidden = closed;
    if (!closed) thread.lastElementChild?.scrollIntoView({ block: 'nearest' });
  }

  function show(next, focus = true) {
    current = next;
    version = null;
    failure = null;
    box.value = drafts.get(next) || '';
    send.disabled = !box.value.trim();
    fold(!find(next)?.comments.some((c) => !c.seen));
    render();
    if (focus) (next ? back : list.querySelector('button'))?.focus({ preventScroll: true });
  }

  // ---- the page ----

  const open = (a, n) => post('artifacts/open', { id: a.id, version: n }, { timeout: 15000 });

  // A new address each time: it is this browser's, and ends with its session.
  async function frame(a, v) {
    const key = `${a.id}:${v.n}`;
    if (framed === key) return;
    framed = key;
    const mine = ++seq;
    failure = null;
    stage.replaceChildren(stateBlock(t('ar_loading'), { kind: 'loading' }));
    try {
      const { path } = await open(a, v.n);
      if (mine !== seq) return;
      stage.replaceChildren(h('iframe', { class: 'ar-frame is-' + v.kind, sandbox: sandboxFor(v.kind), referrerpolicy: 'no-referrer', title: t('ar_frame', { title: a.title, n: v.n }), src: apiUrl(path) }));
      if (isShown(root)) look(a, v.n);
    } catch (e) {
      if (mine !== seq) return;
      failure = e;
      stage.replaceChildren(stateBlock(sayError(e), { kind: 'error', actions: [h('button', { type: 'button', class: 'btn', text: t('ar_retry'), onclick: () => { framed = ''; render(); } })] }));
    }
  }

  async function openTab() {
    const a = find(current);
    if (!a) return;
    const desktop = !!window.ghostdevShell?.openExternal;
    // Opened inside the click, so a popup blocker lets it through; the address comes after.
    const w = desktop ? null : window.open('', '_blank');
    if (w) w.opener = null;
    else if (!desktop) { toast(t('ar_popupBlocked'), 'error'); return; }
    try {
      const { path } = await open(a, pickVersion(a, version).n);
      const url = new URL(apiUrl(path), document.baseURI).href;
      if (desktop) openExternal(url); else w.location.replace(url);
    } catch (e) { w?.close(); fail(e); }
  }

  function save() {
    const a = find(current);
    if (a) download(apiUrl('artifacts/download', { id: a.id, version: pickVersion(a, version).n }));
  }

  async function remove() {
    const a = find(current);
    if (!a || !await askDialog({ title: t('ar_removeAsk', { title: a.title }), body: t('ar_removeBody'), okLabel: t('ar_remove'), danger: true })) return;
    try { await post('artifacts/remove', { id: a.id }); await load(); } catch (e) { fail(e); }
  }

  // ---- drawing ----

  function drawList(items) {
    reconcile(list, items, (a) => a.id, (a) => {
      const mark = h('span', { class: 'ar-new', text: t('ar_new') });
      const name = h('span', { class: 'ar-row-name' });
      const about = h('span', { class: 'ar-row-about' });
      const sign = h('span', { class: 'ar-row-icon' });
      return { el: h('li', {}, h('button', { type: 'button', class: 'ar-row', dataset: { artifact: a.id }, onclick: () => show(a.id) }, sign, h('span', { class: 'ar-row-text' }, name, about), mark)), mark, name, about, sign };
    }, (node, a) => {
      const v = latest(a);
      setText(node.name, a.title);
      setAttr(node.name, 'title', a.source);
      if (node.kind !== v.kind) { node.kind = v.kind; node.sign.replaceChildren(icon(ICONS[v.kind] || 'file')); }
      setText(node.about, [t('ar_kind_' + v.kind), t('ar_nVersion', { n: v.n }), ago(v.at), a.comments.length ? t('ar_nComments', { n: a.comments.length }) : '',
        state.links.enabled && a.links.some((l) => l.live) ? t('ar_shared') : ''].filter(Boolean).join(' · '));
      node.mark.hidden = !fresh(a);
    });
  }

  function drawDetail(a) {
    const v = pickVersion(a, version);
    setText(title, a.title);
    setAttr(title, 'title', `${a.title} (${a.source})`);
    const signature = a.versions.map((x) => x.n).join();
    if (versions.dataset.of !== a.id + signature) {
      versions.replaceChildren(...[...a.versions].reverse().map((x) => h('option', { value: String(x.n), text: t('ar_versionOption', { n: x.n, when: when(x.at) }) })));
      versions.dataset.of = a.id + signature;
    }
    versions.value = String(v.n);
    setClass(share, 'iconbtn ar-share-button' + (state.links.enabled && a.links.some((l) => l.live) ? ' is-on' : ''));
    setText(toggle, a.comments.length ? `${t('ar_comments')} (${a.comments.length})` : t('ar_comments'));
    reconcile(thread, a.comments, (c) => c.id, (c) => {
      const about = h('span', { class: 'ar-comment-about' });
      return { about, el: h('li', { class: 'ar-comment' }, h('p', { text: c.text }), h('div', { class: 'ar-comment-line' }, about,
        // One's own; the owner any of them.
        isOwner() || (c.by && c.by === myName()) ? iconButton('trash', t('ar_deleteComment'), () => post('artifacts/comment/remove', { id: a.id, comment: c.id }).then(load).catch(fail)) : null)) };
    }, (node, c) => setText(node.about, [c.by, t('ar_nVersion', { n: c.version }), ago(c.at), t(c.seen ? 'ar_seen' : 'ar_unseen')].filter(Boolean).join(' · ')));
    frame(a, v);
  }

  function render() {
    const asked = enlarge && takeWanted(workspace); // the panel, not a tab
    if (asked && asked !== current) { show(asked, false); return; }
    let a = current && find(current);
    if (a && a.workspaceId !== workspace) a = null;
    if (current && !a && state.loaded) current = null;
    if (!a) { framed = ''; seq++; stage.replaceChildren(); }
    detail.hidden = !a;
    const items = workspace ? ofWorkspace(state.list, workspace) : [];
    list.hidden = !!a || !items.length;
    fill.hidden = !!a || items.length > 0;
    if (a) { drawDetail(a); return; }
    drawList(items);
    if (fill.hidden) return;
    fill.replaceChildren(!workspace ? stateBlock(t('ar_noWorkspace'))
      : state.error && !state.loaded ? stateBlock(sayError(state.error), { kind: 'error', actions: [h('button', { type: 'button', class: 'btn', text: t('ar_retry'), onclick: load })] })
        : !state.loaded ? stateBlock(t('ar_loading'), { kind: 'loading' }) : stateBlock(t('ar_empty'), { detail: t('ar_emptyHint') }));
  }

  const off = onChange(render);
  show(id, false);
  return {
    setWorkspace(next) { if (next === workspace) return; workspace = next; show(null, false); },
    shown() { const a = current && find(current); if (a && !failure) look(a, pickVersion(a, version).n); },
    destroy() { off(); seq++; root.remove(); },
  };
}
