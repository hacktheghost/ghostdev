# Art & Animation Sources

This project uses two coordinated tiers of original artwork, both created with zero external requests, zero API keys, and zero paid APIs:

1. **Hand-authored Vector SVG + CSS + Canvas 2D** (default fallback, reduced-data / `saveData` mode, and `subtle`/`off` effects levels).
2. **Built-in Raster 3D-Clay Artwork** generated with the session's built-in `image-generator` subagent (powered by **Nano Banana**), exported at 1x/2x WebP and AVIF under `web/img/art/` with originals stored in `web/img/art/src/`.

## Generated Raster Art (`web/img/art/`)

Tool: built-in `image-generator` subagent (Nano Banana). No API key, no paid API, no `/home/dev/.env`, no `gemini` CLI.

| Asset | 1x WebP / AVIF | 2x WebP / AVIF | Prompt Summary |
|---|---|---|---|
| `hero-signin` | 640×360 (7.4 KB / 4.5 KB) | 1280×720 (17.6 KB / 8.5 KB) | Friendly butter-yellow (`#FCEDB1`) matte 3D clay ghost with charcoal pill eyes floating beside a frosted glowing terminal screen and delicate orbital rings on `#0F1117` charcoal; zero text/logos. |
| `no-workspaces` | 440×248 (2.0 KB / 1.4 KB) | 880×495 (4.6 KB / 2.3 KB) | Friendly butter-yellow clay ghost peeking and waving between two minimal matte charcoal folder tiles on `#0F1117`; zero text/logos. |
| `inbox-zero` | 440×248 (2.4 KB / 1.8 KB) | 880×495 (5.6 KB / 3.2 KB) | Happy butter-yellow clay ghost with curved smiling eyes floating above an empty matte charcoal inbox tray with mint (`#6FD79D`) and butter four-point sparkles on `#0F1117`; zero text/logos. |
| `nothing-preview` | 440×293 (2.1 KB / 1.4 KB) | 880×587 (5.1 KB / 2.6 KB) | Curious butter-yellow clay ghost peeking over a dark matte charcoal browser window frame holding a slate magnifying glass on `#0F1117`; zero text/logos. |
| `offline` | 440×248 (1.8 KB / 1.3 KB) | 880×495 (4.6 KB / 2.2 KB) | Muted cool slate-grey clay ghost with sleepy closed horizontal eyes beneath soft dashed signal arcs and a circle-slash icon on `#0F1117`; zero text/logos. |
| `ambient-bg` | 1280×720 (3.5 KB / 1.4 KB) | 2560×1440 (11.9 KB / 2.9 KB) | Ultra-minimal dark obsidian-charcoal sky (`#0B0C0F`–`#12151E`) with faint diffuse butter-cream and dusty indigo nebula wisps and sparse pinpoint stars; no characters/text. |
| `ghost-expressions` | 800×450 (16.1 KB / 8.7 KB) | 1600×900 (35.4 KB / 15.4 KB) | 4×2 grid of 8 consistent butter-yellow clay ghost avatars on `#0F1117` with zero text/borders: idle, celebrating, thinking, working, needs-you, confused, sleeping, waving. Also sliced to `web/img/art/avatars/ghost-<name>-{1x,2x}.webp`. |
| `celebration-glow` | 640×360 (2.7 KB / 1.3 KB) | 1280×720 (7.1 KB / 2.8 KB) | Centered soft luminous butter-yellow to mint-emerald halo with out-of-focus bokeh specks fading seamlessly to `#0B0C0F`; no confetti, text, or characters. |
| `chat-empty` | 440×248 (2.7 KB / 2.3 KB) | 880×495 (6.1 KB / 4.2 KB) | Matte 3D-clay butter-yellow ghost listening with a hopeful smile below a matte charcoal empty speech bubble with dashed placeholder bars, mint and butter four-point sparkles on `#0F1117`; zero text/logos. (2026-12-29, built-in `image-generator` / Nano Banana.) |
| `changes-empty` | 440×248 (3.1 KB / 2.6 KB) | 880×495 (6.8 KB / 4.9 KB) | Matte 3D-clay butter-yellow ghost resting beside two identical matte charcoal file cards with a glowing mint checkmark spark between them on `#0F1117`; zero text/logos. (2026-12-29, built-in `image-generator` / Nano Banana.) |
| `agents-empty` | 440×248 (2.6 KB / 2.1 KB) | 880×495 (5.7 KB / 3.8 KB) | Matte 3D-clay butter-yellow ghost beside an empty matte charcoal terminal frame with prompt chevron, glowing butter cursor bar, and a mint sparkle on `#0F1117`; zero text/logos. (2026-12-29, built-in `image-generator` / Nano Banana.) |
| `first-run` | 440×248 (3.2 KB / 2.7 KB) | 880×495 (7.7 KB / 5.3 KB) | Matte 3D-clay butter-yellow ghost waving one little rounded clay arm on the left beside two minimal beveled matte charcoal folder tiles, a tiny dark terminal tile, and glowing mint and butter four-point sparkles on `#0F1117`; welcoming, uncluttered; zero text/logos. (2026-12-30, built-in `image-generator` / Nano Banana.) |
| `no-sessions` | 440×248 (3.0 KB / 2.3 KB) | 880×495 (7.3 KB / 4.7 KB) | Matte 3D-clay butter-yellow ghost resting calmly beside a minimal beveled charcoal terminal frame with a `>` chevron, glowing butter vertical cursor bar, and tiny butter pinpoint stars on `#0F1117`; calm; zero text/logos. (2026-12-30, built-in `image-generator` / Nano Banana.) |
| `crews-empty` | 440×248 (2.8 KB / 2.2 KB) | 880×495 (6.6 KB / 4.3 KB) | Matte 3D-clay butter-yellow ghost standing on the left beside three empty beveled matte charcoal circular role pedestals with faint glowing mint, butter, and slate dots hovering above them on `#0F1117`; inviting; zero text/logos. (2026-12-30, built-in `image-generator` / Nano Banana.) |
| `search-empty` | 440×248 (3.7 KB / 2.9 KB) | 880×495 (8.5 KB / 5.9 KB) | Matte 3D-clay butter-yellow ghost with a gently curious expression holding a matte slate-grey magnifying glass toward an empty dashed-outline charcoal card with a butter four-point sparkle on `#0F1117`; zero text/logos. (2026-12-30, built-in `image-generator` / Nano Banana.) |

## Vector SVG Fallbacks (`web/img/art/*.svg`)

| File | Purpose | Method |
|---|---|---|
| `no-workspaces.svg` | Empty state when no workspaces exist yet | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `no-sessions.svg` | Empty state when no terminal sessions are open | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `inbox-zero.svg` | Empty state for inbox zero | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `nothing-preview.svg` | Empty state when no dev server port is running | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `offline.svg` | Offline / unreachable server illustration | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `signin-backdrop.svg` | Calm orbital & starfield backdrop for the sign-in screen | Hand-written inline SVG |
| `create-failed.svg` | Workbench create-failed state (puzzled ghost + amber warning spark) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `archived.svg` | Workbench archived state (ghost asleep on an archive box) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `no-terminals.svg` | Workbench "no terminals in this workspace" (waving ghost + terminal card) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `chat-empty.svg` | Chat empty / waiting card (ghost + empty speech bubble) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `browser-empty.svg` | Agent Browser empty/closed (ghost peeking over a browser frame) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `agents-empty.svg` | Empty agents list (ghost beside empty terminal prompt) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `changes-empty.svg` | Empty diffs/changes/compare (ghost beside two identical files + mint check) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `first-run.svg` | Sidebar first run / welcome (ghost waving beside two folders) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `search-empty.svg` | Empty search results (ghost with slate magnifying glass over dashed box) | Hand-written inline SVG matching `web/brand/ghost.svg` |
| `crews-empty.svg` | Empty crews / missions (ghost beside three role pedestals) | Hand-written inline SVG matching `web/brand/ghost.svg` |

## Mascot, Mini Ghost & Moments

- **Mascot** (`web/js/assistant/mascot.js`, `web/css/assistant.css`): Extended from `web/brand/ghost.svg` with new poses (`celebrating`, `working`, `sleeping`, `confused`, `waving`), breathing idle, occasional look-around, and smooth transitions.
- **Mini ghost** (`web/js/fx/mini-ghost.js`, `web/css/fx.css`): Compact 24×24 inline SVG state/loading mark moved with CSS transforms and opacity only.
- **Ambient starfield** (`web/js/fx/starfield.js`): Hand-written Canvas 2D layered parallax starfield with slow nebula wash and rare shooting stars, tinted by background accent variant. Pauses when hidden, off-screen, reduced-motion, or while typing in a terminal.
- **Motion tokens & micro-interactions** (`web/css/motion.css`): Single source of truth for durations, easings, focus rings, button press, tab/panel/sheet/toast/list transitions, success checkmark draw-in, and drag-and-drop feedback.
- **Moments & boot splash** (`web/js/fx/moments.js`, `web/css/fx.css`, inline splash in `web/index.html`): Confetti-free soft glow + mini ghost cheer celebration, attention pulse for approvals, and inline SVG+CSS boot splash (< 5 KB).
