# Marks of other services

The files in `web/brand/services/` say which service a card, a meter or a sign-in belongs to. They are trademarks of their owners. ghostdev is not affiliated with, sponsored or endorsed by any of them.

Rules here: the file as its owner publishes it, not redrawn or recoloured; always with the service's name next to it or in the control's label; never larger than ghostdev's own mark; served from this repository. Where no mark may be used, or none could be found, the page shows the first two letters of the name in a neutral box (`web/js/ui/service-mark.js`).

Checked on 2026-12-29.

| Service | Shown | Source | Guideline |
|---|---|---|---|
| Claude (Anthropic) | `claude.svg` | [Simple Icons](https://cdn.simpleicons.org/claude), unchanged; in the repository since the usage meters | **Open question.** [Anthropic's trademark guidelines](https://www.anthropic.com/legal/trademark-guidelines) allow its marks only in materials it approved beforehand. No approval has been asked for. To drop it, remove the `claude` line of `service-mark.js`: letters take its place |
| Codex (OpenAI) | `openai.svg`, the Blossom in white | `OAI_OpenAI-Blossom_White.svg` of the logo package at [openai.com/brand](https://openai.com/brand/), unchanged | Only for OpenAI's own services, unmodified, with its clear space (the file contains it, so it is drawn in a larger box), not more prominent than one's own brand |
| Antigravity (Google) | `antigravity.svg` | `antigravity.google/favicon.svg`, without the round plate and cropped to the mark; in the repository since the usage meters | The [press page](https://antigravity.google/press) offers the icon as SVG. This copy is cropped: replace it with that file for strict compliance |
| opencode | `opencode.svg` | The file for dark backgrounds at [opencode.ai/brand](https://opencode.ai/brand), unchanged | Dark files on dark backgrounds, 16 by 20 px or more in steps of 4 by 5, no recolouring |
| GitHub Copilot | letters | | GitHub limits the Invertocat on its own to its own environments ([logos](https://github.com/logos)) |
| Qwen Code | `qwen.svg` | `web-shell/assets/icon.svg` of the official npm package `@qwen-code/qwen-code` 0.34.0 ([QwenLM/qwen-code](https://github.com/QwenLM/qwen-code)), unchanged | No published brand guideline was found; the package's licence covers its code, not the trademark. Used at the owner's request, only to say which service a meter or card belongs to, next to the name. Replace with letters by removing its line in `web/js/ui/service-mark.js` |
| Gemini CLI, Kiro, Pi | letters | | No file with terms that cover this use was found; Kiro's `/brand` page does not exist |
