#!/usr/bin/env node
// Fails when a control of the crowded places cannot be reached: the top bar, the tabs of the side
// panel, and every section of the settings. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --fake-clis --fake-usage --fake-host --preview -- node scripts/ui-reach-check.mjs [--out PREFIX] [--size 1440x900,...]
//
// Sizes (default): 1440x900, 1280x800, 1100x700 with a mouse; 820x1180 and 390x844 as touch
// screens. At each, in the four languages:
//   - every control there is to see can be pressed at its centre: not cut by what holds it, not
//     covered, not past the window. A scroller with a scrollbar may be scrolled to it; one whose
//     scrollbar is hidden may not, because nothing says there is more;
//   - in the top bar no two controls overlap, and the search field, where there is one, has 300 px;
//   - every panel is a tab or, with "more" there to say so, in its menu; the open one is a tab;
//   - every section of the settings is opened by its entry in the list, and has something in it;
//   - Ghost's floating button lies on no control: with each panel open, at the start and at the
//     end of what it scrolls, over the list of workspaces, over the settings, and dropped by
//     hand on a control (the place is remembered, the button goes beside it). It gets a second
//     to step aside. Only what is larger than 200 px both ways (an editor) may be under it.
//     Where a screen has no room for it, it is gone, and "aside" in the output counts that.
// Screenshots PREFIX-bar|panel|settings-SIZE.png (default /tmp/ghostdev-reach), in English.
// Exit status: 0 clean, 1 findings, 2 the run itself failed.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const entry = process.env.UI_STACK_URL;
if (!entry) {
  console.error('ui-reach-check: run it through scripts/ui-stack.sh --open --demo --fake-clis --fake-usage --fake-host --preview -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-reach');
const sizes = option('--size', '1440x900,1280x800,1100x700,820x1180,390x844').split(',');

const api = async (method, path, body) => {
  const res = await fetch(`${new URL(entry).origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
const { id } = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'shell' });
for (const end = Date.now() + 30000; (await api('GET', '/workspaces')).find((w) => w.id === id)?.status !== 'ready';) {
  if (Date.now() > end) throw new Error('the workspace was never ready');
  await new Promise((r) => setTimeout(r, 200));
}

// Runs in the page.
async function audit(ws, langs) {
  const $ = (s) => document.querySelector(s);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const load = (p) => import('/js/' + p);
  const [i18n, wb, panels, settings] = await Promise.all(['i18n/index.js', 'workbench/index.js', 'panels/host.js', 'settings/surface.js'].map(load));
  const findings = [];
  let checked = 0, aside = 0, at = '';
  const bad = (text) => findings.push(`${at}: ${text}`);
  const name = (el) => (el.id ? '#' + el.id : el.tagName.toLowerCase()) + ` "${(el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30)}"`;
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
  const CONTROLS = 'button, a[href], input, select, textarea, summary, [role="tab"], [tabindex="0"]';
  // What is pressed for a control: a checkbox through its label, a picture's radio through the picture.
  const targetOf = (el) => (el.matches('[type="checkbox"], [type="radio"]') && el.closest('label')) || el;

  function reach(el) {
    checked++;
    const scrollers = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const scrolls = /auto|scroll/.test(cs.overflowX + cs.overflowY) && (p.scrollWidth > p.clientWidth + 1 || p.scrollHeight > p.clientHeight + 1);
      const silent = cs.scrollbarWidth === 'none' || getComputedStyle(p, '::-webkit-scrollbar').display === 'none';
      scrollers.push({ p, open: scrolls && !silent });
    }
    // Only what shows a scrollbar is scrolled, one at a time from the inside out.
    for (const { p, open } of scrollers) {
      if (!open) continue;
      const r = el.getBoundingClientRect(), box = p.getBoundingClientRect();
      if (r.top < box.top || r.bottom > box.bottom) p.scrollTop += r.top - box.top - (box.height - r.height) / 2;
      if (r.left < box.left || r.right > box.right) p.scrollLeft += r.left - box.left - (box.width - r.width) / 2;
    }
    const r = el.getBoundingClientRect();
    if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) return bad(`${name(el)} is past the window: ${Math.round(r.left)}..${Math.round(r.right)}, ${Math.round(r.top)}..${Math.round(r.bottom)}`);
    for (const { p } of scrollers) {
      const box = p.getBoundingClientRect();
      if (r.left < box.left - 1 || r.right > box.right + 1 || (r.height <= box.height && (r.top < box.top - 1 || r.bottom > box.bottom + 1))) return bad(`${name(el)} is cut by ${name(p).split(' ')[0]}.${p.className}`);
    }
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!top || !(el.contains(top) || top.contains(el))) return bad(`${name(el)} is covered by ${top ? name(top) : 'nothing'}`);
    return null;
  }
  const reachAll = (root) => { const found = [...new Set([...root.querySelectorAll(CONTROLS)].map(targetOf))].filter(shown); found.forEach(reach); return found; };

  // What Ghost's button is on, once it has had the time to move.
  function underGhost() {
    const fab = $('#ghost-fab');
    if (!fab || fab.hidden) return ['Ghost\'s button is not there'];
    const cs = getComputedStyle(fab);
    if (cs.visibility === 'hidden' || cs.opacity === '0') return [];
    const f = fab.getBoundingClientRect(), found = [];
    const all = [[document, 0, 0]];
    for (const frame of document.querySelectorAll('iframe')) { const b = frame.getBoundingClientRect(); try { if (b.width && frame.contentDocument) all.push([frame.contentDocument, b.left, b.top, frame]); } catch (e) { /* another origin */ } }
    if (f.left < 0 || f.top < 0 || f.right > innerWidth || f.bottom > innerHeight) found.push('Ghost\'s button is past the window');
    for (const [doc, dx, dy, frame] of all) for (const el of doc.querySelectorAll(CONTROLS + ', [role="treeitem"], [role="option"], [role="menuitem"]')) {
      if (fab.contains(el)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || (r.width > 200 && r.height > 200)) continue;
      const left = Math.max(f.left, r.left + dx), right = Math.min(f.right, r.right + dx), top = Math.max(f.top, r.top + dy), bottom = Math.min(f.bottom, r.bottom + dy);
      if (right - left <= 1 || bottom - top <= 1) continue;
      // Pressed there, the button would answer; without it, the control would.
      const x = (left + right) / 2, y = (top + bottom) / 2;
      const stack = document.elementsFromPoint(x, y);
      if (!fab.contains(stack[0])) continue;
      const next = stack.find((n) => !fab.contains(n));
      const hit = frame ? next === frame && el.contains(doc.elementFromPoint(x - dx, y - dy)) : el.contains(next);
      if (hit) found.push(`Ghost's button lies on ${name(el)}`);
    }
    return found;
  }
  async function ghostClear() {
    checked++;
    await wait(200);
    let found = underGhost();
    for (const end = Date.now() + 1000; found.length && Date.now() < end; found = underGhost()) await wait(50);
    found.forEach(bad);
    if (getComputedStyle($('#ghost-fab')).visibility === 'hidden') aside++;
  }
  // The same with everything in `root` scrolled to its end.
  async function ghostClearIn(root) {
    await ghostClear();
    const scrollers = [...root.querySelectorAll('*')].filter((el) => shown(el) && el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY));
    if (!scrollers.length) return;
    for (const el of scrollers) el.scrollTop = el.scrollHeight;
    at += ' (end)';
    await ghostClear();
  }

  wb.select(ws);
  await wait(1500);
  for (const lang of langs) {
    i18n.setLang(lang);
    settings.closeSettings();
    if (panels.isOpen()) panels.close();
    await wait(400);

    at = lang + ' workspace';
    await ghostClear();
    const nav = $('#nav-toggle');
    if (shown(nav) && nav.getAttribute('aria-expanded') !== 'true') {
      nav.click();
      await wait(300);
      at = lang + ' list of workspaces';
      await ghostClearIn($('#sidebar'));
      nav.click();
      await wait(300);
    }

    at = lang + ' top bar';
    const bar = $('#topbar');
    const buttons = reachAll(bar).filter((el) => !el.closest('.topbar-tabs'));
    const boxes = buttons.map((el) => [el, el.getBoundingClientRect()]);
    boxes.forEach(([a, p], i) => boxes.slice(i + 1).forEach(([b, q]) => { if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 1) bad(`${name(a)} overlaps ${name(b)}`); }));
    const search = $('#search-button');
    if (shown(search) && search.offsetWidth < 300) bad(`the search field has ${search.offsetWidth} px`);

    const ids = panels.panelList().map((p) => p.id);
    if (ids.length < 7) bad(`only ${ids.length} panels are there: ${ids}`);
    for (const id of ids) {
      at = `${lang} panel ${id}`;
      panels.open(id);
      await wait(120);
      reachAll($('.right-head'));
      const tab = $('#panel-tab-' + id);
      if (!shown(tab) || tab.getAttribute('aria-selected') !== 'true') bad('the open panel has no tab in view');
      const hidden = ids.filter((x) => !shown($('#panel-tab-' + x)));
      const nameless = ids.filter((x) => { const el = $(`#panel-tab-${x} .panel-tab-name`); return !shown(el) || el.offsetWidth < 5; });
      const more = $('#right-more');
      await ghostClearIn($('#right-body'));
      at = `${lang} panel ${id}`;
      if ((hidden.length || nameless.length) && !shown(more)) bad(`no menu, and without a name: ${nameless}`);
      if (!shown(more)) continue;
      more.click();
      const menu = $('.menu');
      for (const x of ids) if (!menu?.querySelector('#panel-menu-' + x)) bad(`the menu lacks ${x}`);
      if (menu) reachAll(menu);
      (await load('ui/menu.js')).closeMenu();
    }
    panels.close();
    await wait(200);

    at = lang + ' settings';
    settings.openSettings();
    await wait(200);
    const tabs = [...document.querySelectorAll('#settings-nav .set-tab')].filter((el) => !el.hidden);
    if (tabs.length < 13) bad(`only ${tabs.length} sections`);
    for (const tab of tabs) {
      if (shown($('#settings-back'))) { $('#settings-back').click(); await wait(60); }
      at = `${lang} settings list`;
      reach(tab);
      tab.click();
      at = `${lang} ${tab.id.replace('settings-tab-', 'settings ')}`;
      await wait(tab.id.endsWith('browser') ? 500 : 60);
      const section = document.getElementById(tab.getAttribute('aria-controls'));
      if (!shown(section) || !section.innerText.replace(section.querySelector('.set-title').innerText, '').trim()) bad('the section is empty');
      reachAll(section);
      reach($('#settings-close'));
      const body = $('#settings-body');
      if (body.scrollWidth > body.clientWidth + 1) bad(`the section is ${body.scrollWidth} px wide in ${body.clientWidth}`);
      if (lang === langs[0]) await ghostClear();
    }
  }
  i18n.setLang(langs[0]);
  settings.closeSettings();

  // Dropped by hand on a control: beside it, on the side it was dropped, and remembered.
  at = 'dropped on a control';
  panels.open('details');
  await wait(600);
  const fab = $('#ghost-fab');
  const goal = [...$('#right-body').querySelectorAll('button')].filter(shown).map((el) => el.getBoundingClientRect()).find((r) => r.top > 100 && r.bottom < innerHeight - 40);
  if (!goal) bad('no control to drop it on');
  else {
    const f = fab.getBoundingClientRect();
    const to = { x: goal.left + goal.width / 2, y: goal.top + goal.height / 2 };
    for (const [type, p] of [['pointerdown', { x: f.x + f.width / 2, y: f.y + f.height / 2 }], ['pointermove', to], ['pointerup', to]]) fab.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, button: 0, clientX: p.x, clientY: p.y }));
    await ghostClear();
    const { settings: saved } = await load('core/settings.js');
    if (!saved.ghostRest || !JSON.stringify({ ...localStorage }).includes('ghostRest')) bad('the place it was dropped at is not remembered');
    (await load('core/settings.js')).saveSetting('ghostRest', null);
  }
  panels.close();
  return 'REACH ' + JSON.stringify({ checked, aside, findings });
}

const step = `(${audit})(${JSON.stringify(id)}, ['en', 'es', 'pt', 'fr'])`;
let findings = 0;
for (const size of sizes) {
  const touch = Number(size.split('x')[0]) < 1000;
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', size, ...(touch ? ['--touch'] : []), '--timeout', '400000', '--allow', 'tty/ticket 501',
    '--eval', step, '--shot', `${out}-bar`,
    '--eval', "import('/js/panels/host.js').then((m) => { m.open('details'); return 'panel'; })", '--sleep', '900', '--shot', `${out}-panel`,
    '--eval', "import('/js/panels/host.js').then((m) => { m.close(); return 'closed'; })", '--sleep', '200',
    // Once as a person does, with real presses, from the bar to the last section.
    '--click', '#settings-button || #more-button', '--click-if', '#more-settings', '--click', '#settings-tab-about', '--wait', '#about-facts dd', '--shot', `${out}-settings`,
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  let report;
  try { report = JSON.parse(run.stdout); } catch (e) { console.error(run.stdout); process.exit(2); }
  const said = report.evals.map((e) => e.value).find((v) => typeof v === 'string' && v.startsWith('REACH '));
  if (report.failure || !said) { console.error(`ui-reach-check: ${size}: ${report.failure || 'no answer'}`); process.exit(2); }
  const { checked, aside, findings: found } = JSON.parse(said.slice(6));
  const errors = [...report.consoleErrors, ...report.exceptions, ...report.failedRequests].map((e) => 'browser: ' + (e.text || `${e.request} ${e.status || e.error}`));
  const all = [...new Set([...found, ...errors])];
  findings += all.length;
  console.log(`${all.length ? 'FAIL' : 'ok  '} ${size}: ${checked} controls, Ghost's button aside ${aside} times`);
  for (const line of all) console.log('     ' + line);
}
process.exit(findings ? 1 : 0);
