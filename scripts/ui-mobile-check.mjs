#!/usr/bin/env node
// Looks at every surface of the interface at phone sizes, as a touch screen, and fails on what
// makes a phone hard to use. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --ttyd --open --demo --fake-clis --fake-usage --preview -- node scripts/ui-mobile-check.mjs [--out PREFIX] [--size 390x844,...] [--only NAME,...]
//   scripts/ui-stack.sh --auth -- node scripts/ui-mobile-check.mjs      (the sign-in screen: the only surface there)
//
// Sizes (default): 360x740, 390x844, 430x932 upright, 844x390 on its side, 390x380, which is
// 390x844 with the on-screen keyboard open (the app sizes itself to the visual viewport), and
// tablets: 768x1024 and 820x1180 upright (phone layout), 1180x820 on its side (columns).
//
// In a stack with real terminals (--ttyd) it then runs scripts/ui-touch-check.mjs, which uses
// the terminal as a finger and a phone's keyboard do.
//
// At each size, on each surface, it fails on:
//   - the document being wider than the screen (something overflows sideways);
//   - a control that can be seen and touched being smaller than 40x40 px, or reaching past the
//     edge of the screen. ALLOW below lists the few exceptions, each with its reason;
//   - a text field, text area or select whose text is under 16 px (iOS Safari zooms the page
//     when such a field takes the focus);
//   - a side panel sheet that does not cover the screen, or lets it show through;
//   - text in a control with less contrast than WCAG AA asks (4.5:1, 3:1 for large text) against
//     the colours behind it; a picture behind is not looked at, disabled controls are exempt;
//   - an error on the console, an uncaught exception, a failed request.
// It also reports, without failing, text set under 12 px.
//
// --desktop re-shoots the same surfaces with a mouse instead (pair it with --size 1440x900), to
// see that a change for phones left the desktop alone: sizes of controls and fields are then
// not findings, only sideways overflow and browser errors are.
//
// A surface is "what a person has in front of them": the steps that open it, then the audit,
// then a screenshot PREFIX-NAME-SIZE.png (default /tmp/ghostdev-mobile). It sets up what the
// surfaces need: a workspace on demo/ whose agent is a stand-in that stays open, and a
// conversation for it (the fixture of the server's chat tests), with an approval pending.
//
// Exit status: 0 clean, 1 findings, 2 the run itself failed (a surface could not be opened).
// Desktop Chromium at phone sizes is not a phone: docs/mobile.md lists what only a device shows.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work, UI_STACK_FILES: files, UI_STACK_USER: user, UI_STACK_PASSWORD: password } = process.env;
if (!origin || !entry || !work) {
  console.error('ui-mobile-check: run it through scripts/ui-stack.sh --open --demo --fake-clis --fake-usage --preview -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-mobile');
const sizes = option('--size', '360x740,390x844,430x932,844x390,390x380,768x1024,820x1180,1180x820').split(',');
const only = option('--only', '').split(',').filter(Boolean);
const desktop = args.includes('--desktop');

// Controls that may stay under 40x40 px, and why. `sel` is matched with Element.matches.
const ALLOW = [
  { sel: 'input[type="range"]', why: 'a slider: the thumb is dragged along the whole track, which is as wide as its panel' },
  { sel: '.md a, .cv-text a, p a, li a, .field-hint a, .note a', why: 'a link inside running text (WCAG 2.5.8 exempts inline targets)' },
  { sel: '.skip', why: 'the skip link: off screen until a keyboard focuses it' },
  { sel: '.or-browser-device *, .or-browser-frame', why: 'the previewed page itself, not ghostdev' },
  { sel: '.df-code *, .df-row *, .xterm *', why: 'code and terminal text: selectable content, not controls' },
];

// Runs in the page. Everything it reports is something a finger could reach right now: in the
// viewport, not inert, and on top at its own centre.
const AUDIT = `window.__audit = (surface) => {
  const ALLOW = ${JSON.stringify(ALLOW.map((a) => a.sel))};
  const W = innerWidth, H = innerHeight;
  const result = { surface, overflow: [], small: [], font: [], tiny: [], faint: [] };
  const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (css) => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = css; paint.fillRect(0, 0, 1, 1); const d = paint.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const light = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrast = (el) => {
    const layers = [];
    let faded = 1;
    for (let p = el; p; p = p.parentElement) { const cs = getComputedStyle(p); layers.push(rgba(cs.backgroundColor)); faded *= Number(cs.opacity); if (layers[layers.length - 1][3] === 1) break; }
    const back = layers.reverse().reduce((under, layer) => over(layer, under), [15, 17, 23, 1]);
    const ink = rgba(getComputedStyle(el).color);
    ink[3] *= faded;
    const [a, b] = [light(over(ink, back)), light(back)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  };
  const wide = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  if (wide > W + 1) result.overflow.push('the document is ' + wide + ' px wide on a ' + W + ' px screen');
  const sheet = document.querySelector('.right');
  if (sheet && getComputedStyle(sheet).position === 'fixed' && sheet.getBoundingClientRect().height) {
    const at = sheet.getBoundingClientRect();
    if (at.left > 1 || at.right < W - 1 || rgba(getComputedStyle(sheet).backgroundColor)[3] < 1) result.overflow.push('the side panel is a sheet that does not cover the screen: ' + Math.round(at.left) + '..' + Math.round(at.right));
  }
  const name = (el) => {
    const text = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().replace(/\\s+/g, ' ').slice(0, 28);
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '') + (text ? ' "' + text + '"' : '');
  };
  const reachable = (el) => {
    if (el.closest('[inert]') || el.disabled) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= H || r.right <= 0 || r.left >= W) return null;
    const cs = getComputedStyle(el);
    if (cs.visibility !== 'visible' || cs.pointerEvents === 'none' || Number(cs.opacity) === 0) return null;
    const x = Math.min(W - 1, Math.max(0, r.left + r.width / 2)), y = Math.min(H - 1, Math.max(0, r.top + r.height / 2));
    const top = document.elementFromPoint(x, y);
    if (!top || !(top === el || el.contains(top) || top.contains(el))) return null;
    return r;
  };
  // Inside a row that scrolls sideways (tabs), reaching past the edge is how the rest is found.
  const scrolled = (el) => { for (let p = el.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth) return true; return false; };
  const controls = 'button, a[href], input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="treeitem"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="checkbox"], [role="switch"], [role="separator"][tabindex], [tabindex="0"]';
  const seen = new Set();
  for (const el of document.querySelectorAll(controls)) {
    let r = reachable(el);
    if (!r) continue;
    const field = el.matches('input, textarea, select') && !el.matches('[type="checkbox"], [type="radio"], [type="range"], [type="button"], [type="submit"], [type="file"], [type="color"]');
    if (field) {
      const px = parseFloat(getComputedStyle(el).fontSize);
      if (px < 16) result.font.push(name(el) + ' ' + px + 'px');
    }
    if (ALLOW.some((sel) => el.matches(sel))) continue;
    // A checkbox or radio is pressed through its label; a row of a tree through the row.
    let target = el;
    if (el.matches('input[type="checkbox"], input[type="radio"]')) target = el.closest('label') || el;
    if (target !== el) r = target.getBoundingClientRect();
    // A container that only holds other controls (a focusable list, a scroller) is not one.
    if (el.matches('[tabindex="0"]:not(button, a, input, select, textarea, summary, [role])') && el.querySelector(controls)) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    const w = Math.round(r.width * 10) / 10, h = Math.round(r.height * 10) / 10;
    if (!el.matches(':disabled, [aria-disabled="true"]') && !el.querySelector(controls)) {
      for (const part of [el, ...el.querySelectorAll('*')]) {
        if (![...part.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim()) || part.closest('svg')) continue;
        const box = part.getBoundingClientRect(), cs = getComputedStyle(part);
        if (!box.width || cs.visibility !== 'visible') continue;
        const px = parseFloat(cs.fontSize), ratio = contrast(part);
        if (ratio < (px >= 24 || (px >= 18.66 && Number(cs.fontWeight) >= 700) ? 3 : 4.5)) result.faint.push(name(part) + ' ' + ratio.toFixed(2) + ':1');
      }
    }
    if (w < 40 || h < 40) result.small.push(name(target) + ' ' + w + 'x' + h);
    else if ((r.right > W + 1 || r.left < -1) && !scrolled(target)) result.overflow.push(name(target) + ' reaches ' + Math.round(r.left) + '..' + Math.round(r.right) + ' on a ' + W + ' px screen');
  }
  // Text under 12 px, by the element that holds it: reported, not failed.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const tiny = new Map();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue.trim()) continue;
    const el = node.parentElement;
    if (!el || el.closest('[inert], svg, .offscreen')) continue;
    const px = parseFloat(getComputedStyle(el).fontSize);
    if (!(px < 12)) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= H || getComputedStyle(el).visibility !== 'visible') continue;
    const top = document.elementFromPoint(Math.min(W - 1, Math.max(0, r.left + r.width / 2)), Math.min(H - 1, Math.max(0, r.top + r.height / 2)));
    if (!top || !(top === el || el.contains(top) || top.contains(el))) continue;
    const key = el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/)[0] : '') + ' ' + px + 'px';
    tiny.set(key, (tiny.get(key) || 0) + 1);
  }
  result.tiny = [...tiny].map(([key, n]) => key + (n > 1 ? ' x' + n : ''));
  return 'AUDIT ' + JSON.stringify(result);
}; 'audit installed'`;

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, {
    method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const until = async (what, fn, ms = 30000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const js = (text) => text.replace(/\s*\n\s*/g, ' ');
const mod = (path, body) => js(`import('/js/${path}').then((m) => { ${body} })`);
const click = (sel) => `(document.querySelector(${JSON.stringify(sel)}) || { click() { throw new Error('nothing matches ${sel.replace(/'/g, '')}'); } }).click(); 'clicked'`;
// Back to the bare app between surfaces: no dialog, popover, menu, drawer or side panel.
const CLEAN = js(`(async () => {
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  for (const p of document.querySelectorAll('[popover]:not([popover="manual"])')) { try { p.hidePopover(); } catch (e) { /* not open */ } }
  document.querySelector('.menu')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  (await import('/js/app/shell.js')).closeDrawer();
  const panels = await import('/js/panels/host.js');
  if (panels.isOpen()) panels.close();
  return 'clean';
})()`);

let surfaces;
if (user && password) {
  surfaces = [
    { name: 'sign-in', first: '.login-form', steps: [] },
    { name: 'sign-in-typing', first: '.login-form', steps: ['--click', '.login-form input', '--type', 'someone'] },
  ];
} else {
  // The agent of the workspace: it answers --version and then stays, reading what is typed.
  const claude = join(work, 'bin', 'claude');
  writeFileSync(claude, '#!/bin/sh\ncase "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac\necho "stand-in agent: waiting"\nexec cat\n');
  chmodSync(claude, 0o755);
  const existing = (await api('GET', '/workspaces')).find((w) => w.name === 'demo' && w.agent === 'claude');
  const created = existing || await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'claude' });
  const ws = await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === created.id && w.status === 'ready'));
  const session = ws.sessions[0];
  // Its conversation, told to the server the way Claude Code's hooks do, with a command
  // waiting for approval.
  const settings = JSON.parse(readFileSync(join(work, 'state', 'hooks', `${session}.json`), 'utf8'));
  const hook = async (event, fields) => {
    const { url, headers } = settings.hooks[event][0].hooks[0];
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ hook_event_name: event, session_id: 's1', ...fields }) });
    if (!res.ok) throw new Error(`hook ${event}: ${res.status}`);
  };
  const projects = join(work, 'home', '.claude', 'projects', '-demo');
  mkdirSync(projects, { recursive: true });
  const transcript = join(projects, 's1.jsonl');
  writeFileSync(transcript, readFileSync(join(here, '..', 'server', 'test', 'fixtures', 'chat', 'session.jsonl'), 'utf8'));
  await hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/home/user/repo/app.js' }, transcript_path: transcript });
  await hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'git push origin main --force-with-lease && npm publish --access public', description: 'Push the branch and publish the package' } });
  // A second workspace with a name that does not fit, for the lists.
  if (!(await api('GET', '/workspaces')).some((w) => w.name.startsWith('a-very-long'))) {
    mkdirSync(join(files, 'notes'), { recursive: true });
    await api('POST', '/workspaces/create', { kind: 'dir', path: 'notes', name: 'a-very-long-workspace-name-that-cannot-fit-on-one-line-of-a-phone' });
  }

  // A folder no allowed one contains, for the dialogs that help with it.
  const outside = join(work, 'outside');
  mkdirSync(outside, { recursive: true });

  const select = mod('workbench/index.js', `m.select(${JSON.stringify(ws.id)}); return m.currentWorkspace()?.name;`);
  // The chat of the session or the terminal behind it. The way from one to the other appears a
  // moment after the workspace is shown, so it is asked for until the wanted one is in front.
  const face = (which) => js(`(async () => {
    const want = ${JSON.stringify(which)};
    for (let i = 0; i < 80; i++) {
      const chat = [...document.querySelectorAll('.cv-input')].some((el) => el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility === 'visible');
      const toChat = document.querySelector('.cv-switch:not([hidden])');
      if (want === 'chat' ? chat : !chat && toChat) return want + ' in front';
      if (want === 'chat') toChat?.click();
      else if (chat) [...document.querySelectorAll('.cv-faces .seg')].find((b) => getComputedStyle(b).visibility === 'visible' && b.getAttribute('aria-pressed') !== 'true' && !b.classList.contains('on'))?.click();
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the ' + want + ' never came to the front');
  })()`);
  const panel = (id) => mod('panels/host.js', `m.open(${JSON.stringify(id)}); return 'panel ${id}';`);
  // The notice about sessions lost in a reboot, as app/restore.js builds it: the server of this
  // stack has lost none.
  const restore = js(`(() => {
    const box = document.getElementById('restore-notice');
    box.innerHTML = '<p class="restore-text"><strong>4 sessions were stopped by a restart</strong><span>demo, a-very-long-workspace-name-that-cannot-fit-on-one-line-of-a-phone, api and 2 more</span></p>' +
      '<span class="restore-actions"><button type="button" class="btn">Later</button><button type="button" class="btn">Forget</button><button type="button" class="btn primary">Resume all</button></span>';
    box.showPopover();
    return 'shown';
  })()`);
  const unrestore = `(() => { const box = document.getElementById('restore-notice'); if (box.matches(':popover-open')) box.hidePopover(); box.replaceChildren(); return 'hidden'; })()`;
  surfaces = [
    { name: 'home', steps: ['--eval', mod('workbench/index.js', `m.select(m.SESSIONS); return 'sessions view';`), '--sleep', '600'] },
    { name: 'restore-notice', steps: ['--eval', select, '--eval', restore, '--sleep', '300'], after: ['--eval', unrestore] },
    { name: 'terminal', steps: ['--eval', select, '--eval', face('terminal'), '--wait', 'iframe.content.terminal.on', '--sleep', '1000'] },
    { name: 'chat', steps: ['--eval', select, '--eval', face('chat'), '--wait', '.cv-input', '--sleep', '800'] },
    // The pending approval opened: on a short screen it is one line until then.
    { name: 'chat-request', steps: ['--eval', select, '--eval', face('chat'), '--eval', `(() => { const b = document.querySelector('.cv-card-fold'); if (!b?.offsetParent) return 'not folded'; b.click(); return 'opened'; })()`, '--sleep', '300'], after: ['--eval', `(() => { const b = document.querySelector('.cv-card-fold'); if (b?.offsetParent) b.click(); return 'folded'; })()`] },
    { name: 'chat-typing', steps: ['--eval', select, '--eval', face('chat'), '--click', '.cv-input', '--type', 'Make the header sticky\nand keep the logo on the left', '--sleep', '300'] },
    // A drawer on a narrow screen; on a wide one (a phone on its side) the sidebar is a column.
    { name: 'drawer', steps: ['--eval', select, '--eval', mod('app/shell.js', `m.revealSidebar(); return 'sidebar shown';`), '--wait', 'body.sidebar-open #sidebar:not([inert]) #ws-tree', '--sleep', '400'] },
    { name: 'new-workspace', steps: ['--eval', mod('workspaces/new-dialog.js', `m.openNewWorkspace(); return 'opened';`), '--wait', 'dialog#new-workspace[open]', '--sleep', '500'] },
    { name: 'add-project', steps: ['--eval', mod('workspaces/projects.js', `m.openAddProject(); return 'opened';`), '--wait', 'dialog#add-project[open]', '--click', '#ap-path', '--type', outside, '--click', '#ap-add', '--wait', '#folder-allow', '--sleep', '300'] },
    { name: 'allow-folder', steps: ['--eval', mod('settings/roots.js', `m.allowFolder(${JSON.stringify(outside)}); return 'opened';`), '--wait', '#root-allow', '--sleep', '300'] },
    { name: 'allowed-folders', steps: ['--eval', mod('settings/roots.js', `m.openRoots(); return 'opened';`), '--wait', '#root-path', '--sleep', '300'] },
    // The overflow menu exists only on a narrow screen; a wide one has the buttons themselves.
    { name: 'more-menu', steps: ['--eval', `(() => { const b = document.getElementById('more-button'); if (!b.offsetParent) return 'no overflow menu at this width'; b.click(); return 'opened'; })()`, '--sleep', '400'] },
    { name: 'inbox', steps: ['--click', '#inbox-button', '--wait', '#inbox-pop:popover-open', '--sleep', '300'] },
    { name: 'settings', steps: ['--eval', mod('settings/surface.js', `m.openSettings(); return 'opened';`), '--wait', '#settings-dialog[open]', '--sleep', '300'] },
    ...['general', 'appearance', 'terminal', 'notifications', 'agents', 'limits', 'ghost', 'browser', 'remote', 'files', 'security', 'shortcuts', 'about'].map((id) => (
      { name: 'settings-' + id, steps: ['--eval', mod('settings/surface.js', `m.openSettings('${id}'); return 'opened';`), '--wait', `#settings-dialog[open] #settings-${id}:not([hidden])`, '--sleep', '300'] })),
    { name: 'settings-search', steps: ['--eval', mod('settings/surface.js', `m.openSettings(); return 'opened';`), '--click', '#settings-search', '--type', 'no', '--sleep', '300'] },
    { name: 'key-editor', steps: ['--eval', mod('settings/keys.js', `m.openKeyEditor(); return 'opened';`), '--wait', 'dialog#key-editor[open]', '--sleep', '300'] },
    { name: 'agents', steps: ['--eval', mod('settings/agents.js', `m.openAgents(); return 'opened';`), '--wait', 'dialog[open]', '--sleep', '1200'] },
    { name: 'usage', steps: ['--eval', `document.getElementById('limits-pop').showPopover(); 'opened'`, '--sleep', '300'] },
    { name: 'status', steps: ['--eval', mod('topbar/index.js', `m.openStatus(); return 'opened';`), '--wait', '#status-pop:popover-open', '--sleep', '300'] },
    { name: 'palette', steps: ['--eval', mod('palette/index.js', `m.openPalette(); return 'opened';`), '--wait', 'dialog[open]', '--type', 'de', '--sleep', '400'] },
    { name: 'sessions', steps: ['--eval', mod('sessions/actions.js', `m.allSessions(); return 'opened';`), '--sleep', '700'] },
    { name: 'files', steps: ['--eval', select, '--eval', panel('files'), '--wait', '#right:not([hidden]) .files-list', '--sleep', '700'] },
    { name: 'changes', steps: ['--eval', select, '--eval', panel('changes'), '--wait', '#right:not([hidden]) #panel-changes', '--sleep', '1000'] },
    { name: 'search', steps: ['--eval', select, '--eval', panel('search'), '--wait', '#right:not([hidden]) #panel-search input', '--click', '#panel-search input', '--type', 'greet', '--sleep', '1200'] },
    { name: 'database', steps: ['--eval', select, '--eval', panel('database'), '--wait', '#right:not([hidden]) .db-first', '--sleep', '300'] },
    { name: 'database-connection', steps: ['--eval', select, '--eval', panel('database'), '--click', '.db-first', '--wait', '#db-dialog[open]', '--sleep', '300'] },
    { name: 'info', steps: ['--eval', select, '--eval', panel('info'), '--wait', '#right:not([hidden]) #panel-info', '--sleep', '600'] },
    { name: 'diff', steps: ['--eval', select, '--eval', panel('changes'), '--wait', '#right:not([hidden]) .ch-row.ch-file', '--click', '.ch-row.ch-file', '--wait', '.df-scroll', '--sleep', '900'] },
    { name: 'preview', steps: ['--eval', select, '--eval', panel('preview'), '--wait', '#right:not([hidden]) #panel-preview', '--sleep', '800'] },
  ];
}
if (only.length) surfaces = surfaces.filter((s) => only.includes(s.name));

const steps = ['--eval', AUDIT];
for (const surface of surfaces) {
  if (!user) steps.push('--eval', CLEAN, '--sleep', '150');
  steps.push(...surface.steps, '--eval', `window.__audit(${JSON.stringify(surface.name)})`, '--shot', `${out}-${surface.name}`, ...(surface.after || []));
}
const first = surfaces[0]?.first ? ['--wait', surfaces[0].first] : [];
const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, ...(desktop ? [] : ['--touch']), '--width', sizes.join(','), '--timeout', String(60000 + sizes.length * surfaces.length * 6000),
  '--allow', 'tty/ticket 501', '--allow', 'projects/add 403|status of 403', ...first, ...steps], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
let report;
try { report = JSON.parse(run.stdout); } catch (e) { console.error(run.stdout); console.error('ui-mobile-check: ui-shot gave no report'); process.exit(2); }

let findings = 0;
const bySize = new Map(sizes.map((size, i) => [i, { size, audits: [] }]));
let pass = -1;
for (const item of report.evals) {
  if (item.js === AUDIT) pass++;
  if (typeof item.value === 'string' && item.value.startsWith('AUDIT ')) bySize.get(pass).audits.push(JSON.parse(item.value.slice(6)));
}
for (const { size, audits } of bySize.values()) {
  console.log(`\n== ${size}`);
  for (const a of audits) {
    if (desktop) a.small = a.font = a.faint = [];
    const bad = a.overflow.length + a.small.length + a.font.length + a.faint.length;
    findings += bad;
    console.log(`${bad ? 'FAIL' : 'ok  '} ${a.surface}${a.tiny.length ? `   (text under 12 px: ${a.tiny.join(', ')})` : ''}`);
    for (const line of a.overflow) console.log(`     overflow: ${line}`);
    for (const line of a.small) console.log(`     under 40x40: ${line}`);
    for (const line of new Set(a.faint)) console.log(`     contrast: ${line}`);
    for (const line of a.font) console.log(`     field under 16 px: ${line}`);
  }
  if (audits.length < surfaces.length) console.log(`     (stopped after ${audits.length} of ${surfaces.length} surfaces)`);
}
const browser = [...report.consoleErrors.map((e) => `console (${e.width}): ${e.text}`), ...report.exceptions.map((e) => `exception (${e.width}): ${e.text}`),
  ...report.failedRequests.map((e) => `request (${e.width}): ${e.request} ${e.status || e.error}`)];
console.log(`\n== browser\n${browser.length ? browser.join('\n') : 'no console errors, exceptions or failed requests'}`);
console.log(`\n${surfaces.length} surfaces x ${sizes.length} sizes: ${findings} finding${findings === 1 ? '' : 's'}, ${browser.length} browser error${browser.length === 1 ? '' : 's'}; screenshots ${out}-NAME-SIZE.png`);
if (report.failure) { console.error(`ui-mobile-check: the run stopped: ${report.failure}`); process.exit(2); }
let touch = 0;
if (process.env.UI_STACK_TTYD === '1' && !user && !desktop && !only.length) {
  console.log('\n== terminal by touch');
  touch = spawnSync(process.execPath, [join(here, 'ui-touch-check.mjs'), '--out', out], { stdio: 'inherit' }).status;
}
process.exit(findings || browser.length || touch ? 1 : 0);
