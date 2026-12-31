// What Ghost's button must not lie on: the rectangles of the controls on screen, for freeSpot
// in model.js to find a place between them.
const CONTROLS = 'button, a[href], input, select, textarea, summary, label, [contenteditable="true"], [draggable="true"], [tabindex="0"], [role="button"], [role="link"], [role="tab"], [role="treeitem"], [role="option"], [role="menuitem"], [role="checkbox"], [role="switch"], [role="radio"], [role="separator"]';
// Larger than this both ways it is a surface (an editor, a list that takes the keyboard), of
// which a corner is not missed.
const SURFACE = 200;
const OWN = '.gh-fab, .gh-voice';

function visiblePart(el, rect, win) {
  let { left, top, right, bottom } = rect;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const cs = win.getComputedStyle(p);
    if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
    const box = p.getBoundingClientRect();
    left = Math.max(left, box.left); right = Math.min(right, box.right);
    top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom);
  }
  left = Math.max(left, 0); top = Math.max(top, 0);
  right = Math.min(right, win.innerWidth); bottom = Math.min(bottom, win.innerHeight);
  return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : null;
}

// On top at any of a few points: a control under a sheet or behind the backdrop does not count.
function onTop(el, r, doc) {
  const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
  return [[x, y], [r.left + 2, y], [r.right - 2, y]].some(([px, py]) => {
    const top = doc.elementsFromPoint(px, py).find((node) => !node.closest(OWN));
    return !!top && (el.contains(top) || top.contains(el));
  });
}

function collect(doc, columns, dx, dy, clip, found) {
  const win = doc.defaultView;
  for (const el of doc.querySelectorAll(CONTROLS)) {
    if (el.closest(OWN)) continue;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height || (rect.width > SURFACE && rect.height > SURFACE)) continue;
    if (!columns.some((c) => rect.left + dx < c.right && rect.right + dx > c.left)) continue;
    if (win.getComputedStyle(el).visibility !== 'visible') continue;
    const part = visiblePart(el, rect, win);
    if (!part || !onTop(el, part, doc)) continue;
    const r = { left: Math.max(part.left + dx, clip.left), top: Math.max(part.top + dy, clip.top), right: Math.min(part.right + dx, clip.right), bottom: Math.min(part.bottom + dy, clip.bottom) };
    if (r.right > r.left && r.bottom > r.top) found.push(r);
  }
}

/** The visible controls that reach into one of `columns` ([{ left, right }], window px), those in the page's own frames (a terminal's) included. */
export function controlsIn(columns) {
  const found = [];
  collect(document, columns, 0, 0, { left: 0, top: 0, right: innerWidth, bottom: innerHeight }, found);
  for (const frame of document.querySelectorAll('iframe')) {
    const box = frame.getBoundingClientRect();
    if (!box.width || !box.height || !frame.checkVisibility?.({ visibilityProperty: true })) continue;
    let doc = null;
    try { doc = frame.contentDocument; } catch (e) { /* another origin: nothing to know */ }
    if (doc?.defaultView && doc.body && onTop(frame, box, document)) collect(doc, columns, box.left, box.top, box, found);
  }
  return found;
}
