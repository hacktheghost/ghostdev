// The mark of an AI service: its official file, unmodified (docs/brand-assets.md), or the
// first letters of its name where no official mark may be used here. Always next to the name,
// or on a control whose label says it.
import { h } from '../core/dom.js';

// width and height as each guideline allows: OpenAI's file carries its clear space, OpenCode's
// is drawn in steps of 4 by 5 pixels and never below 16 by 20.
const MARKS = {
  claude: { file: 'claude', bar: [14, 14], card: [24, 24] },
  antigravity: { file: 'antigravity', bar: [14, 14], card: [24, 24] },
  codex: { file: 'openai', bar: [24, 24], card: [40, 40] },
  opencode: { file: 'opencode', bar: [16, 20], card: [20, 25] },
  qwen: { file: 'qwen', bar: [14, 14], card: [24, 24] },
};
const LETTERS = { gemini: 'Ge', copilot: 'Co', kiro: 'Ki', pi: 'Pi' };

export function serviceMark(id, name, where = 'card') {
  const mark = MARKS[id];
  if (!mark) return h('span', { class: 'service-letters', 'aria-hidden': 'true', text: LETTERS[id] || String(name || id).slice(0, 2) });
  const [width, height] = mark[where];
  return h('img', { class: `${where === 'bar' ? 'usage-mark' : 'service-mark'} mark-${mark.file}`, src: `brand/services/${mark.file}.svg`, alt: '', width, height });
}
