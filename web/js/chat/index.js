// The chat view: the other face of a session's tab. The terminal stays mounted behind it, so
// switching back is instant and nothing the agent draws is lost. One view per terminal tab,
// built the first time its chat face is shown.
import { $, h, iconButton, setAttr, setClass, setText } from '../core/dom.js';
import { t, addStrings, onLang } from '../i18n/index.js';
import * as store from '../core/store.js';
import { activity } from '../core/status.js';
import { schedule } from '../core/emitter.js';
import { COMMANDS } from '../app/commands.js';
import { keyLabel } from '../core/platform.js';
import { openMenu } from '../ui/menu.js';
import { toast } from '../ui/toast.js';
import { copyWithToast } from '../ui/clipboard.js';
import { setCover, typing } from '../terminal/frames.js';
import { showKeybarFor } from '../terminal/keybar.js';
import * as wb from '../workbench/index.js';
import * as panels from '../panels/host.js';
import { agentOf, contextPct, terminalLabel } from '../sessions/labels.js';
import { agentMark, modelName, onModels } from '../agents/index.js';
import { noticeBanner, onNotices } from '../agents/handoff.js';
import strings from './i18n.js';
import { conversationMarkdown, groupTurns, hasChat, unreadable } from './model.js';
import { createChatStore } from './store.js';
import { createThread } from './thread.js';
import { createDock } from './cards.js';
import { createComposer, sendAll } from './composer.js';
import { createUsage } from './usage.js';
import { dropZone } from '../drop/index.js';
import { cardList } from '../drop/requests.js';

const FACES_KEY = 'ghost.dev.chat.faces';
const views = new Map();    // tabId -> view
const switches = new Map(); // tabId -> the "Chat" button over a terminal
const watched = new WeakSet();
let faces = {};
try { faces = JSON.parse(localStorage.getItem(FACES_KEY) || '{}') || {}; } catch (e) { faces = {}; }

const infoOf = (session) => store.session(session);
const agentIdOf = (session) => agentOf(infoOf(session));
const agentName = (session) => store.agentName(agentIdOf(session));
// The server reads a conversation through the session's workspace (server/modules/chat.js):
// a plain session has none, whatever runs in it.
const inWorkspace = (session) => !!infoOf(session)?.workspaceId;
const supported = (session) => {
  if (!inWorkspace(session)) return false;
  const id = agentIdOf(session);
  return hasChat(store.data.agents.find((a) => a.id === id) || { id });
};
// A session started again after a restart shows the face the one before it had.
const chosen = (session) => (session in faces ? faces[session] : (infoOf(session)?.was || []).map((name) => faces[name]).find(Boolean));
const faceOf = (session) => (chosen(session) === 'chat' && supported(session) ? 'chat' : 'terminal');
const frameOf = (tabId) => document.getElementById('content-' + tabId);

function setFace(tab, face, { focus = true } = {}) {
  if (face === 'chat' && !supported(tab.session)) {
    toast(inWorkspace(tab.session) ? t('chat_unsupported', { agent: agentName(tab.session) }) : t('chat_plainSession'));
    return;
  }
  if (face === 'chat') faces[tab.session] = 'chat'; else delete faces[tab.session];
  for (const name of infoOf(tab.session)?.was || []) delete faces[name];
  try { localStorage.setItem(FACES_KEY, JSON.stringify(faces)); } catch (e) { /* storage may be off */ }
  sync();
  showKeybarFor(!!wb.activeSession() && !store.lost(wb.activeSession()) && faceOf(wb.activeSession()) !== 'chat');
  if (!focus) return;
  if (face === 'chat') views.get(tab.id)?.focus();
  else wb.focusTerminal();
}
const toggle = (tab = wb.activeTab()) => { if (tab?.kind === 'terminal') setFace(tab, faceOf(tab.session) === 'chat' ? 'terminal' : 'chat'); };

// ---- one view ----

function createView(tab) {
  const session = tab.session;
  const chat = createChatStore(session, { startedAt: () => infoOf(session)?.since || 0 });
  const status = () => activity(infoOf(session));
  const agent = () => agentName(session);
  const toTerminal = () => setFace(tab, 'terminal');
  let dismissed = false;

  const thread = createThread({
    blocked: () => !!infoOf(session)?.notice,
    store: chat, agent,
    working: () => status() === 'busy' && !chat.state.pending.length,
    since: () => infoOf(session)?.since || 0,
    onTerminal: toTerminal,
    onCompose: () => composer.focus(),
    onChanges: () => { const ws = infoOf(session)?.workspaceId; if (ws) wb.select(ws); panels.open('changes'); },
  });
  const dock = createDock({ store: chat, agent, onTerminal: toTerminal, mode: () => chat.state.meta?.permissionMode, send: (sends) => sendAll(session, sends) });
  const composer = createComposer({ session, store: chat, agent, status, online: () => store.data.online, onSent: () => thread.toEnd() });
  const asked = cardList({ session, limit: 2, cls: 'dr-chat' });
  const usage = createUsage({ usage: () => chat.state.usage, agent, contextPct: () => contextPct(infoOf(session)) });

  const face = (name, key) => h('button', { type: 'button', class: 'seg' + (name === 'chat' ? ' on' : ''), 'aria-pressed': String(name === 'chat'), text: t(key), onclick: name === 'chat' ? null : toTerminal });
  const faceGroup = h('div', { class: 'segmented-buttons cv-faces', role: 'group' });
  const title = h('bdi', { class: 'cv-head-title' });
  const model = h('span', { class: 'cv-head-model muted' });
  const more = iconButton('dots', t('chat_menu'), () => {
    const turns = groupTurns(chat.state.steps);
    openMenu([
      turns.some((tn) => tn.steps.some((s) => s.type === 'question' && s.kind === 'plan')) && { label: t('chat_menuPlan'), icon: 'eye', action: () => thread.plan() },
      { label: t(thread.showsMeta() ? 'chat_menuMetaHide' : 'chat_menuMeta'), icon: 'info', action: () => thread.toggleMeta() },
      { label: t('chat_menuExpand'), icon: 'down', action: () => thread.setAll(true) },
      { label: t('chat_menuCollapse'), icon: 'up', action: () => thread.setAll(false) },
      '-',
      { label: t('chat_menuCopy'), icon: 'copy', action: () => copyWithToast(conversationMarkdown(turns, { you: t('chat_you'), agent: agent() }), t('chat_copied')) },
      { label: t('chat_menuStart'), icon: 'up', action: () => thread.toStart() },
      { label: t('chat_showTerminal'), icon: 'terminal', hint: keyLabel('Alt+C'), action: toTerminal },
    ], more);
  });
  const head = h('header', { class: 'cv-head' }, faceGroup, agentMark(agentIdOf(session)), title, model, h('span', { class: 'spacer' }), usage.el, more);
  const banner = h('div', { class: 'view-banner cv-banner', hidden: true });
  const notice = noticeBanner(session);
  const el = h('section', { class: 'cv', tabindex: '-1' }, head, notice.el, banner, thread.el, dock.el, asked.el, composer.el);
  composer.takesFiles(thread.el);
  dropZone(el, composer.zone);

  function paintHead() {
    faceGroup.replaceChildren(face('chat', 'chat_faceChat'), face('terminal', 'chat_faceTerminal'));
    setAttr(faceGroup, 'aria-label', t('chat_view'));
    setAttr(el, 'aria-label', t('chat_with', { agent: agent() }));
    setText(title, chat.state.meta?.title || terminalLabel(session));
    const pct = contextPct(infoOf(session));
    setText(model, [modelName(agentIdOf(session), chat.state.meta?.model || infoOf(session)?.usage?.model), typeof pct === 'number' ? t('chat_ctx', { pct }) : ''].filter(Boolean).join(' · '));
    usage.render();
  }
  function paintBanner() {
    const s = chat.state;
    let text = '';
    let action = null;
    if (s.stale) { text = t('chat_loadFailed'); action = h('button', { type: 'button', class: 'btn', text: t('retry'), onclick: () => chat.retry() }); }
    else if (infoOf(session)?.notice) {
      text = t('st_notice', { agent: agent() }) + '\n' + infoOf(session).notice.text;
      action = h('button', { type: 'button', class: 'btn', text: t('chat_showTerminal'), onclick: toTerminal });
    } else if (!dismissed && s.status === 'ready' && unreadable(s.lines, s.steps)) {
      text = t('chat_unreadable', { agent: agent() });
      action = h('span', {}, h('button', { type: 'button', class: 'btn', text: t('chat_showTerminal'), onclick: toTerminal }),
        h('button', { type: 'button', class: 'btn', text: t('chat_dismiss'), onclick: () => { dismissed = true; paintBanner(); } }));
    }
    banner.hidden = !text;
    setClass(banner, 'view-banner cv-banner' + (s.stale ? ' error' : infoOf(session)?.notice ? ' is-notice' : ''));
    const sig = text + (s.stale ? '!' : '');
    if (banner.dataset.sig !== sig) { banner.dataset.sig = sig; banner.replaceChildren(...(text ? [h('span', { class: 'banner-text', text }), action] : [])); }
  }
  const paint = () => {
    paintHead();
    notice.render();
    paintBanner();
    dock.render();
    composer.render();
    thread.render();
    composer.el.hidden = chat.state.status !== 'ready' && chat.state.status !== 'waiting';
    // Shown before its first page arrived: the keyboard goes to the composer once there is one.
    if (document.activeElement === el && !composer.el.hidden) view.focus();
  };
  const repaint = () => schedule(paint);
  const offs = [chat.on(repaint), store.on('sessions', repaint), store.on('agents', repaint), store.on('online', repaint), onLang(() => { head.dataset.lang = ''; repaint(); }), onModels(repaint), onNotices(repaint)];

  // Number keys answer the request shown; any other printable key starts a message.
  el.addEventListener('keydown', (e) => {
    if (typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (dock.key(e)) return;
    if (e.key.length === 1 && e.key !== ' ' && !e.target.closest?.('.cv-row, button, a, summary, [tabindex="0"]')) composer.focus();
  });
  const view = {
    el,
    session,
    focus: () => { if (dock.count()) dock.focus(); else if (chat.state.status === 'ready' || chat.state.status === 'waiting') composer.focus(); else el.focus({ preventScroll: true }); },
    shown() { chat.update(); thread.restore(thread.scroll()); composer.resize(); },
    stop: () => composer.stop(),
    copy: () => copyWithToast(conversationMarkdown(groupTurns(chat.state.steps), { you: t('chat_you'), agent: agent() }), t('chat_copied')),
    destroy() { for (const off of offs) off(); usage.close(); asked.stop(); composer.destroy(); thread.destroy(); chat.destroy(); el.remove(); },
  };
  paint();
  return view;
}

// ---- keeping views and terminals in step ----

function mirror(frame, el) {
  for (const prop of ['left', 'top', 'width', 'height', 'zIndex']) if (el.style[prop] !== frame.style[prop]) el.style[prop] = frame.style[prop];
}

function sync() {
  const layer = $('layer');
  const tabs = new Map(wb.terminalTabs().map((tab) => [tab.id, tab]));
  for (const [id, view] of views) if (!frameOf(id) || tabs.get(id)?.session !== view.session) { view.destroy(); views.delete(id); }
  for (const [id, button] of switches) if (!frameOf(id) || !tabs.has(id)) { button.remove(); switches.delete(id); }
  for (const tab of tabs.values()) {
    const frame = frameOf(tab.id);
    if (!frame) continue;
    if (!watched.has(frame)) { watched.add(frame); frameWatch.observe(frame, { attributes: true, attributeFilter: ['style', 'class', 'data-strip'] }); }
    const on = frame.classList.contains('on');
    const chat = faceOf(tab.session) === 'chat';
    frame.classList.toggle('cv-behind', chat);
    let view = views.get(tab.id);
    if (chat && on && !view) {
      view = createView(tab);
      views.set(tab.id, view);
      frame.after(view.el);
    }
    if (view) {
      mirror(frame, view.el);
      const show = chat && on;
      if (show !== view.el.classList.contains('on')) { view.el.classList.toggle('on', show); if (show) view.shown(); }
    }
    // Over a terminal that has a chat: the way in.
    let button = switches.get(tab.id);
    const offer = on && !chat && supported(tab.session);
    if (offer && !button) {
      button = h('button', { type: 'button', class: 'btn cv-switch', onclick: () => setFace(tab, 'chat') });
      switches.set(tab.id, button);
      layer.append(button);
    }
    if (button) {
      button.hidden = !offer;
      setText(button, t('chat_faceChat'));
      setAttr(button, 'title', t('chat_showChat') + ' — ' + keyLabel('Alt+C'));
      if (offer) {
        const left = parseFloat(frame.style.left) + parseFloat(frame.style.width);
        button.style.left = left + 'px';
        // Under a notice laid over the terminal (agents/handoff.js).
        button.style.top = `calc(${frame.style.top} + ${frame.dataset.strip || 0}px)`;
        button.style.zIndex = frame.style.zIndex;
      }
    }
  }
  // The on-screen keys type into a terminal: not while its chat is in front. Said here too,
  // because a chat restored on load is put in front after the workbench has rendered.
  showKeybarFor(!!wb.activeSession() && !store.lost(wb.activeSession()) && faceOf(wb.activeSession()) !== 'chat');
}
const frameWatch = new MutationObserver(() => schedule(sync));

export function init() {
  addStrings(strings);
  setCover((tabId, focus) => {
    const view = views.get(tabId);
    if (!view || !view.el.classList.contains('on')) return false;
    if (focus && !view.el.contains(document.activeElement)) view.focus();
    return true;
  });
  const active = () => { const tab = wb.activeTab(); return tab?.kind === 'terminal' ? tab : null; };
  const activeView = () => { const tab = active(); const view = tab && views.get(tab.id); return view?.el.classList.contains('on') ? view : null; };
  COMMANDS.push(
    { id: 'session.face', title: () => t('chat_cmdFace'), icon: 'agent', key: { code: 'KeyC' }, hint: keyLabel('Alt+C'), passthrough: true, run: () => toggle(), when: () => !!active() && agentIdOf(active().session) !== 'shell' },
    { id: 'chat.stop', title: () => t('chat_cmdStop'), icon: 'x', run: () => activeView().stop(), when: () => !!activeView() },
    { id: 'chat.copy', title: () => t('chat_cmdCopy'), icon: 'copy', run: () => activeView().copy(), when: () => !!activeView() },
  );
  wb.tabMenuItems.push((tab) => tab.kind === 'terminal' && supported(tab.session)
    && { label: t(faceOf(tab.session) === 'chat' ? 'chat_showTerminal' : 'chat_showChat'), icon: faceOf(tab.session) === 'chat' ? 'terminal' : 'agent', hint: keyLabel('Alt+C'), action: () => { wb.activate(tab.id, { focus: false }); toggle(tab); } });
  for (const event of ['rendered', 'select', 'focus']) wb.onWorkbench(event, () => schedule(sync));
  store.on('sessions', () => schedule(sync));
  store.on('agents', () => schedule(sync));
  onLang(() => schedule(sync));
  new MutationObserver(() => schedule(sync)).observe($('layer'), { childList: true });
  sync();
}
