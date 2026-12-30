'use strict';
/*
 * What can be done in a workspace's browser (session.js): the verbs of `ghostdev browser` and
 * the raw input of a user who has taken over. Every function works on one running session.
 */
const crypto = require('crypto');
const { keyEvent, pressKey } = require('../../lib/cdp');
const { build, render, squash, clip, shortUrl, EDITABLE, roleOf } = require('./snapshot');
const { redact } = require('../shared/redact');

const SETTLE_MS = 10 * 1000;    // for a page an action leads to
const EVAL_MS = 10 * 1000;
const EVAL_CHARS = 20000;
const MAX_SHOT_HEIGHT = 10000;
const MAX_FRAMES = 30;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (text) => crypto.createHash('sha256').update(String(text)).digest('base64');

// Autofill hints of fields whose content is nobody else's business, besides type=password.
const SECRET_FIELD = /\b(current-password|new-password|one-time-code|cc-(number|csc|exp|exp-month|exp-year))\b/i;

/*
 * What a page is asked to run on an element. Each is a function's source for
 * Runtime.callFunctionOn, with `this` the element.
 */
const IN_PAGE = {
  // What lies over the middle of the element, if something else does.
  cover: `function () {
    const el = this.nodeType === 1 ? this : this.parentElement;
    const r = [...el.getClientRects()].find((b) => b.width > 0 && b.height > 0);
    if (!r) return null;
    const root = el.getRootNode();
    const hit = (root.elementFromPoint ? root : document).elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return null;
    if (el.labels && [...el.labels].some((l) => l.contains(hit))) return null;
    return hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : typeof hit.className === 'string' && hit.className ? '.' + hit.className.trim().split(/\\s+/)[0] : '');
  }`,
  // Ready to be typed into: 'text', 'set' (a value the keyboard cannot write) or why not.
  edit: `function (append) {
    let el = this.nodeType === 1 ? this : this.parentElement;
    if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !el.isContentEditable) el = el.querySelector('input, textarea, [contenteditable=""], [contenteditable="true"]') || el;
    if (el.tagName === 'SELECT') return 'select';
    if (el.disabled || el.readOnly) return 'locked';
    if (el.tagName === 'INPUT' && /^(checkbox|radio|button|submit|reset|image|file|hidden)$/.test(el.type)) return 'no';
    el.focus();
    if (el.tagName === 'INPUT' && /^(date|time|datetime-local|month|week|color|range)$/.test(el.type)) return 'set';
    if (/^(INPUT|TEXTAREA)$/.test(el.tagName)) {
      if (!append) el.select();
      else { try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) { /* number, email */ } }
      return 'text';
    }
    if (!el.isContentEditable) return 'no';
    const range = document.createRange();
    range.selectNodeContents(el);
    if (append) range.collapse(false);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return 'text';
  }`,
  set: `function (value) {
    const el = this.nodeType === 1 && this.tagName === 'INPUT' ? this : this.querySelector('input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value;
  }`,
  choose: `function (wanted) {
    const el = this.nodeType === 1 ? this : this.parentElement;
    if (el.tagName !== 'SELECT') return { not: true };
    const all = [...el.options].filter((o) => !o.disabled);
    const text = (o) => (o.label || o.text).replace(/\\s+/g, ' ').trim();
    const found = wanted.map((w) => all.find((o) => o.value === w) || all.find((o) => text(o) === w.trim()) || all.find((o) => text(o).toLowerCase() === w.trim().toLowerCase()));
    if (el.disabled || found.some((o) => !o) || (found.length > 1 && !el.multiple)) return { disabled: el.disabled, single: found.length > 1 && !el.multiple, options: all.slice(0, 40).map(text) };
    if (el.multiple) for (const o of el.options) o.selected = found.includes(o);
    else el.selectedIndex = found[0].index;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { chosen: found.map(text) };
  }`,
  focus: 'function () { (this.nodeType === 1 ? this : this.parentElement).focus(); }',
  visible: 'function () { const el = this.nodeType === 1 ? this : this.parentElement; return el.isConnected && [...el.getClientRects()].some((r) => r.width > 0 && r.height > 0); }'
};

// fail(status, code, message, params) makes the error to throw.
function createActions({ session, policy, fail, navigationMs }) {
  const { send } = session;

  function current(tabId) {
    const tab = tabId ? session.tabs.get(tabId) : session.active();
    if (tab) return tab;
    if (tabId) throw fail(404, 'tab', `there is no tab ${tabId} (see: ghostdev browser tabs)`, { tab: tabId });
    throw fail(409, 'notOpen', 'no page is open: ghostdev browser open <url>');
  }

  // ---- addresses ---------------------------------------------------------------

  // "localhost:3000/x", ":3000", "example.com", "https://..." -> a URL that may be opened.
  function address(text) {
    const raw = String(text || '').trim();
    if (!raw || raw.length > 4096 || /[\u0000-\u0020]/.test(raw)) throw fail(400, 'url', 'give an address without spaces, such as http://localhost:3000/');
    if (raw === 'about:blank') return raw;
    const scheme = /^([a-z][a-z0-9+.-]*):(?!\d+(?:[/?#]|$))/i.exec(raw);
    if (scheme && !/^https?$/i.test(scheme[1])) throw fail(400, 'scheme', `${scheme[1].toLowerCase()}: addresses are not opened, only http and https`, { scheme: scheme[1].toLowerCase() });
    const local = /^(localhost|[^/?#]*\.localhost|\d+\.\d+\.\d+\.\d+|\[[^\]]*\])?(:\d+)?([/?#]|$)/i.test(raw);
    let url;
    try { url = new URL(scheme ? raw : local ? `http://${raw.startsWith(':') ? 'localhost' : ''}${raw}` : `https://${raw}`); } catch (e) { throw fail(400, 'url', `${clip(raw, 100)} is not an address`); }
    if (!/^https?:$/.test(url.protocol) || !url.hostname) throw fail(400, 'url', `${clip(raw, 100)} is not an address`);
    if (url.username || url.password) throw fail(400, 'urlSecret', 'an address with a user name or password in it is not opened');
    return url.href;
  }

  const refused = (b) => fail(409, 'blocked', `blocked: ${b.message}`, { reason: b.code, host: b.host, port: b.port });

  // Asked before the browser is, for an answer that says why. The proxy asks again.
  async function allowed(url) {
    if (url === 'about:blank') return;
    const to = new URL(url);
    try { await policy.check(to.hostname, Number(to.port) || (to.protocol === 'https:' ? 443 : 80)); } catch (e) {
      if (e.blocked) throw refused(e);
      throw fail(502, 'unreachable', `${to.hostname} was not found (${e.code || e.message})`, { host: to.hostname });
    }
  }

  // Until the page has loaded, or enough of it has: some never stop loading.
  async function loaded(tab, loads, ms) {
    const deadline = Date.now() + ms;
    const began = Date.now();
    while (!tab.closed && Date.now() < deadline) {
      if (tab.loads > loads && !tab.loading) return true;
      if (tab.loads > loads && tab.domReady > began && Date.now() - tab.domReady > 4000) return true;
      if (tab.dialog) return true;
      await sleep(25);
    }
    return false;
  }

  // After something that may lead elsewhere: a moment for it to start, then until it is there.
  async function settle(tab, loads) {
    await sleep(120);
    if (tab.loads > loads || tab.loading) await loaded(tab, loads - (tab.loading && tab.loads === loads ? 1 : 0), SETTLE_MS);
  }

  const where = (tab) => ({ tab: tab.id, url: redactUrl(tab.url), title: tab.title });

  async function outcome(tab, extra) {
    const now = !tab.closed ? tab : session.active() || tab;
    if (!now.closed && !now.dialog) await session.readTitle(now);
    const doc = now.document;
    return Object.assign(where(now), doc && doc.refused ? { blocked: doc.refused.message } : {}, doc && doc.status >= 400 ? { status: doc.status } : {}, extra);
  }

  async function navigate(tab, url) {
    const loads = tab.loads, began = Date.now();
    tab.document = null;
    tab.asked = null;
    let answer;
    try { answer = await send('Page.navigate', { url }, tab.sessionId); } catch (e) {
      if (!e.timeout) throw fail(502, 'failed', `the page could not be opened: ${e.message}`);
      answer = {};
    }
    const done = answer.errorText || !answer.loaderId ? true : await loaded(tab, loads, navigationMs);
    if (tab.document && (tab.document.refused || tab.document.silent) || answer.errorText) {
      // A redirect that was refused as a tunnel leaves no document, only the address it asked for.
      // Refusals of other addresses say nothing about this one: Chrome asks Google things of its
      // own around a download, and other tabs go on.
      const at = (tab.document && tab.document.url) || tab.asked || url;
      const why = (tab.document && tab.document.refused) || session.refusalFor(at, began);
      if (why) throw refused(why);
      // Not a page but a file: the browser took it as a download.
      if (answer.errorText === 'net::ERR_ABORTED') { await sleep(300); return outcome(tab, { note: 'the address did not lead to a page (a download, or nothing)' }); }
      throw fail(502, 'unreachable', `${new URL(at).host} did not answer${answer.errorText ? ` (${answer.errorText.replace('net::', '')})` : ''}`, { host: new URL(at).host });
    }
    if (!done) { await send('Page.stopLoading', {}, tab.sessionId).catch(() => {}); return outcome(tab, { note: `still loading after ${Math.round(navigationMs / 1000)} seconds; what had arrived is there` }); }
    await sleep(60); // the first scripts of the page
    return outcome(tab);
  }

  async function open(text, { fresh = false, tabId } = {}) {
    const url = address(text);
    await allowed(url);
    let tab = tabId ? current(tabId) : session.active();
    if (fresh || !tab) {
      const blank = fresh && tab && tab.url === 'about:blank' && session.tabs.size === 1;
      if (!blank) tab = await session.addTab();
      if (!tab) throw fail(409, 'tabs', 'too many tabs are open: close one first (ghostdev browser close <tab>)');
    }
    session.activate(tab.id);
    return navigate(tab, url);
  }

  async function history(by) {
    const tab = current();
    const { currentIndex, entries } = await send('Page.getNavigationHistory', {}, tab.sessionId);
    const entry = entries[currentIndex + by];
    if (!entry || (by < 0 && entry.url === 'about:blank')) throw fail(409, 'history', by < 0 ? 'there is nothing to go back to' : 'there is nothing to go forward to');
    const loads = tab.loads;
    tab.document = null;
    await send('Page.navigateToHistoryEntry', { entryId: entry.id }, tab.sessionId);
    await settle(tab, loads);
    return outcome(tab);
  }

  async function reload() {
    const tab = current();
    const loads = tab.loads;
    tab.document = null;
    await send('Page.reload', {}, tab.sessionId);
    await loaded(tab, loads, navigationMs);
    return outcome(tab);
  }

  async function historyState(tab) {
    try {
      const { currentIndex, entries } = await send('Page.getNavigationHistory', {}, tab.sessionId);
      return { back: currentIndex > 0 && entries[currentIndex - 1].url !== 'about:blank', forward: currentIndex < entries.length - 1 };
    } catch (e) { return { back: false, forward: false }; }
  }

  // ---- the page as text --------------------------------------------------------------

  function refOf(tab, sessionId, backendId, role, name) {
    const key = `${sessionId}:${backendId}`;
    let ref = tab.refs.get(key);
    if (!ref) { ref = session.nextRef(); tab.refs.set(key, ref); }
    tab.byRef.set(ref, { ref, sessionId, backendId, role, name: clip(name, 60) });
    return ref;
  }
  function entryOf(tab, ref) {
    const text = String(ref || '').trim().replace(/^\[?(?:ref=)?|\]$/g, '');
    if (!/^e\d+$/.test(text)) throw fail(400, 'ref', `"${clip(String(ref), 40)}" is not a reference such as e12 (see: ghostdev browser snapshot)`, { ref: clip(String(ref), 40) });
    const entry = tab.byRef.get(text);
    if (!entry) throw fail(409, 'stale', `${text} is not on this page: take a new snapshot`, { ref: text });
    return entry;
  }
  const label = (entry) => `${entry.role}${entry.name ? ` ${JSON.stringify(redact(entry.name))}` : ''} [${entry.ref}]`;

  // What the accessibility tree does not say about elements, for every element of one session.
  async function domFacts(sessionId) {
    const facts = new Map();
    let shot;
    try { shot = await send('DOMSnapshot.captureSnapshot', { computedStyles: [] }, sessionId); } catch (e) { return facts; }
    const text = (i) => (i >= 0 ? shot.strings[i] : '');
    for (const { nodes } of shot.documents) {
      const clickable = new Set((nodes.isClickable && nodes.isClickable.index) || []);
      nodes.backendNodeId.forEach((id, i) => {
        const tag = text(nodes.nodeName[i]);
        const field = tag === 'INPUT' || tag === 'TEXTAREA';
        if (!field && !clickable.has(i)) return;
        const attributes = {};
        const flat = nodes.attributes[i] || [];
        for (let k = 0; k < flat.length; k += 2) attributes[text(flat[k])] = text(flat[k + 1]);
        const type = tag === 'TEXTAREA' ? 'textarea' : field ? (attributes.type || 'text').toLowerCase() : '';
        facts.set(id, {
          type, clickable: clickable.has(i) && tag !== 'BODY' && tag !== 'HTML', placeholder: attributes.placeholder || '',
          secret: type === 'password' || SECRET_FIELD.test(attributes.autocomplete || '')
        });
      });
    }
    return facts;
  }

  // Every tree of a tab: its own, those of frames in the same process, and of frames elsewhere.
  async function trees(tab, { facts = true } = {}) {
    const inFrames = new Map(); // `${sessionId}:${backendId of the iframe element}` -> { sessionId, nodes, url }
    let main = null, count = 0;
    for (const [sessionId, entry] of [...session.bySession]) {
      if (entry.tab !== tab) continue;
      let frameTree;
      try { ({ frameTree } = await send('Page.getFrameTree', {}, sessionId)); } catch (e) { if (sessionId === tab.sessionId) throw e; continue; }
      const dom = facts ? await domFacts(sessionId) : new Map();
      const walk = async ({ frame, childFrames = [] }, owner) => {
        if (count++ >= MAX_FRAMES) return;
        const { nodes } = await send('Accessibility.getFullAXTree', { frameId: frame.id }, sessionId);
        const tree = { sessionId, nodes, url: frame.url, dom };
        if (owner) inFrames.set(owner, tree); else main = tree;
        for (const child of childFrames) {
          try {
            const { backendNodeId } = await send('DOM.getFrameOwner', { frameId: child.frame.id }, sessionId);
            await walk(child, `${sessionId}:${backendNodeId}`);
          } catch (e) { /* the frame went away meanwhile */ }
        }
      };
      let owner = null;
      if (entry.parent) {
        try { owner = `${entry.parent}:${(await send('DOM.getFrameOwner', { frameId: entry.frameId }, entry.parent)).backendNodeId}`; } catch (e) { continue; }
      }
      try { await walk(frameTree, owner); } catch (e) { if (sessionId === tab.sessionId) throw e; }
    }
    return { main, inFrames };
  }

  async function snapshot({ ref, interactive = false, all = false, maxLines } = {}) {
    const tab = current();
    if (tab.dialog) throw fail(409, 'dialog', 'the page is waiting for an answer to a dialog');
    const from = ref ? entryOf(tab, ref) : null;
    await session.readTitle(tab);
    const { main, inFrames } = await trees(tab);
    const context = (tree) => ({
      ref: (backendId, role, name) => refOf(tab, tree.sessionId, backendId, role, name),
      dom: (backendId) => tree.dom.get(backendId),
      hidden: (backendId, value) => session.hidden.has(digest(squash(value))),
      frame: (backendId) => { const inner = inFrames.get(`${tree.sessionId}:${backendId}`); return inner ? { tree: inner, ctx: context(inner) } : null; }
    });
    let tree = main;
    if (from) tree = [main, ...inFrames.values()].find((t) => t.sessionId === from.sessionId && t.nodes.some((n) => n.backendDOMNodeId === from.backendId));
    if (!tree) throw fail(409, 'stale', `${ref} is not on this page: take a new snapshot`, { ref });
    const items = build(tree, context(tree), { root: from ? from.backendId : null, fullText: all });
    const page = render(items, Object.assign({ interactive }, all ? { maxLines: 3000, maxChars: 120000 } : {}, maxLines ? { maxLines } : {}));
    const { cssLayoutViewport: view, cssContentSize: content } = await send('Page.getLayoutMetrics', {}, tab.sessionId);
    return Object.assign(where(tab), { text: page.text, lines: page.lines, shown: page.shown, ref: from ? from.ref : null,
      viewport: { width: view.clientWidth, height: view.clientHeight }, scroll: { y: Math.round(view.pageY), height: Math.round(content.height) } });
  }

  // Values of the fields of every tab, as digests: what the user typed while driving is
  // recognised by comparing before and after, and never shown to the agent.
  async function fieldValues(tab) {
    const values = new Set();
    try {
      const { main, inFrames } = await trees(tab, { facts: false });
      for (const { nodes } of [main, ...inFrames.values()]) {
        for (const node of nodes) {
          const value = node.value && node.value.value;
          if (value !== undefined && value !== '' && (EDITABLE.has(roleOf(node)) || (node.properties || []).some((p) => p.name === 'editable'))) values.add(digest(squash(value)));
        }
      }
    } catch (e) { /* a page that is going away has nothing to hide */ }
    return values;
  }

  // ---- acting ------------------------------------------------------------------------------

  async function call(entry, source, args = []) {
    let object;
    try { ({ object } = await send('DOM.resolveNode', { backendNodeId: entry.backendId }, entry.sessionId)); } catch (e) { throw fail(409, 'stale', `${entry.ref} is no longer on the page: take a new snapshot`, { ref: entry.ref }); }
    try {
      const { result, exceptionDetails } = await send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: source, arguments: args.map((value) => ({ value })), returnByValue: true, userGesture: true }, entry.sessionId);
      if (exceptionDetails) throw fail(502, 'failed', `the page refused: ${clip(exceptionDetails.text, 200)}`);
      return result.value;
    } finally { send('Runtime.releaseObject', { objectId: object.objectId }, entry.sessionId).catch(() => {}); }
  }

  // Where a frame that lives in another process sits in the tab.
  async function frameOffset(sessionId) {
    const at = { x: 0, y: 0 };
    for (let entry = session.bySession.get(sessionId); entry && entry.parent; entry = session.bySession.get(entry.parent)) {
      const { backendNodeId } = await send('DOM.getFrameOwner', { frameId: entry.frameId }, entry.parent);
      const { model } = await send('DOM.getBoxModel', { backendNodeId }, entry.parent);
      at.x += model.content[0];
      at.y += model.content[1];
    }
    return at;
  }

  // The element's box in the tab's viewport, scrolled into view.
  async function box(entry) {
    const gone = () => fail(409, 'stale', `${entry.ref} is no longer on the page: take a new snapshot`, { ref: entry.ref });
    const unseen = () => fail(409, 'notVisible', `${label(entry)} has no place on the page (hidden or empty)`, { ref: entry.ref });
    try { await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendId }, entry.sessionId); } catch (e) { throw /layout object|not have a layout/i.test(e.message) ? unseen() : gone(); }
    await sleep(30);
    let quads;
    try { ({ quads } = await send('DOM.getContentQuads', { backendNodeId: entry.backendId }, entry.sessionId)); } catch (e) { throw unseen(); }
    const boxes = quads.map((q) => { const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]]; const x = Math.min(...xs), y = Math.min(...ys); return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }; });
    const found = boxes.find((b) => b.width > 0.5 && b.height > 0.5);
    if (!found) throw unseen();
    const offset = await frameOffset(entry.sessionId);
    return Object.assign(found, { x: found.x + offset.x, y: found.y + offset.y });
  }

  async function mouse(tab, at, { clicks = 1, button = 'left', press = true } = {}) {
    const x = at.x + at.width / 2, y = at.y + at.height / 2;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, tab.sessionId);
    for (let i = 1; press && i <= clicks; i++) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'right' ? 2 : 1, clickCount: i }, tab.sessionId);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i }, tab.sessionId);
    }
  }

  // Runs `act` on an element of the current tab and says where that led.
  async function on(ref, accept, verb, act) {
    const tab = current();
    const entry = entryOf(tab, ref);
    const loads = tab.loads, url = tab.url;
    tab.answerNext = accept ? { text: typeof accept === 'string' ? accept : undefined } : null;
    let extra;
    try { extra = await act(tab, entry); await settle(tab, loads); } finally { tab.answerNext = null; }
    const done = `${verb} ${label(entry)}`;
    return outcome(tab, Object.assign({ did: done, target: redact(entry.name) || entry.role, moved: tab.url !== url || tab.loads > loads || !!tab.closed }, extra));
  }

  const click = (ref, { accept, double, right } = {}) => on(ref, accept, double ? 'double-clicked' : right ? 'right-clicked' : 'clicked', async (tab, entry) => {
    const at = await box(entry);
    const cover = await call(entry, IN_PAGE.cover);
    await mouse(tab, at, { clicks: double ? 2 : 1, button: right ? 'right' : 'left' });
    return cover ? { note: `${clip(squash(cover), 80)} lies over it and probably got the click` } : {};
  });

  const hover = (ref) => on(ref, false, 'moved the pointer to', async (tab, entry) => { await mouse(tab, await box(entry), { press: false }); });

  const type = (ref, text, { append = false, submit = false, accept } = {}) => on(ref, accept, 'typed into', async (tab, entry) => {
    const at = await box(entry);
    // The keyboard goes to the frame that has the focus: one in another process gets it by a click.
    if (entry.sessionId !== tab.sessionId) await mouse(tab, at);
    const kind = await call(entry, IN_PAGE.edit, [append]);
    if (kind === 'select') throw fail(409, 'notEditable', `${label(entry)} is a list: use ghostdev browser select ${entry.ref} <option>`, { ref: entry.ref });
    if (kind === 'locked') throw fail(409, 'notEditable', `${label(entry)} is disabled or read-only`, { ref: entry.ref });
    if (kind === 'no') throw fail(409, 'notEditable', `${label(entry)} is not a field to type into`, { ref: entry.ref });
    if (kind === 'set') {
      const now = await call(entry, IN_PAGE.set, [text]);
      if (text && !now) throw fail(400, 'value', `${label(entry)} does not take that value; dates are written 2026-01-31, times 14:05, colours #aabbcc`, { ref: entry.ref });
    } else if (text) await send('Input.insertText', { text }, tab.sessionId);
    else if (!append) await pressKey((method, params) => send(method, params, tab.sessionId), 'Delete');
    if (submit) await pressKey((method, params) => send(method, params, tab.sessionId), 'Enter');
  });

  const select = (ref, values) => on(ref, false, 'chose in', async (tab, entry) => {
    const answer = await call(entry, IN_PAGE.choose, [values]);
    if (answer.not) throw fail(409, 'notEditable', `${label(entry)} is not a native list: click it, take a snapshot, and click the option`, { ref: entry.ref });
    if (!answer.chosen) {
      throw fail(409, 'option', answer.disabled ? `${label(entry)} is disabled` : answer.single ? `${label(entry)} takes one option` : `no such option; there are: ${clip(answer.options.map((o) => JSON.stringify(o)).join(', '), 1500)}`, { ref: entry.ref });
    }
    return { chosen: answer.chosen };
  });

  async function press(key, { ref, accept } = {}) {
    try { keyEvent(key); } catch (e) { throw fail(400, 'key', `${e.message}; keys are written Enter, Escape, Tab, ArrowDown, Control+A, F2, x`); }
    const go = (tab) => pressKey((method, params) => send(method, params, tab.sessionId), key);
    if (ref) return on(ref, accept, `pressed ${key} in`, async (tab, entry) => { await box(entry); await call(entry, IN_PAGE.focus); await go(tab); });
    const tab = current();
    const loads = tab.loads;
    tab.answerNext = accept ? {} : null;
    try { await go(tab); await settle(tab, loads); } finally { tab.answerNext = null; }
    return outcome(tab, { did: `pressed ${key}`, target: key, moved: tab.loads > loads });
  }

  const WAYS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
  async function scroll(to = 'down', { ref, amount } = {}) {
    const tab = current();
    const view = session.viewport();
    if (/^\[?(ref=)?e\d+/.test(to)) { const entry = entryOf(tab, to); await box(entry); }
    else if (to === 'top' || to === 'bottom') await send('Runtime.evaluate', { expression: `scrollTo({ top: ${to === 'top' ? 0 : 'document.documentElement.scrollHeight'}, behavior: 'instant' })` }, tab.sessionId);
    else if (WAYS[to]) {
      const at = ref ? await box(entryOf(tab, ref)) : { x: 0, y: 0, width: view.width, height: view.height };
      const by = amount || Math.round((to === 'left' || to === 'right' ? view.width : view.height) * 0.8);
      const x = Math.min(view.width - 1, Math.max(0, at.x + at.width / 2)), y = Math.min(view.height - 1, Math.max(0, at.y + at.height / 2));
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: WAYS[to][0] * by, deltaY: WAYS[to][1] * by }, tab.sessionId);
    } else throw fail(400, 'scroll', 'scroll up, down, left, right, top, bottom, or to a reference such as e12');
    await sleep(250);
    const { cssLayoutViewport: v, cssContentSize: content } = await send('Page.getLayoutMetrics', {}, tab.sessionId);
    return outcome(tab, { did: `scrolled ${to}`, target: '', scroll: { y: Math.round(v.pageY), height: Math.round(content.height), view: v.clientHeight } });
  }

  // ---- waiting ---------------------------------------------------------------------------------

  // Looks in the tab's own document and in those of its frames.
  async function pageHas(tab, text) {
    for (const [sessionId, entry] of [...session.bySession]) {
      if (entry.tab !== tab) continue;
      const expression = `(() => { const want = ${JSON.stringify(squash(text))}; const look = (d) => { if (!d || !d.body) return false; if (d.body.innerText.replace(/\\s+/g, ' ').includes(want)) return true;
        return [...d.querySelectorAll('iframe')].some((f) => { try { return look(f.contentDocument); } catch (e) { return false; } }); }; return look(document); })()`;
      const found = await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId).catch(() => null);
      if (found && found.result.value === true) return true;
    }
    return false;
  }

  async function wait(kind, value, { ms, stop = () => false }) {
    const tests = {
      text: (tab) => pageHas(tab, value),
      gone: async (tab) => !tab.loading && !(await pageHas(tab, value)),
      url: (tab) => tab.url.includes(value),
      idle: (tab) => { if (tab.loading || [...tab.requests.values()].some((r) => !r.quiet)) tab.busyAt = Date.now(); return Date.now() - (tab.busyAt || 0) > 500; },
      ref: async (tab) => { try { return await call(entryOf(tab, value), IN_PAGE.visible); } catch (e) { return false; } }
    };
    if (kind === 'ref') entryOf(current(), value);
    else if (!tests[kind]) throw fail(400, 'wait', 'wait for: text TEXT, gone TEXT, url PART, idle, a reference, or a number of milliseconds');
    if (kind === 'idle') current().busyAt = Date.now();
    const deadline = Date.now() + ms;
    for (;;) {
      if (stop()) throw fail(409, 'userControl', 'the user has taken over the browser');
      const tab = current();
      if (await tests[kind](tab)) return outcome(tab, { did: `waited for ${kind}${value ? ` ${JSON.stringify(clip(String(value), 80))}` : ''}` });
      if (Date.now() > deadline) throw fail(409, 'waitTimeout', `still not so after ${Math.round(ms / 1000)} seconds`, { seconds: Math.round(ms / 1000) });
      await sleep(100);
    }
  }

  async function evaluate(expression) {
    const tab = current();
    // As in the console: top-level await works. The value is fetched after, because in that mode
    // a promise that is the value itself is not waited for.
    const until = Date.now() + EVAL_MS;
    const ask = async (method, params) => {
      const r = await send(method, params, tab.sessionId, { timeout: Math.max(1000, until - Date.now()) }).catch((e) => { throw fail(502, 'failed', e.message); });
      if (r.exceptionDetails) throw fail(409, 'evalError', clip((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text, 2000));
      return r.result;
    };
    let result = await ask('Runtime.evaluate', { expression, awaitPromise: true, replMode: true, timeout: EVAL_MS });
    if (result.objectId) {
      const { objectId } = result;
      result = result.subtype === 'promise' ? await ask('Runtime.awaitPromise', { promiseObjectId: objectId, returnByValue: true })
        : await ask('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return this; }', returnByValue: true });
      send('Runtime.releaseObject', { objectId }, tab.sessionId).catch(() => {});
    }
    const text = result.type === 'undefined' ? 'undefined' : result.value !== undefined ? JSON.stringify(result.value, null, 1) : result.unserializableValue || result.description || result.type;
    return outcome(tab, { value: clip(text, EVAL_CHARS) });
  }

  // ---- pictures ------------------------------------------------------------------------------------

  async function screenshot({ full = false, ref } = {}) {
    const tab = current();
    const options = { format: 'png' };
    let entry = null;
    if (ref) {
      entry = entryOf(tab, ref);
      const at = await box(entry);
      const { cssVisualViewport: v } = await send('Page.getLayoutMetrics', {}, tab.sessionId);
      options.clip = { x: Math.max(0, at.x + v.pageX), y: Math.max(0, at.y + v.pageY), width: Math.ceil(at.width), height: Math.min(MAX_SHOT_HEIGHT, Math.ceil(at.height)), scale: 1 };
      options.captureBeyondViewport = true;
    } else if (full) {
      const { cssContentSize: c } = await send('Page.getLayoutMetrics', {}, tab.sessionId);
      options.clip = { x: 0, y: 0, width: Math.min(4000, Math.ceil(c.width)), height: Math.min(MAX_SHOT_HEIGHT, Math.ceil(c.height)), scale: 1 };
      options.captureBeyondViewport = true;
    }
    const { data } = await send('Page.captureScreenshot', options, tab.sessionId);
    const png = Buffer.from(data, 'base64');
    return { png, result: await outcome(tab, { did: `took a picture of ${entry ? label(entry) : full ? 'the whole page' : 'the page'}`, size: { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } }) };
  }

  // ---- what went wrong ----------------------------------------------------------------------------

  // Entries since the last time. What was recorded while the user was driving is only counted.
  function since(log, all, wanted, shape) {
    const fresh = log.entries.filter((e) => e.seq > log.read || all);
    if (!all) log.read = log.seq;
    const kept = fresh.filter((e) => !e.private && wanted(e));
    return { entries: kept.slice(-60).map(shape), more: Math.max(0, kept.length - 60), private: fresh.filter((e) => e.private && wanted(e)).length };
  }
  const line = (text, max) => clip(squash(redact(text)), max);
  function consoleLog({ all = false } = {}) {
    const tab = current();
    return Object.assign(where(tab), since(tab.console, all, (e) => all || ['error', 'warning', 'exception'].includes(e.level), (e) => ({ level: e.level, text: line(e.text, 1000), where: redactUrl(e.where) })));
  }
  function networkLog({ all = false } = {}) {
    const tab = current();
    return Object.assign(where(tab), since(tab.network, all, () => true, (e) => ({ method: e.method, url: redactUrl(e.url), type: e.type, status: e.status, error: e.error })));
  }

  // ---- the user's own hands ---------------------------------------------------------------------------

  const BUTTONS = { left: 1, right: 2, middle: 4 };
  // Sent in order and not waited for: a dialog the page opens holds the answers back.
  function input(events) {
    const tab = session.active();
    if (!tab || tab.dialog) return;
    const { width, height } = session.viewport();
    const say = (method, params) => { send(method, params, tab.sessionId).catch(() => {}); };
    session.glance();
    for (const e of events) {
      const at = { x: Math.round(e.x * width), y: Math.round(e.y * height), modifiers: e.mods };
      if (e.t === 'move') say('Input.dispatchMouseEvent', Object.assign({ type: 'mouseMoved', button: e.button || 'none', buttons: BUTTONS[e.button] || 0 }, at));
      else if (e.t === 'down') say('Input.dispatchMouseEvent', Object.assign({ type: 'mousePressed', button: e.button, buttons: BUTTONS[e.button], clickCount: e.clicks }, at));
      else if (e.t === 'up') say('Input.dispatchMouseEvent', Object.assign({ type: 'mouseReleased', button: e.button, clickCount: e.clicks }, at));
      else if (e.t === 'wheel') say('Input.dispatchMouseEvent', Object.assign({ type: 'mouseWheel', deltaX: e.dx, deltaY: e.dy }, at));
      else if (e.t === 'text') say('Input.insertText', { text: e.text });
      else if (e.t === 'key') {
        const text = e.down && e.text && !(e.mods & 7) ? e.text : undefined;
        say('Input.dispatchKeyEvent', { type: !e.down ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown', key: e.key, code: e.code, modifiers: e.mods, windowsVirtualKeyCode: e.vk, nativeVirtualKeyCode: e.vk, text, unmodifiedText: text, autoRepeat: !!e.repeat });
      }
    }
  }

  return { open, history, reload, historyState, snapshot, click, hover, type, select, press, scroll, wait, evaluate, screenshot, consoleLog, networkLog, fieldValues, input, current, outcome, where, address };
}

// Tokens in a query are not repeated to the agent.
function redactUrl(url) {
  const text = redact(url);
  return clip(text.replace(/([?&#](?:code|state|pw|pwd|pass|passwd|password|passphrase|pin|otp|sig|signature|key|auth|session|sid|jwt|id_token|access_token|refresh_token)=)[^&#\s]+/gi, '$1***'), 500);
}

module.exports = { createActions, redactUrl, shortUrl, digest };
