// The mark of an AI service: its official file, unmodified (docs/brand-assets.md), or the
// first letters of its name where there is none. Always next to the name, or on a control
// whose label says it.
import { h } from '../core/dom.js';

// width and height: the files of OpenAI and Antigravity carry their clear space, so they take a
// larger box; OpenCode's is drawn in steps of 4 by 5 pixels and never below 16 by 20; Qwen's
// includes the light plate behind it (css/accounts.css).
// To go back to letters for a service, remove its line here and its `img` in agents/model.js.
export const MARKS = {
  claude: { file: 'claude', bar: [14, 14], card: [24, 24] },
  antigravity: { file: 'antigravity', bar: [16, 16], card: [28, 28] },
  codex: { file: 'openai', bar: [24, 24], card: [40, 40] },
  opencode: { file: 'opencode', bar: [16, 20], card: [20, 25] },
  qwen: { file: 'qwen', bar: [16, 16], card: [28, 28] },
  gemini: { file: 'gemini', bar: [16, 16], card: [28, 28] },
  copilot: { file: 'github', bar: [14, 14], card: [24, 24] },
  kiro: { file: 'kiro', bar: [16, 16], card: [26, 26] },
  deepseek: { file: 'deepseek', bar: [18, 14], card: [32, 24] },
  pi: { file: 'pi', bar: [12, 12], card: [20, 20] },
};
export const LETTERS = { deepseek: 'De', kimi: 'Ki', zai: 'Z', openrouter: 'Or', ollama: 'Ol', lmstudio: 'LM', claude: 'Cl', antigravity: 'Ag', codex: 'Cx', opencode: 'Oc', qwen: 'Qw', gemini: 'Ge', copilot: 'Co', kiro: 'Ki', pi: 'Pi' };

export function serviceMark(id, name, where = 'card') {
  const mark = MARKS[id];
  if (!mark) return h('span', { class: 'service-letters', 'aria-hidden': 'true', text: LETTERS[id] || String(name || id).slice(0, 2) });
  const [width, height] = mark[where];
  return h('img', { class: `${where === 'bar' ? 'usage-mark' : 'service-mark'} mark-${mark.file}`, src: `brand/services/${mark.file}.svg`, alt: '', width, height });
}
