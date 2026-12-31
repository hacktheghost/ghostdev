# Marks of other services

The files in `web/brand/services/` say which service a card, a meter or a sign-in belongs to. They are trademarks of their owners. ghostdev is not affiliated with, sponsored or endorsed by any of them.

**Whose decision this is.** The owner of ghostdev decided on 2026-12-29 to show the official mark of every service, only to identify that service next to its name (nominative use). That is a decision, not a permission: the guidelines marked "Restricted" below ask for approval, or for plain text, and none has been obtained. Review them before distributing ghostdev more widely.

Rules here: the file as its owner publishes it, not redrawn, recoloured or dimmed; always with the service's name next to it or in the control's label; never larger than ghostdev's own mark; served from this repository. Nothing was stripped from any file: none has scripts or external references.

Sources checked and files downloaded on 2026-12-29, except `openai`, `opencode` and `qwen`, which were already here and are unchanged.

| Service | File | Source | Guideline |
|---|---|---|---|
| Claude (Anthropic) | `claude.svg` | "Claude Spark - Clay.svg" of the media kit that [anthropic.com/press-kit](https://www.anthropic.com/press-kit) downloads. It replaces the copy from Simple Icons | **Restricted.** "You may only use our trademarks as specifically permitted by us and only in materials we approve beforehand" ([trademark guidelines](https://www.anthropic.com/legal/trademark-guidelines)). No approval has been asked for |
| Codex (OpenAI) | `openai.svg` | `OAI_OpenAI-Blossom_White.svg` of the logo package at [openai.com/brand](https://openai.com/brand/) | "Do use the logo only when it directly relates to OpenAI services"; "Don't use the logo without permission or outside OpenAI's terms"; not more prominent than one's own ([brand page](https://openai.com/brand/)). The file contains its clear space, so it is drawn in a larger box |
| Antigravity (Google) | `antigravity.svg` | [antigravity-symbol-full-color.svg](https://antigravity.google/assets/brand/logos/antigravity-symbol-full-color.svg), offered on the [press page](https://antigravity.google/press) and identical in its press kit. It replaces a cropped favicon | The press page offers the file and states no terms of its own. Google's [general rules](https://partnermarketinghub.withgoogle.com/brands/google/trademarks-and-terms/trademark-guidelines-for-proper-usage/): "Use only Google-approved artwork when using Google's logos"; do not alter it, make it the most prominent element or imply "a relationship with, affiliation with, sponsorship by, or endorsement by Google" |
| Gemini CLI (Google) | `gemini.svg` | [gemini_sparkle_aurora_….svg](https://www.gstatic.com/lamda/images/gemini_sparkle_aurora_33f86dc0c0257da337c63.svg), the Gemini mark that [gemini.google.com](https://gemini.google.com/) loads. Its colours are a picture embedded in the SVG, as published | The same general rules of Google. The page for the Gemini brand in Google's partner hub needs a sign-in and was not read |
| opencode | `opencode.svg` | The file for dark backgrounds at [opencode.ai/brand](https://opencode.ai/brand) | Dark files on dark backgrounds, 16 by 20 px or more in steps of 4 by 5, no recolouring |
| GitHub Copilot | `github.svg` | `GitHub_Invertocat_White.svg` of [GitHub_Logos.zip](https://brand.github.com/GitHub_Logos.zip), from GitHub's [logo page](https://brand.github.com/foundations/logo). Copilot has no mark of its own any more: "Beginning in 2025, GitHub Copilot no longer has a standalone logo", and its mascot head must not be used ([Copilot page](https://brand.github.com/brand-identity/copilot)). The lockup with the name cannot be read at these sizes | **Restricted.** "Do not use GitHub trademarks, logos, or artwork without GitHub's prior written permission"; "The standalone invertocat may be used in GitHub-owned environments or where the brand is already clearly established" ([logo page](https://brand.github.com/foundations/logo)). The same page allows a permitted logo "to inform others that your project integrates with GitHub", less prominent than one's own. No permission has been asked for |
| Qwen Code | `qwen.svg` | `web-shell/assets/icon.svg` of the official npm package `@qwen-code/qwen-code` 0.34.0 ([QwenLM/qwen-code](https://github.com/QwenLM/qwen-code)) | No published brand guideline was found; the package's licence covers its code, not the trademark. The blue has a contrast of about 2.4:1 on charcoal and the only light version found is a lockup with the word Qwen (chat.qwen.ai), so CSS puts a light plate behind the file |
| Kiro (AWS) | `kiro.svg` | [kiro.dev/icon.svg](https://kiro.dev/icon.svg), the icon of its official site; there is no press or brand page | **Restricted.** AWS accepts fair use of its marks, but "Any such use should be in plain text only (no logos) and used to make true factual statements" ([trademark guidelines](https://aws.amazon.com/trademark-guidelines/)). Logos need its written permission, which has not been asked for |
| Pi (Earendil) | `pi.svg` | `pi/logo/on-dark/pi-logo-on-dark.svg` of the [press kit](https://elanor.earendil.com/api/logos/files/press-kits/pi-press-kit.zip) linked from [pi.dev](https://pi.dev/) | **Allowed.** "You may use the names and unmodified supplied logos to accurately identify or discuss Pi" (`BRAND-GUIDELINES.md` in the kit). It asks for a quarter of the mark's width clear around it |
| DeepSeek | `deepseek.svg` | [favicon.svg](https://api-docs.deepseek.com/img/favicon.svg) of its official API documentation, 2026-12-30 | No press kit or brand guideline was found |

## Back to letters

For one service: remove its line from `MARKS` in `web/js/ui/service-mark.js` and its `img` in `MARKS` of `web/js/agents/model.js`, delete the file, and add the id to `lettersOnPurpose` in `web/js/agents/test/marks.test.js`. Its letters are already in both places.

| Service | Id in both `MARKS` |
|---|---|
| Claude (Anthropic) | `claude` |
| Codex (OpenAI) | `codex` |
| Antigravity (Google) | `antigravity` |
| Gemini CLI (Google) | `gemini` |
| opencode | `opencode` |
| GitHub Copilot | `copilot` |
| Qwen Code | `qwen` |
| Kiro (AWS) | `kiro` |
| Pi (Earendil) | `pi` |
| DeepSeek | `deepseek` |

Letters on purpose: the plain shell, which is no service, and agents the user adds that do not run a known CLI. Also the other model providers (Kimi, Z.ai, OpenRouter, Ollama, LM Studio). Models are listed by name, without marks.

## SHA-256

| File | SHA-256 |
|---|---|
| `claude.svg` | `6d53db4be375e899c937c26cf16684a80d6e869b1928d72b37748bef2560e219` |
| `openai.svg` | `01d158767c4eec0e47bd617e67759c33da0accd1438be1a8d29dfdb99ce87285` |
| `antigravity.svg` | `5702c3b196363948b950b853f98d773c6cb37d34bef6dff8e54dd742a5101c1f` |
| `gemini.svg` | `f56df33f86dc0c0257da337c63bf7ad68c0a1b27b796ec707e147984351bccb3` |
| `opencode.svg` | `502ff18efbef0432d8a702481669767c0738d744d18c45d6c3bd3b776d2d6a8e` |
| `github.svg` | `ccd84c89b1056345608fc3489357f8acc7397e49a3cdc2d418b6c8016911d47b` |
| `qwen.svg` | `24156c849c9124505e13b38c6583a9d5d85a1f57d996c324d967f480a4d88696` |
| `kiro.svg` | `774cbc1c7ecec8c935a6091595583d7a92fc8289d6f1db3f071c0f50c61c369f` |
| `pi.svg` | `6d88e263d766447efcdb9b21ed64725310f72e79dca009b49859e2c7a0161de1` |
| `deepseek.svg` | `0bf5e13ce954f13423a692f083f5cb0f4bcfde35c8b812f64efe89dabfdaed20` |
