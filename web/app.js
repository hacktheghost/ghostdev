'use strict';
// Terminal tabs, session list, peek, attention, settings, node status, shortcuts, key bar.

(() => {
  const { t, $, h, icon, iconButton, api, settings, saveSetting, toast, fail, openDialog, askDialog } = GD;

  const LS_TABS = 'ghost.dev.tabs';
  const POLL = { sessions: 3000, hidden: 15000, stats: 5000, peek: 1500 };
  const DEFAULT_FONT = 14;

  const tabs = [];            // { id, name, session, frame, el, refs }
  let activeId = null;
  let seq = 0;
  let sessions = new Map();   // name -> latest GET /sessions entry
  let sessionsLoaded = false;
  let failures = 0;

  const stage = $('stage');
  const tablist = $('tablist');

  const activeTab = () => tabs.find((tab) => tab.id === activeId) || null;
  const tabFor = (session) => tabs.find((tab) => tab.session === session) || null;
  const displayName = (session) => session.replace(/^g-/, '') || session;
  const stateOf = (session) => (sessions.get(session) || {}).claude || 'unknown';
  const needsYou = (state) => state === 'perms' || state === 'input';

  function slug(name) {
    return name.toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 24);
  }
  // Sessions created by the web UI carry a g- prefix; sessions made elsewhere keep their own style.
  function sessionNameFor(name, current) {
    const s = slug(name);
    if (!s) return '';
    return !current || current.startsWith('g-') ? 'g-' + s.replace(/^g-/, '') : s;
  }

  function stateText(session) {
    const info = sessions.get(session);
    const label = t('st_' + stateOf(session));
    return info && info.since ? label + ' · ' + t('forTime', { time: GD.duration(Date.now() - info.since) }) : label;
  }

  // ===================== terminals =====================
  function frameUrl(session) {
    const font = settings.fontSize ? '&fontSize=' + settings.fontSize : '';
    return 'tty/?arg=' + encodeURIComponent(session) + font;
  }

  function mountFrame(tab) {
    tab.frame = h('iframe', { class: 'pane', title: tab.name, src: frameUrl(tab.session), allow: 'clipboard-read; clipboard-write' });
    tab.frame.addEventListener('load', () => hookFrame(tab, tab.frame));
    stage.append(tab.frame);
  }

  function hookFrame(tab, frame) {
    let win;
    try { win = frame.contentWindow; win.document.addEventListener('keydown', onShortcut, true); } catch (e) { return; }
    win.document.addEventListener('keydown', onStickyKey, true);
    win.document.addEventListener('beforeinput', onStickyInput, true);
    win.document.addEventListener('pointerdown', unlockSound, true);
    // ttyd reconnects with the URL it booted with. Point that at the current name, so a
    // renamed session is re-attached instead of the old name being recreated.
    const Native = win.WebSocket;
    win.WebSocket = class extends Native {
      constructor(url, protocols) {
        const next = new URL(url, win.location.href);
        if (next.searchParams.has('arg')) next.searchParams.set('arg', tab.session);
        super(next.href, protocols);
      }
    };
    whenTerm(frame, (term) => patchTerm(tab, win, term));
    if (tab.id === activeId) focusTerminal();
  }

  // ttyd creates its xterm only after fetching a token, which is later than the load event.
  function whenTerm(frame, run, tries = 300) {
    const term = frame.isConnected && frame.contentWindow.term;
    if (term) run(term);
    else if (frame.isConnected && tries > 0) setTimeout(whenTerm, 100, frame, run, tries - 1);
  }

  let clipboardWarned = false;

  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  // What ttyd 1.7.7 lacks: Shift+Enter and OSC 52 copy (Claude Code relies on both),
  // Ctrl+V paste, and touch scrolling while tmux owns the mouse.
  function patchTerm(tab, win, term) {
    if (term.attachCustomKeyEventHandler) {
      term.attachCustomKeyEventHandler((e) => {
        const plain = !e.altKey && !e.metaKey && !e.isComposing;
        // Ctrl+V: leave the key to the browser so it fires a paste event, which xterm
        // handles. (On macOS Cmd+V already pastes and Ctrl+V stays a terminal key.)
        if (!IS_MAC && plain && e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'v') return false;
        if (e.key !== 'Enter' || !e.shiftKey || e.ctrlKey || !plain) return true;
        // The keypress must be swallowed too, or xterm sends a plain Enter after ours.
        if (e.type === 'keydown') {
          e.preventDefault();
          term.input('\x1b\r');
        }
        return false;
      });
    }
    if (term.parser) term.parser.registerOscHandler(52, (data) => { copyFromTerminal(tab, win, data); return true; });
    if (term.element) touchScroll(term);
  }

  // A finger drag scrolls. With mouse tracking on (tmux `mouse on`) xterm ignores touch,
  // so the drag is reported as wheel events at the touched cell; otherwise xterm's own
  // scrollback moves.
  function touchScroll(term) {
    const el = term.element;
    let lastY = null, moved = false;
    el.addEventListener('touchstart', (e) => {
      lastY = e.touches.length === 1 ? e.touches[0].clientY : null;
      moved = false;
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (lastY === null || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const rect = el.getBoundingClientRect();
      const cell = rect.height / term.rows;
      const step = cell * 4; // tmux scrolls about five lines per wheel event
      const delta = touch.clientY - lastY;
      if (!moved && Math.abs(delta) < 10) return;
      moved = true;
      e.preventDefault();
      const ticks = Math.trunc(delta / step);
      if (!ticks) return;
      lastY += ticks * step;
      if (term.modes && term.modes.mouseTrackingMode !== 'none') {
        const col = Math.max(1, Math.min(term.cols, Math.floor((touch.clientX - rect.left) / (rect.width / term.cols)) + 1));
        const row = Math.max(1, Math.min(term.rows, Math.floor((touch.clientY - rect.top) / cell) + 1));
        // SGR wheel report: 64 = up (finger moving down shows older output), 65 = down.
        term.input(`\x1b[<${ticks > 0 ? 64 : 65};${col};${row}M`.repeat(Math.abs(ticks)), false);
      } else {
        term.scrollLines(-ticks * 2);
      }
    }, { passive: false });
    el.addEventListener('touchend', () => { lastY = null; }, { passive: true });
  }

  // OSC 52 payload is "<targets>;<base64>". "?" asks to read the clipboard and is never answered.
  async function copyFromTerminal(tab, win, data) {
    const payload = data.slice(data.indexOf(';') + 1);
    // Output in a background tab must not replace what the user has on the clipboard.
    if (!payload || payload === '?' || !watched(tab)) return;
    let text;
    try {
      text = new TextDecoder().decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)));
    } catch (e) {
      return;
    }
    try {
      await win.navigator.clipboard.writeText(text);
    } catch (e) {
      // Missing on plain HTTP, or refused without a user gesture.
      if (!clipboardWarned) toast(t('clipboardBlocked'), 'error');
      clipboardWarned = true;
    }
  }

  const termOf = (tab) => {
    try { return tab && tab.frame && tab.frame.contentWindow.term; } catch (e) { return null; }
  };

  // Skipped on touch devices: focusing the terminal would pop the on-screen keyboard.
  function focusTerminal() {
    const tab = activeTab();
    if (!tab || !tab.frame || GD.coarsePointer.matches || GD.anyDialogOpen()) return;
    if (document.querySelector('.inline')) return;
    const term = termOf(tab);
    tab.frame.focus();
    if (term && term.focus) term.focus();
  }

  function applyFontSize() {
    for (const tab of tabs) {
      if (!tab.frame) continue;
      const term = termOf(tab);
      if (term && term.options && term.fit) {
        term.options.fontSize = settings.fontSize;
        term.fit();
      } else {
        tab.frame.remove();
        mountFrame(tab);
      }
    }
    showActiveFrame();
  }

  function showActiveFrame() {
    for (const tab of tabs) if (tab.frame) tab.frame.classList.toggle('active', tab.id === activeId);
  }

  // ===================== tabs =====================
  function saveTabs() {
    const active = Math.max(0, tabs.findIndex((tab) => tab.id === activeId));
    try {
      localStorage.setItem(LS_TABS, JSON.stringify({ tabs: tabs.map(({ name, session }) => ({ name, session })), active }));
    } catch (e) { /* storage blocked */ }
  }

  function createTabElement(tab) {
    const dot = h('span', { class: 'dot' });
    const name = h('span', { class: 'tab-name' });
    const main = h('button', { type: 'button', class: 'tab-main', role: 'tab' }, dot, name);
    const close = h('button', { type: 'button', class: 'tab-btn tab-close' }, icon('x'));
    const more = h('button', { type: 'button', class: 'tab-btn tab-more' }, icon('dots'));
    tab.el = h('div', { class: 'tab', role: 'presentation' }, main, more, close);
    tab.refs = { dot, name, main, close, more };

    main.addEventListener('click', () => { if (!tab.suppressClick) activate(tab.id); tab.suppressClick = false; });
    main.addEventListener('dblclick', () => renameTabInline(tab));
    close.addEventListener('click', () => closeTab(tab.id));
    more.addEventListener('click', () => {
      const box = more.getBoundingClientRect();
      tabMenu(tab, box.left, box.bottom + 2);
    });
    tab.el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab.id); } });
    tab.el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    tab.el.addEventListener('contextmenu', (e) => { e.preventDefault(); tabMenu(tab, e.clientX, e.clientY); });
    tab.el.addEventListener('pointerdown', (e) => onTabPointerDown(e, tab));
  }

  function updateTab(tab) {
    const { dot, name, main, close, more } = tab.refs;
    const state = stateOf(tab.session);
    const active = tab.id === activeId;
    tab.el.className = 'tab st-' + state + (active ? ' active' : '') + (tab.dragging ? ' dragging' : '');
    dot.className = 'dot st-' + state;
    if (name.textContent !== tab.name) name.textContent = tab.name;
    const description = tab.name + ': ' + stateText(tab.session);
    main.title = description;
    main.setAttribute('aria-label', description);
    main.setAttribute('aria-selected', String(active));
    close.title = t('closeTab');
    close.setAttribute('aria-label', t('closeTab') + ': ' + tab.name);
    more.title = t('tabMenu');
    more.setAttribute('aria-label', t('tabMenu') + ': ' + tab.name);
    if (tab.frame) tab.frame.title = tab.name;
  }

  function renderTabs() {
    tabs.forEach((tab, i) => {
      updateTab(tab);
      if (tablist.children[i] !== tab.el) tablist.insertBefore(tab.el, tablist.children[i] || null);
    });
    $('empty').hidden = tabs.length > 0;
    updateAttention();
  }

  function activate(id) {
    const tab = tabs.find((x) => x.id === id);
    if (!tab) return;
    activeId = id;
    if (!tab.frame) mountFrame(tab);
    showActiveFrame();
    renderTabs();
    saveTabs();
    tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    focusTerminal();
  }

  function addTab(name, session) {
    const tab = { id: ++seq, name, session, frame: null };
    createTabElement(tab);
    tabs.push(tab);
    return tab;
  }

  function openSession(session, name = displayName(session)) {
    const tab = tabFor(session) || addTab(name, session);
    activate(tab.id);
  }

  async function newTab() {
    if (!sessionsLoaded) await pollSessions();
    let n = 1;
    const taken = (x) => sessions.has('g-dev-' + x) || tabs.some((tab) => tab.session === 'g-dev-' + x || tab.name === 'dev-' + x);
    while (taken(n)) n += 1;
    openSession('g-dev-' + n, 'dev-' + n);
  }

  function closeTab(id) {
    const i = tabs.findIndex((tab) => tab.id === id);
    if (i < 0) return;
    const [tab] = tabs.splice(i, 1);
    if (tab.frame) tab.frame.remove();
    tab.el.remove();
    if (activeId === id) {
      const next = tabs[Math.min(i, tabs.length - 1)];
      activeId = null;
      if (next) { activate(next.id); return; }
    }
    renderTabs();
    saveTabs();
  }

  function moveTab(tab, to) {
    const from = tabs.indexOf(tab);
    const target = Math.max(0, Math.min(tabs.length - 1, to));
    if (from === target) return;
    tabs.splice(from, 1);
    tabs.splice(target, 0, tab);
    renderTabs();
    saveTabs();
  }

  function tabMenu(tab, x, y) {
    const i = tabs.indexOf(tab);
    GD.openMenu([
      { label: t('rename'), icon: 'edit', action: () => renameTabInline(tab) },
      { label: t('peek'), icon: 'eye', action: () => openPeek(tab.session) },
      i > 0 && { label: t('moveLeft'), icon: 'left', action: () => { moveTab(tab, i - 1); focusTerminal(); } },
      i < tabs.length - 1 && { label: t('moveRight'), icon: 'right', action: () => { moveTab(tab, i + 1); focusTerminal(); } },
      '-',
      { label: t('closeTab'), icon: 'x', action: () => closeTab(tab.id) },
      { label: t('killSession'), icon: 'trash', danger: true, action: () => killSession(tab.session) },
    ], x, y);
  }

  // Mouse drags reorder; a touch long-press opens the menu (which has move left/right).
  function onTabPointerDown(e, tab) {
    tab.suppressClick = false;
    if (e.button !== 0 || e.target.closest('.tab-btn')) return;
    const start = { x: e.clientX, y: e.clientY };
    let hold = null;
    const moved = (ev) => Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 7;
    const onMove = (ev) => {
      if (e.pointerType !== 'mouse') {
        if (moved(ev)) clearTimeout(hold);
        return;
      }
      if (!tab.dragging && !moved(ev)) return;
      if (!tab.dragging) {
        tab.dragging = true;
        document.body.classList.add('reordering');
        updateTab(tab);
      }
      const others = tabs.filter((x) => x !== tab);
      const index = others.filter((x) => {
        const box = x.el.getBoundingClientRect();
        return ev.clientX > box.left + box.width / 2;
      }).length;
      moveTab(tab, index);
    };
    const onEnd = () => {
      clearTimeout(hold);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      if (tab.dragging) {
        tab.dragging = false;
        tab.suppressClick = true;
        document.body.classList.remove('reordering');
        updateTab(tab);
        focusTerminal();
      }
    };
    if (e.pointerType !== 'mouse') {
      hold = setTimeout(() => { tab.suppressClick = true; tabMenu(tab, start.x, start.y + 12); }, 500);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }

  function renameTabInline(tab) {
    GD.inlineInput(tab.refs.main, tab.name, t('sessionName'), (next) => {
      if (next) renameSession(tab.session, next, tab);
      else focusTerminal();
    });
  }

  // ===================== session actions =====================
  async function renameSession(session, newName, tab = tabFor(session)) {
    const to = sessionNameFor(newName, session);
    if (!to) { toast(t('badName'), 'error'); return; }
    try {
      let actual = to;
      if (to !== session) {
        try {
          actual = (await api('sessions/rename', { body: { s: session, to } })).name;
        } catch (e) {
          // A tab that never attached has no session yet; renaming it locally is enough.
          if (e.status !== 404) throw e;
        }
        const info = sessions.get(session);
        if (info) { sessions.delete(session); sessions.set(actual, { ...info, name: actual }); }
      }
      for (const x of tabs) {
        if (x.session === session) { x.session = actual; x.name = x === tab ? newName.slice(0, 30) : displayName(actual); }
      }
      renderTabs();
      saveTabs();
      refresh();
    } catch (e) {
      fail(e);
    }
    focusTerminal();
  }

  async function renameSessionDialog(session) {
    const next = await askDialog({ title: t('rename'), field: displayName(session), okLabel: t('rename') });
    if (next && next !== displayName(session)) renameSession(session, next);
  }

  async function killSession(session) {
    const ok = await askDialog({ title: t('killTitle', { name: displayName(session) }), body: t('killBody'), okLabel: t('killSession'), danger: true });
    if (!ok) return;
    // Close the tab first: an attached terminal would offer to reconnect and recreate the session.
    const tab = tabFor(session);
    if (tab) closeTab(tab.id);
    try {
      await api('sessions/kill', { body: { s: session } });
    } catch (e) {
      // A tab that never attached has no session to kill.
      if (e.status !== 404) fail(e);
    }
    sessions.delete(session);
    refresh();
  }

  function refresh() {
    renderSessions();
    pollSessions();
  }

  // ===================== polling + attention =====================
  let sessionsTimer = null;
  let polling = null;

  function pollSessions() {
    if (!polling) polling = fetchSessions().finally(() => { polling = null; schedulePoll(); });
    return polling;
  }
  function schedulePoll() {
    clearTimeout(sessionsTimer);
    sessionsTimer = setTimeout(pollSessions, document.hidden ? POLL.hidden : POLL.sessions);
  }

  async function fetchSessions() {
    let list;
    try {
      list = await api('sessions', { timeout: 8000 });
    } catch (e) {
      setOnline(false);
      return;
    }
    setOnline(true);
    const previous = sessions;
    sessions = new Map(list.map((s) => [s.name, s]));
    if (sessionsLoaded) notifyTransitions(previous);
    sessionsLoaded = true;
    renderTabs();
    renderSessions();
    renderPeekHeader();
  }

  function setOnline(ok) {
    failures = ok ? 0 : failures + 1;
    const down = failures >= 2;
    $('offline').hidden = !down;
    document.body.classList.toggle('stale', down);
  }

  const watched = (tab) => tab.id === activeId && !document.hidden;

  function notifyTransitions(previous) {
    for (const tab of tabs) {
      const state = stateOf(tab.session);
      const before = (previous.get(tab.session) || {}).claude;
      if (!needsYou(state) || before === state || watched(tab)) continue;
      if (settings.sound) beep();
      if (settings.notifications && 'Notification' in window && Notification.permission === 'granted') {
        try {
          const note = new Notification(tab.name, { body: t(state === 'perms' ? 'notifPerms' : 'notifInput'), icon: 'ghost-mark.png', tag: 'ghostdev-' + tab.session });
          note.onclick = () => { window.focus(); openSession(tab.session); note.close(); };
        } catch (e) { /* Android only allows notifications from a service worker */ }
      }
    }
  }

  let attentionKey = '';
  function updateAttention() {
    const waiting = tabs.filter((tab) => needsYou(stateOf(tab.session)) && !watched(tab));
    const perms = waiting.some((tab) => stateOf(tab.session) === 'perms');
    document.title = (waiting.length ? '(' + waiting.length + ') ' : '') + 'GHOST.dev — terminal';
    const key = waiting.length ? (perms ? 'perms' : 'input') : '';
    if (key !== attentionKey) { attentionKey = key; drawFavicon(key); }

    const elsewhere = [...sessions.values()].filter((s) => needsYou(s.claude) && !tabFor(s.name));
    const badge = $('sessions-badge');
    badge.hidden = !elsewhere.length;
    badge.textContent = elsewhere.length;
    badge.classList.toggle('perms', elsewhere.some((s) => s.claude === 'perms'));
  }

  const mark = new Image();
  mark.src = 'ghost-mark.png';
  function drawFavicon(state) {
    const link = $('favicon');
    if (!state || !mark.complete || !mark.naturalWidth) { link.href = 'ghost-mark.png'; return; }
    const canvas = h('canvas', { width: 64, height: 64 });
    const g = canvas.getContext('2d');
    g.drawImage(mark, 0, 0, 64, 64);
    g.beginPath();
    g.arc(46, 46, 17, 0, Math.PI * 2);
    g.fillStyle = state === 'perms' ? '#f5b544' : '#3de3a0';
    g.fill();
    g.lineWidth = 5;
    g.strokeStyle = '#0b0c0f';
    g.stroke();
    link.href = canvas.toDataURL('image/png');
  }

  let audio = null;
  function audioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!audio && Ctx) audio = new Ctx();
    if (audio && audio.state === 'suspended') audio.resume();
    return audio;
  }
  function beep() {
    const ctx = audioContext();
    if (!ctx || ctx.state !== 'running') return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.2);
  }

  // Browsers keep audio suspended until a gesture, including after a reload.
  function unlockSound() {
    if (settings.sound) audioContext();
  }
  document.addEventListener('pointerdown', unlockSound, true);

  // ===================== sessions panel =====================
  const sessionsDialog = $('sessions');
  const sessionsFilter = $('sessions-filter');
  const sessionRows = new Map();
  let sessionOrder = [];
  let cursor = 0;

  const PRIORITY = { perms: 0, input: 1, busy: 2, shell: 3 };
  const byUrgency = (a, b) => (PRIORITY[a.claude] - PRIORITY[b.claude]) || a.name.localeCompare(b.name);

  function shortPath(path) {
    const home = path.replace(/^\/(?:home\/[^/]+|root)(?=\/|$)/, '~');
    const parts = home.split('/');
    return parts.length > 4 ? '…/' + parts.slice(-3).join('/') : home;
  }

  function createSessionRow(name) {
    const refs = {
      dot: h('span', { class: 'dot' }),
      name: h('span', { class: 'row-name' }),
      tags: h('span', { class: 'row-tags' }),
      state: h('span', { class: 'row-state' }),
      meta: h('span', { class: 'row-meta' }),
    };
    const main = h('button', { type: 'button', class: 'row-main', onclick: () => chooseSession(name) },
      refs.dot,
      h('span', { class: 'row-text' }, h('span', { class: 'row-title' }, refs.name, refs.tags), refs.state, refs.meta));
    refs.main = main;
    refs.peek = iconButton('eye', t('peek'), () => openPeek(name));
    refs.rename = iconButton('edit', t('rename'), () => renameSessionDialog(name));
    refs.kill = iconButton('trash', t('killSession'), () => killSession(name), 'danger');
    const el = h('li', { class: 'row' }, main, h('span', { class: 'row-actions' }, refs.peek, refs.rename, refs.kill));
    return { el, refs };
  }

  function updateSessionRow({ el, refs }, info) {
    const tab = tabFor(info.name);
    el.className = 'row st-' + info.claude;
    refs.dot.className = 'dot st-' + info.claude;
    refs.name.textContent = displayName(info.name);
    refs.tags.textContent = [tab && t('openTab'), info.attached && t('attached')].filter(Boolean).join(' · ');
    refs.state.textContent = stateText(info.name);
    refs.meta.textContent = [info.cmd, info.cwd && shortPath(info.cwd), info.activity && t('activeAgo', { time: GD.ago(info.activity * 1000) })].filter(Boolean).join(' · ');
    refs.main.title = info.cwd || info.name;
    for (const [button, key] of [[refs.peek, 'peek'], [refs.rename, 'rename'], [refs.kill, 'killSession']]) {
      button.title = t(key);
      button.setAttribute('aria-label', t(key) + ': ' + displayName(info.name));
    }
  }

  function visibleRows() {
    return sessionOrder.map((name) => sessionRows.get(name)).filter((row) => row && !row.el.hidden);
  }

  // Order is fixed while the panel is open so rows do not move under the pointer.
  function renderSessions() {
    if (!sessionsDialog.open) return;
    for (const [name, row] of sessionRows) {
      if (!sessions.has(name)) { row.el.remove(); sessionRows.delete(name); }
    }
    sessionOrder = sessionOrder.filter((name) => sessions.has(name));
    const added = [...sessions.values()].filter((s) => !sessionOrder.includes(s.name)).sort(byUrgency);
    sessionOrder.push(...added.map((s) => s.name));

    const list = $('sessions-list');
    const query = sessionsFilter.value.trim().toLowerCase();
    let shown = 0;
    sessionOrder.forEach((name, i) => {
      const info = sessions.get(name);
      if (!sessionRows.has(name)) sessionRows.set(name, createSessionRow(name));
      const row = sessionRows.get(name);
      updateSessionRow(row, info);
      row.el.hidden = !!query && !(name + ' ' + info.cwd + ' ' + info.cmd + ' ' + t('st_' + info.claude)).toLowerCase().includes(query);
      if (!row.el.hidden) shown += 1;
      if (list.children[i] !== row.el) list.insertBefore(row.el, list.children[i] || null);
    });
    const empty = $('sessions-empty');
    empty.hidden = shown > 0;
    empty.textContent = t(sessions.size ? 'noMatches' : 'noSessions');
    markCursor();
  }

  function markCursor() {
    const rows = visibleRows();
    cursor = Math.max(0, Math.min(cursor, rows.length - 1));
    for (const { el } of sessionRows.values()) el.classList.remove('cursor');
    if (rows[cursor]) rows[cursor].el.classList.add('cursor');
  }

  function openSessions() {
    sessionOrder = [];
    cursor = 0;
    sessionsFilter.value = '';
    openDialog(sessionsDialog);
    renderSessions();
    if (GD.coarsePointer.matches) sessionsDialog.focus();
    else sessionsFilter.focus();
    pollSessions();
  }

  function chooseSession(name) {
    sessionsDialog.close();
    openSession(name);
  }

  sessionsFilter.addEventListener('input', () => { cursor = 0; renderSessions(); });
  sessionsFilter.addEventListener('keydown', (e) => {
    const rows = visibleRows();
    if (e.key === 'ArrowDown') cursor += 1;
    else if (e.key === 'ArrowUp') cursor -= 1;
    else if (e.key === 'Enter' && rows[cursor]) rows[cursor].refs.main.click();
    else if (e.key === 'Escape') sessionsDialog.close();
    else return;
    e.preventDefault();
    markCursor();
    const current = visibleRows()[cursor];
    if (current) current.el.scrollIntoView({ block: 'nearest' });
  });

  // ===================== peek =====================
  const peekDialog = $('peek');
  const peekOutput = $('peek-output');
  let peekSession = null;
  let peekTimer = null;
  let peekRun = 0;

  const PEEK_KEYS = [
    ['Enter', { keys: ['Enter'] }], ['Esc', { keys: ['Escape'] }],
    ['1', { text: '1' }], ['2', { text: '2' }], ['3', { text: '3' }],
    ['y', { text: 'y' }], ['n', { text: 'n' }],
    ['↑', { keys: ['Up'] }, 'Up'], ['↓', { keys: ['Down'] }, 'Down'],
    ['Ctrl-C', { keys: ['C-c'] }],
  ];

  function openPeek(session) {
    peekSession = session;
    peekOutput.textContent = t('loading');
    peekOutput.dataset.fresh = '1';
    openDialog(peekDialog);
    renderPeekHeader();
    loadPeek();
    if (GD.coarsePointer.matches) peekDialog.focus();
    else $('peek-text').focus();
  }

  function renderPeekHeader() {
    if (!peekDialog.open) return;
    $('peek-name').textContent = displayName(peekSession);
    $('peek-dot').className = 'dot st-' + stateOf(peekSession);
    $('peek-state').textContent = stateText(peekSession);
  }

  async function loadPeek() {
    clearTimeout(peekTimer);
    const run = ++peekRun;
    let text;
    try {
      text = (await api('sessions/peek?s=' + encodeURIComponent(peekSession) + '&lines=80', { timeout: 8000 })).text;
    } catch (e) {
      text = e.status === 404 ? t('peekGone') : e.message;
    }
    if (run !== peekRun || !peekDialog.open) return;
    const atBottom = peekOutput.dataset.fresh || peekOutput.scrollHeight - peekOutput.scrollTop - peekOutput.clientHeight < 24;
    if (peekOutput.textContent !== text) peekOutput.textContent = text;
    if (atBottom) peekOutput.scrollTop = peekOutput.scrollHeight;
    delete peekOutput.dataset.fresh;
    if (!document.hidden) peekTimer = setTimeout(loadPeek, POLL.peek);
  }

  async function send(session, payload) {
    try {
      await api('sessions/send', { body: { s: session, ...payload } });
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  }

  async function sendFromPeek(payload) {
    if (!await send(peekSession, payload)) return false;
    setTimeout(loadPeek, 200);
    return true;
  }

  for (const [label, payload, spoken] of PEEK_KEYS) {
    $('peek-keys').append(h('button', { type: 'button', class: 'key', text: label, 'aria-label': spoken || label, onclick: () => sendFromPeek(payload) }));
  }
  $('peek-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('peek-text');
    const text = input.value;
    if (await sendFromPeek(text ? { text, enter: true } : { keys: ['Enter'] })) input.value = '';
  });
  $('peek-open').addEventListener('click', () => { peekDialog.close(); openSession(peekSession); });
  peekDialog.addEventListener('close', () => { clearTimeout(peekTimer); peekRun += 1; });

  function peekNextWaiting() {
    const current = peekDialog.open ? peekSession : (activeTab() || {}).session;
    const waiting = [...sessions.values()].filter((s) => needsYou(s.claude)).sort(byUrgency).map((s) => s.name);
    const next = waiting[(waiting.indexOf(current) + 1) % waiting.length];
    if (!next || (next === current && waiting.length === 1)) { toast(t('nothingWaiting')); return; }
    openPeek(next);
  }

  // ===================== node status =====================
  let lastStats = null;
  let statsTimer = null;

  const percent = (o) => (o && o.total ? Math.round((o.used / o.total) * 100) : 0);
  const level = (pct) => (pct >= 85 ? 'high' : pct >= 65 ? 'mid' : '');
  const metrics = (node) => [['cpu', node.cpu], ['mem', percent(node.mem)], ['disk', percent(node.disk)]];

  async function pollStats() {
    clearTimeout(statsTimer);
    if (document.hidden) return;
    try {
      lastStats = await api('stats', { timeout: 8000 });
      renderStats();
    } catch (e) { /* the session poll drives the offline indicator */ }
    statsTimer = setTimeout(pollStats, POLL.stats);
  }

  function meterBar(pct) {
    const fill = h('span');
    // Set through CSSOM: a style attribute would need 'unsafe-inline' in the CSP.
    fill.style.width = Math.min(100, pct) + '%';
    return h('span', { class: 'meter-bar' }, fill);
  }

  function renderMeters(container, node, title) {
    const items = metrics(node).map(([key, pct]) => h('span', { class: ('meter ' + level(pct)).trim() },
      h('span', { class: 'meter-label', text: t(key) }),
      h('span', { class: 'meter-value', text: pct + '%' }),
      meterBar(pct)));
    container.replaceChildren(...(title ? [h('span', { class: 'meter-group', text: title })] : []), ...items);
  }

  function renderStats() {
    const s = lastStats;
    if (!s) return;
    $('node-label').textContent = s.label || '';
    $('files-toggle').hidden = !s.files;
    $('files-url').hidden = s.fetchUrl === false;
    if (!s.files) GD.files.close();
    renderMeters($('meters-node'), s.ct);
    const host = s.host && !s.host.error ? s.host : null;
    $('meters-host').hidden = !host;
    if (host) renderMeters($('meters-host'), host, t('host'));
    if ($('status-pop').matches(':popover-open')) renderStatusDetails();
  }

  function renderStatusDetails() {
    const s = lastStats;
    const body = $('status-body');
    if (!s) { body.replaceChildren(h('p', { text: t('loading') })); return; }
    const usage = (o) => GD.bytes(o.used) + ' / ' + GD.bytes(o.total) + ' (' + percent(o) + '%)';
    const block = (title, rows) => h('section', {},
      h('h3', { text: title }),
      h('dl', {}, ...rows.filter((r) => r[1]).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])));
    const usageRows = (n) => [[t('cpu'), n.cpu + '%'], [t('mem'), usage(n.mem)], [t('disk'), usage(n.disk)]];
    const ips = s.ips || {};
    const blocks = [block(s.label || t('thisNode'), [
      ...usageRows(s.ct),
      [t('load'), s.ct.load && s.ct.load.map((n) => n.toFixed(2)).join('  ')],
      [t('uptime'), s.ct.uptime && GD.duration(s.ct.uptime * 1000)],
      [t('nodeIp'), ips.ct],
      [t('publicIp'), ips.public],
    ])];
    if (s.host) {
      blocks.push(s.host.error
        ? h('p', { class: 'muted', text: t('hostUnavailable') })
        : block(t('host') + (s.host.node ? ' · ' + s.host.node : ''), [...usageRows(s.host), [t('hostIp'), ips.host]]));
    }
    blocks.push(block('', [[t('appVersion'), s.version], [t('claudeVersion'), s.claudeVersion]]));
    body.replaceChildren(...blocks);
  }

  // The details open under whichever button asked for them.
  for (const button of document.querySelectorAll('[popovertarget="status-pop"]')) {
    button.addEventListener('click', () => $('status-pop').classList.toggle('from-left', button.classList.contains('brand')));
  }
  $('status-pop').addEventListener('toggle', (e) => { if (e.newState === 'open') renderStatusDetails(); });

  // ===================== settings =====================
  const notifSupported = () => 'Notification' in window && window.isSecureContext;

  function syncSettings() {
    $('set-lang').value = GD.lang();
    $('set-font').value = String(settings.fontSize || DEFAULT_FONT);
    $('set-notif').checked = settings.notifications && notifSupported() && Notification.permission === 'granted';
    $('set-notif').disabled = !notifSupported();
    const note = !notifSupported() ? 'notifUnsupported' : Notification.permission === 'denied' ? 'notifDenied' : '';
    $('notif-note').hidden = !note;
    $('notif-note').textContent = note ? t(note) : '';
    $('set-sound').checked = settings.sound;
    $('set-keybar').checked = keybarVisible();
    $('set-hidden').checked = settings.showHidden;
  }

  $('settings-pop').addEventListener('toggle', (e) => { if (e.newState === 'open') syncSettings(); });
  $('set-lang').addEventListener('change', (e) => { GD.setLang(e.target.value); relabel(); });
  $('set-font').addEventListener('change', (e) => { saveSetting('fontSize', Number(e.target.value)); applyFontSize(); });
  $('set-notif').addEventListener('change', async (e) => {
    if (e.target.checked && Notification.permission !== 'granted') await Notification.requestPermission();
    saveSetting('notifications', e.target.checked && Notification.permission === 'granted');
    syncSettings();
  });
  $('set-sound').addEventListener('change', (e) => {
    saveSetting('sound', e.target.checked);
    if (e.target.checked) { audioContext(); setTimeout(beep, 50); }
  });
  $('set-keybar').addEventListener('change', (e) => { saveSetting('keybar', e.target.checked); updateKeybar(); });
  $('set-hidden').addEventListener('change', (e) => GD.files.setShowHidden(e.target.checked));

  function relabel() {
    GD.applyI18n();
    renderTabs();
    for (const row of sessionRows.values()) row.el.remove();
    sessionRows.clear();
    renderSessions();
    renderStats();
    syncSettings();
    GD.files.relabel();
  }

  // ===================== shortcuts =====================
  const SHORTCUTS = [
    ['Alt 1–9', 'sc_tab'], ['Alt [  Alt ]', 'sc_cycle'], ['Alt N', 'sc_new'], ['Alt W', 'sc_close'],
    ['Alt K', 'sc_switch'], ['Alt E', 'sc_files'], ['Alt A', 'sc_attention'],
  ];
  $('shortcut-list').append(...SHORTCUTS.flatMap(([keys, label]) => [h('dt', {}, h('kbd', { text: keys })), h('dd', { 'data-i18n': label })]));

  function cycleTab(step) {
    if (!tabs.length) return;
    const i = tabs.indexOf(activeTab());
    activate(tabs[(i + step + tabs.length) % tabs.length].id);
  }

  function shortcutFor(code) {
    const digit = /^Digit([1-9])$/.exec(code);
    if (digit) return () => { const tab = tabs[Number(digit[1]) - 1]; if (tab) activate(tab.id); };
    return {
      BracketLeft: () => cycleTab(-1),
      BracketRight: () => cycleTab(1),
      KeyN: newTab,
      KeyW: () => { if (activeId) closeTab(activeId); },
      KeyK: openSessions,
      KeyE: () => GD.files.toggle(),
      KeyA: peekNextWaiting,
    }[code];
  }

  // Physical key codes, so non-US layouts and macOS Option characters behave the same.
  function onShortcut(e) {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const run = shortcutFor(e.code);
    if (!run) return;
    const blocking = [...document.querySelectorAll('dialog[open]')].some((d) => d !== sessionsDialog && d !== peekDialog);
    if (blocking) return;
    e.preventDefault();
    e.stopPropagation();
    if (sessionsDialog.open) sessionsDialog.close();
    if (peekDialog.open && e.code !== 'KeyA') peekDialog.close();
    GD.closeMenu();
    GD.closePopovers();
    run();
  }
  document.addEventListener('keydown', onShortcut, true);

  // ===================== key bar =====================
  const narrow = window.matchMedia('(max-width: 700px)');
  const keybarVisible = () => (settings.keybar === null ? narrow.matches || GD.coarsePointer.matches : settings.keybar);
  let ctrlArmed = false;
  let ctrlButton = null;

  const arrow = (final, key) => ({ label: { A: '↑', B: '↓', C: '→', D: '←' }[final], name: key, cursorKey: final, api: { keys: [key] } });
  const BAR_KEYS = [
    { label: 'Esc', data: '\x1b', api: { keys: ['Escape'] } },
    { label: 'Tab', data: '\t', api: { keys: ['Tab'] } },
    { label: '⇧Tab', name: 'Shift Tab', data: '\x1b[Z', api: { keys: ['BTab'] } },
    { label: 'Ctrl', sticky: true },
    arrow('D', 'Left'), arrow('B', 'Down'), arrow('A', 'Up'), arrow('C', 'Right'),
    { label: '^C', name: 'Ctrl C', data: '\x03', api: { keys: ['C-c'] } },
    { label: '/', data: '/', api: { text: '/' } },
    { label: '-', data: '-', api: { text: '-' } },
    { label: '|', data: '|', api: { text: '|' } },
    { label: '⏎', name: 'Enter', data: '\r', api: { keys: ['Enter'] } },
  ];

  function setCtrl(on) {
    ctrlArmed = on;
    ctrlButton.setAttribute('aria-pressed', String(on));
  }

  const controlCode = (ch) => (/^[a-z@[\\\]^_]$/i.test(ch) ? String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 31) : null);

  // Types straight into xterm when reachable; returns false so the caller can use the API.
  function typeInTerminal(data) {
    const term = termOf(activeTab());
    if (!term) return false;
    if (term.input) term.input(data);
    else if (term._core && term._core.coreService) term._core.coreService.triggerDataEvent(data, true);
    else return false;
    return true;
  }

  function pressBarKey(key) {
    const tab = activeTab();
    if (!tab) return;
    if (key.sticky) { setCtrl(!ctrlArmed); return; }
    const term = termOf(tab);
    let data = key.data;
    if (key.cursorKey) data = (term && term.modes && term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + key.cursorKey;
    let payload = key.api;
    if (ctrlArmed) {
      const code = data.length === 1 && controlCode(data);
      if (code) { data = code; payload = { keys: ['C-' + key.data] }; }
      setCtrl(false);
    }
    if (!typeInTerminal(data)) send(tab.session, payload);
  }

  function sendControl(e, ch) {
    const code = controlCode(ch);
    setCtrl(false);
    if (!code) return;
    e.preventDefault();
    e.stopPropagation();
    typeInTerminal(code);
  }
  function onStickyKey(e) {
    if (ctrlArmed && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) sendControl(e, e.key);
  }
  // Soft keyboards report no usable keydown, only the inserted text.
  function onStickyInput(e) {
    if (ctrlArmed && e.data && e.data.length === 1) sendControl(e, e.data);
  }

  for (const key of BAR_KEYS) {
    const button = h('button', {
      type: 'button', class: 'key', text: key.label, 'aria-label': key.name || key.label,
      'aria-pressed': key.sticky ? 'false' : null,
      // Keeps focus (and the soft keyboard) in the terminal.
      onpointerdown: (e) => e.preventDefault(),
      onclick: () => pressBarKey(key),
    });
    if (key.sticky) ctrlButton = button;
    $('keybar').append(button);
  }

  function updateKeybar() {
    $('keybar').hidden = !keybarVisible();
  }
  narrow.addEventListener('change', updateKeybar);
  GD.coarsePointer.addEventListener('change', updateKeybar);

  // ===================== viewport + lifecycle =====================
  // Track the visual viewport so the on-screen keyboard never covers the terminal.
  function fitViewport() {
    const vv = window.visualViewport;
    if (!vv || vv.scale > 1.01) return;
    document.documentElement.style.setProperty('--app-height', vv.height + 'px');
    document.documentElement.style.setProperty('--app-top', vv.offsetTop + 'px');
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitViewport);
    window.visualViewport.addEventListener('scroll', fitViewport);
  }

  document.addEventListener('visibilitychange', () => {
    updateAttention();
    if (document.hidden) { clearTimeout(statsTimer); clearTimeout(peekTimer); schedulePoll(); return; }
    pollSessions();
    pollStats();
    if (peekDialog.open) loadPeek();
  });

  function restoreTabs() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_TABS) || 'null'); } catch (e) { /* corrupt: start fresh */ }
    for (const entry of (saved && Array.isArray(saved.tabs) ? saved.tabs : [])) {
      if (!entry) continue;
      const name = String(entry.name || displayName(String(entry.session || '')) || '').slice(0, 30);
      const session = entry.session || sessionNameFor(name);
      if (name && typeof session === 'string' && !tabFor(session)) addTab(name, session);
    }
    if (!tabs.length) addTab('main', 'g-main');
    const active = tabs[saved && saved.active] || tabs[0];
    activate(active.id);
  }

  GD.onDialogsClosed = focusTerminal;
  for (const dialog of document.querySelectorAll('dialog')) GD.wireDialog(dialog);
  for (const pop of document.querySelectorAll('.pop')) {
    pop.addEventListener('toggle', (e) => {
      const at = document.activeElement;
      if (e.newState === 'closed' && (at === document.body || at.matches('[popovertarget]'))) focusTerminal();
    });
  }
  $('new-tab').addEventListener('click', newTab);
  $('empty-new').addEventListener('click', newTab);
  $('empty-sessions').addEventListener('click', openSessions);
  $('sessions-toggle').addEventListener('click', openSessions);
  $('offline').addEventListener('click', () => { pollSessions(); pollStats(); });
  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }

  Object.assign(GD, {
    activeSession: () => (activeTab() || {}).session || null,
    stateOf, send, focusTerminal,
  });

  document.addEventListener('DOMContentLoaded', () => {
    GD.applyI18n();
    fitViewport();
    updateKeybar();
    restoreTabs();
    pollSessions();
    pollStats();
  });
})();
