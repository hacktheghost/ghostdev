#!/usr/bin/env node
// Looks at Settings, About as a person does. Run it inside a throwaway stack, with the publisher
// as it is in the repository and again with a filled-in one:
//
//   scripts/ui-stack.sh --open --demo --fake-clis -- node scripts/ui-about-check.mjs [--out PREFIX] [--width 1440,390]
//   node scripts/ui-about-check.mjs --sample FILE        writes a filled-in publisher file
//   scripts/ui-stack.sh --open --demo --fake-clis --publisher FILE -- node scripts/ui-about-check.mjs --filled
//
// Pictures per width: PREFIX-about, -news, -notices, -licence, -report, -es, -pt, -fr. It checks the versions,
// that no fact of the publisher is empty or made up, that the entries of the changelog and the
// licences open, what is copied, and the entries of the palette. Exit status: 0, or 1.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const publisherFile = join(here, '..', 'server', 'data', 'publisher.json');
if (args.includes('--sample')) {
  const doc = (name) => ({ published: true, url: `https://example.com/${name}` });
  writeFileSync(option('--sample'), JSON.stringify(Object.assign(JSON.parse(readFileSync(publisherFile, 'utf8')), {
    legalName: 'Example Name', website: 'https://example.com/', supportUrl: 'https://example.com/support', supportEmail: 'help@example.com', terms: doc('terms'), privacy: doc('privacy')
  }), null, 2));
  process.exit(0);
}
const { UI_STACK_URL: entry, UI_STACK_WORK: work, UI_STACK_FILES: files } = process.env;
if (!entry) { console.error('ui-about-check: run it through scripts/ui-stack.sh --open --demo --fake-clis -- ...'); process.exit(2); }
const filled = args.includes('--filled');
const out = option('--out', '/tmp/ghostdev-about');
const failures = [];
const expect = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` ${detail}`}`); if (!ok) failures.push(what); };

const LOOK = `JSON.stringify((() => { const $ = (id) => document.getElementById(id); const seen = (el) => !!el && el.checkVisibility();
  return { title: document.title, name: $('about-name').textContent, facts: [...$('about-facts').children].map((e) => e.textContent), copyright: $('about-copyright').textContent, marks: $('about-marks').textContent,
    links: [...$('about-links').querySelectorAll('a')].filter(seen).map((a) => a.href), overflow: $('settings-body').scrollWidth - $('settings-body').clientWidth }; })())`;
const REPORT = `JSON.stringify((() => { const $ = (id) => document.getElementById(id); return { text: $('about-diagnostics').textContent, copied: window.copiedText,
  contact: $('about-contact').checkVisibility(), write: $('about-write').checkVisibility() ? $('about-write').textContent : '' }; })())`;
const until = (test) => `new Promise((done, fail) => { const end = Date.now() + 15000; (function look() { let v; try { v = ${test}; } catch (e) { v = null; }
  if (v) done(true); else if (Date.now() > end) fail(new Error('never: ' + ${JSON.stringify(test)})); else setTimeout(look, 100); })(); })`;
const inView = (sel) => `document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: 'start' })`;

for (const width of option('--width', '1440,390').split(',')) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501', '--allow', 'status of 501',
    // The clipboard of a headless browser cannot be read: what is written to it is kept.
    '--eval', `Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (s) => { window.copiedText = s; } } }), 'clipboard'`,
    '--key', 'Alt+K', '--type', 'About ghostdev', '--sleep', '300', '--key', 'Enter', '--wait', '#settings-dialog[open] #about-facts dd', '--sleep', '300', '--shot', `${out}-about`,
    '--eval', LOOK,
    '--click', '#about-news > summary', '--wait', '.about-release li', '--eval', inView('#about-news'), '--sleep', '200', '--shot', `${out}-news`,
    '--eval', `JSON.stringify({ releases: document.querySelectorAll('.about-release').length, items: document.querySelectorAll('.about-release li').length, marks: document.querySelector('#about-news').textContent.includes('](') })`,
    '--click', '#about-news > summary',
    '--click', '#about-notices > summary', '--wait', '#about-components li', '--eval', inView('#about-notices'), '--sleep', '200', '--shot', `${out}-notices`,
    '--eval', `document.querySelectorAll('#about-components li').length`,
    '--click', '#about-find', '--type', 'serde_json', '--wait', '#about-components li summary', '--click', '#about-components li summary', '--wait', '#about-components pre', '--sleep', '200', '--shot', `${out}-licence`,
    '--eval', `document.querySelector('#about-components pre').textContent.slice(0, 4000)`,
    '--click', '#about-notices > summary',
    '--click', '#about-report', '--eval', until(`/^Browser: /m.test(document.getElementById('about-diagnostics').textContent)`),
    '--click', '#about-copy', '--eval', until('window.copiedText'), '--eval', inView('#about-report'), '--sleep', '200', '--shot', `${out}-report`, '--eval', REPORT,
    // "Report a problem" of the palette leads to the same text.
    '--key', 'Escape', '--sleep', '300', '--key', 'Alt+K', '--type', 'Report a problem', '--sleep', '300', '--key', 'Enter', '--wait', '#about-report-box', '--eval', `'palette'`,
    ...['es', 'pt', 'fr'].flatMap((lang) => ['--eval', `import('/js/i18n/index.js').then((m) => { m.setLang('${lang}'); document.getElementById('settings-body').scrollTop = 0; return '${lang}'; })`, '--sleep', '200', '--shot', `${out}-${lang}`, '--eval', LOOK]),
  ], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); }
  expect(`${width}: the steps ran without errors in the browser`, run.status === 0);
  let evals;
  try { evals = JSON.parse(run.stdout).evals.map((e) => (e && typeof e === 'object' && 'value' in e ? e.value : e)); } catch (e) { continue; }
  const objects = evals.filter((e) => typeof e === 'string' && e.startsWith('{')).map((e) => JSON.parse(e));
  const [look, news, report, ...translated] = objects;
  if (!report) { expect(`${width}: everything was read`, false, JSON.stringify(evals)); continue; }

  const raw = JSON.parse(readFileSync(publisherFile, 'utf8'));
  expect(`${width}: the page is called ${raw.product}`, look.name === raw.product && look.title.endsWith(raw.product), look.title);
  expect(`${width}: a version and a publisher, none empty`, look.facts.length >= 4 && look.facts.every((f) => f.trim()) && /^\d+\.\d+\.\d+$/.test(look.facts[1]), JSON.stringify(look.facts));
  expect(`${width}: nothing wider than the dialog`, look.overflow <= 0, String(look.overflow));
  const wanted = filled ? ['https://example.com/', raw.repository, 'https://example.com/terms', 'https://example.com/privacy'] : [raw.repository];
  expect(`${width}: links: ${wanted.length}`, JSON.stringify(look.links) === JSON.stringify(wanted), JSON.stringify(look.links));
  expect(`${width}: copyright`, look.copyright === `© ${raw.copyrightYear} ${filled ? 'Example Name' : raw.publisher}`, look.copyright);
  expect(`${width}: the marks of others are said to be theirs`, /belong to their owners/.test(look.marks), look.marks);
  if (filled) expect(`${width}: the desktop application is an unsigned preview`, look.facts.includes('0.1.0, unsigned preview'), JSON.stringify(look.facts));
  expect(`${width}: what is new, without raw links`, news.releases > 0 && news.items > 5 && !news.marks, JSON.stringify(news));
  expect(`${width}: hundreds of components`, evals.some((e) => Number(e) > 300));
  expect(`${width}: a licence opens`, evals.some((e) => typeof e === 'string' && /Permission is hereby granted|Apache License/.test(e)));
  expect(`${width}: what is copied is what is shown`, report.copied === report.text && /^System: /m.test(report.text) && /^Agents: .*Claude Code 2\.1\.0/m.test(report.text), report.text);
  expect(`${width}: diagnostics have no path or project`, ![work, files, '/home/', 'demo', 'ui-stack'].some((w) => w && report.text.includes(w)), report.text);
  expect(`${width}: ${filled ? 'support can be reached' : 'it says that there is no support address'}`, filled ? report.contact && report.write.includes('help@example.com') : !report.contact && /no support address/.test(report.write), JSON.stringify(report));
  expect(`${width}: in Spanish, Portuguese and French, each its own and no wider`, translated.length === 3 && new Set([look, ...translated].map((l) => l.marks)).size === 4 && translated.every((l) => l.overflow <= 0 && l.marks), JSON.stringify(translated));
  if (width === '1440') console.log(report.text);
}
if (failures.length) console.error(`${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
