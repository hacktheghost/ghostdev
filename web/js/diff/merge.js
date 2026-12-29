// Three-way view of a conflicted file: for every conflict the base, ours and theirs side by
// side, a choice (ours, theirs, both) and the lines that choice leaves. The file is written only
// by "save and mark resolved" (POST /git/resolve). The server builds the blocks from the index
// stages, so the view does not depend on the markers in the working tree.
import { h } from './dom.js';
import { PICKS, conflictsOf, contextParts, pickedLines, resolvedText } from './model.js';

const SIDES = ['base', 'ours', 'theirs'];
const TITLE = { base: 'df_mergeBase', ours: 'df_mergeOurs', theirs: 'df_mergeTheirs', both: 'df_mergeBoth' };

const code = (lines) => h('pre', { class: 'mg-code', text: lines.map((line) => line.replace(/\r$/, '')).join('\n') });

// `info` is the answer of GET /git/conflict (with blocks), `picks` the choices so far (changed
// in place). Returns the element; `onSave(text)` gets the resolved file, `onMarkers` leaves for
// the file with its markers.
export function createMergeView({ tr, info, picks, onSave, onMarkers }) {
  const conflicts = conflictsOf(info.blocks);
  const total = conflicts.length;
  const label = (side) => {
    const name = side === 'both' ? '' : info.labels?.[side];
    return name ? `${tr(TITLE[side])} · ${name}` : tr(TITLE[side]);
  };

  const progress = h('span', { class: 'mg-progress', role: 'status' });
  const save = h('button', { type: 'button', class: 'btn mg-save', text: tr('df_mergeSave'), onclick: () => {
    const text = resolvedText(info.blocks, picks, info.eof);
    if (text !== null) onSave(text);
  } });
  const bar = h('div', { class: 'mg-bar' }, progress,
    h('span', { class: 'mg-actions' }, h('button', { type: 'button', class: 'btn mg-markers', text: tr('df_mergeMarkers'), onclick: onMarkers }), save));

  function updateBar() {
    const done = picks.filter((pick) => PICKS.includes(pick)).length;
    progress.textContent = tr('df_mergeProgress', { done, total });
    save.disabled = done < total;
    save.classList.toggle('primary', done === total);
  }

  function conflictBlock(block, index) {
    const buttons = PICKS.map((pick) => h('button', { type: 'button', class: 'ch-seg-btn mg-pick', 'data-pick': pick, 'aria-pressed': 'false', text: label(pick), onclick: () => choose(pick) }));
    const sides = SIDES.map((side) => h('div', { class: 'mg-side mg-' + side, 'data-side': side },
      h('h4', { class: 'mg-side-title', text: label(side) }),
      block[side].length ? code(block[side]) : h('p', { class: 'mg-empty', text: tr('df_mergeNoLines') })));
    const result = h('div', { class: 'mg-result' });
    const el = h('section', { class: 'mg-block', 'aria-label': tr('df_mergeConflict', { n: index + 1, total }) },
      h('header', { class: 'mg-block-head' },
        h('h3', { class: 'mg-block-title', text: tr('df_mergeConflict', { n: index + 1, total }) }),
        h('span', { class: 'ch-seg mg-picks', role: 'group', 'aria-label': tr('df_mergeKeep') }, buttons)),
      h('div', { class: 'mg-sides' }, sides),
      result);

    function draw() {
      const pick = picks[index] || null;
      const lines = pickedLines(block, pick);
      el.classList.toggle('mg-decided', !!lines);
      for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.pick === pick));
      for (const side of sides) side.classList.toggle('mg-kept', pick === side.dataset.side || (pick === 'both' && side.dataset.side !== 'base'));
      result.replaceChildren(h('h4', { class: 'mg-side-title', text: tr('df_mergeResult') }),
        !lines ? h('p', { class: 'mg-empty', text: tr('df_mergeUndecided') })
          : lines.length ? code(lines) : h('p', { class: 'mg-empty', text: tr('df_mergeRemoved') }));
    }
    function choose(pick) {
      picks[index] = pick;
      draw();
      updateBar();
    }
    draw();
    return el;
  }

  function contextBlock(lines, at) {
    const { head, hidden, tail } = contextParts(lines, at);
    return h('div', { class: 'mg-context' },
      head.length ? code(head) : null,
      hidden > 0 ? h('p', { class: 'mg-gap', text: tr('df_mergeUnchanged', { n: hidden }) }) : null,
      tail.length ? code(tail) : null);
  }

  let n = 0;
  const parts = info.blocks.map((block, i) => (block.lines
    ? contextBlock(block.lines, { first: i === 0, last: i === info.blocks.length - 1 })
    : conflictBlock(block, n++)));
  updateBar();
  return h('div', { class: 'mg' },
    bar,
    h('p', { class: 'mg-hint', text: tr('df_mergeHint') }),
    info.operation === 'rebase' ? h('p', { class: 'mg-hint mg-rebase', text: tr('df_mergeRebase') }) : null,
    parts);
}
