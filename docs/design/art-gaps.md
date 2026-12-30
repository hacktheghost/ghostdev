# Art gaps: what has no picture, and what to put there

Checked on **2026-12-29** by going through every surface of the app. The style to match is the
one in [art-sources.md](art-sources.md): **matte 3D-clay butter-yellow ghost (`#FCEDB1`, gradient
`#FFF4CC → #F6DC86`) with charcoal pill eyes (`#23252B`) on charcoal (`#0F1117`)**, mint
(`#6FD79D`) and slate (`#8D919A`) accents, soft four-point sparkles, a faint radial glow, zero
text or logos in the image. Hand-written SVG fallbacks match `web/brand/ghost.svg` (viewBox
`220×140`, charcoal frames `#16181D` stroked `#41454E`, inner lines `#2A2D34`).

Two tiers, as today: a generated raster (AVIF/WebP 1x/2x, shown only in `full` effects mode and
not on save-data) with a hand-written SVG fallback for `subtle`/`off`/reduced-data. The SVG is
the source of truth for shape; the raster is the same scene in clay.

## What was implemented here (no image generator needed)

Five new hand-written SVG illustrations, wired into the surfaces that had only text, registered
in `ART_ITEMS` (so they appear in the gallery's "Empty-State & Backdrop Illustrations" section),
with a gentle breathe in `fx.css` that holds still under `prefers-reduced-motion`, `.fx-reduced`
and `data-fx="off"`. They are dark-first like every existing fallback and carry their own charcoal
frames and glow, so they read on the app's surfaces and on a lighter card alike.

| Piece | Surface wired | File |
|---|---|---|
| `create-failed` | Workbench create-failed state (`workbench/states.js`) | `web/img/art/create-failed.svg` |
| `archived` | Workbench archived state (`workbench/states.js`) | `web/img/art/archived.svg` |
| `no-terminals` | Workbench "no terminals in this workspace" (`workbench/states.js`) | `web/img/art/no-terminals.svg` |
| `chat-empty` | Chat empty / waiting card (`chat/thread.js`) | `web/img/art/chat-empty.svg` |
| `browser-empty` | Agent Browser empty/closed (`agent-browser/view.js` via `orch/ui.js stateBlock`) | `web/img/art/browser-empty.svg` |

`stateBlock()` in `web/js/orch/ui.js` now takes an `art` id, so any orchestration empty state can
carry a picture the same way. Verified in the gallery at 1440 and 390 px (no console errors, no
horizontal overflow); the unit suites still pass.

## The gaps

Priority: **P1** a core surface people meet often, **P2** a real surface met sometimes,
**P3** polish / out-of-app. "Now" is what renders today. Sizes are the 1x raster; 2x is double;
the SVG fallback is `220×140` (wide heroes `640×360`). Every prompt ends with the house rule
*zero text, zero logos*.

| Surface | Now | Missing | Proposed piece | Format / size | Pri | Prompt |
|---|---|---|---|---|---|---|
| Workbench create-failed | text + `pre.state-error` | a ghost for "it went wrong" | **done: `create-failed`** | SVG 220×140; raster 440×248 | P1 | A matte 3D-clay butter-yellow ghost (`#FCEDB1`) tilted slightly, one pill eye larger than the other, a small calm mouth, beside a soft amber (`#E0A93E`) rounded warning triangle on charcoal `#0F1117`; faint slate dashed arc and one butter four-point sparkle; puzzled but gentle, not alarming; zero text, zero logos. |
| Workbench archived | text + restore button | a ghost for "stored away" | **done: `archived`** | SVG 220×140; raster 440×248 | P2 | A matte 3D-clay butter-yellow ghost asleep (closed horizontal eyes) resting on the lid of a closed matte charcoal archive box (`#16181D`, `#41454E` edge) on `#0F1117`; two soft slate "z" glyphs rising, a faint butter glow; restful; zero text, zero logos. |
| Workbench no terminals | text + new-terminal button | a ghost for "start one here" | **done: `no-terminals`** | SVG 220×140; raster 440×248 | P1 | A matte 3D-clay butter-yellow ghost waving one little arm beside a single quiet charcoal terminal card with a prompt chevron and a butter cursor on `#0F1117`; a mint (`#6FD79D`) plus spark as the way in; one butter four-point sparkle; inviting; zero text, zero logos. |
| Chat empty / waiting | text card | a ghost for "nothing said yet" | **done (SVG + raster): `chat-empty`** | `web/img/art/chat-empty.{svg,webp,avif}` (440×248 / 880×495) | P1 | A matte 3D-clay butter-yellow ghost listening with a small hopeful smile below an empty charcoal speech bubble (`#16181D`, `#41454E` edge, dashed placeholder lines) on `#0F1117`; a mint and a butter four-point sparkle; quiet, expectant; zero text, zero logos. |
| Agent Browser empty/closed | text (`stateBlock`) | a ghost like Preview has | **done: `browser-empty`** | SVG 220×140; raster 440×248 | P1 | A matte 3D-clay butter-yellow ghost peeking over the top edge of a charcoal browser window with an address bar and a dashed empty viewport on `#0F1117`; a small slate compass rose in the viewport; one butter sparkle; curious; zero text, zero logos. |
| Sign-in / first run hero | 56px flat `ghost-mark.png` + SVG starfield backdrop | the clay hero the art was made for | **done: wired `hero-signin`** in `web/js/app/auth.js` + `web/css/login.css` | raster 640×360 (exists) | P1 | Already generated (`hero-signin`): a butter clay ghost floating beside a frosted glowing terminal with orbital rings on `#0F1117`. Mounted via `createRasterPicture('hero-signin')` in `dialog.login` (full mode; `ghost-mark.png` fallback). |
| Inbox zero | static `inbox-zero.svg` `<img>`, never upgraded | raster upgrade in full mode | **done: `createArt('inbox-zero')`** in `web/js/topbar/inbox.js` | raster 440×248 (exists) | P2 | Already generated. Replaced hardcoded `<img id="inbox-empty-art">` with `<div id="inbox-empty-art">` populated by `createArt('inbox-zero','fx-art is-compact is-alive')`. |
| Offline page | static `offline.svg`; not in `sw.js` precache | raster upgrade + precache the SVG | **done: precached `img/art/offline.svg`** in `web/sw.js` + progressive raster in `web/offline.js` | raster 440×248 (exists) | P2 | Already generated. Upgraded to the clay raster when allowed with `offline.svg` precached as fallback. |
| No sessions (home) | SVG only (`raster: null`) | a clay version | generate `no-sessions` raster | raster 440×248 + SVG (exists) | P2 | A matte 3D-clay butter-yellow ghost perched calmly on the corner of a charcoal terminal frame with a prompt chevron and idle cursor on `#0F1117`; sparse pinpoint stars; calm; zero text, zero logos. (Match the existing `no-sessions.svg` scene.) |
| Sidebar first run / empty | plain `<p>` + buttons | a small welcoming ghost | **SVG done: `first-run`** (raster pending image-generator quota) | `web/img/art/first-run.svg` | P2 | A matte 3D-clay butter-yellow ghost waving beside two minimal matte charcoal folder tiles and a small terminal spark on `#0F1117`; mint and butter sparkles; welcoming, uncluttered; zero text, zero logos. |
| Empty search results | one line of text | a ghost for "nothing found" | **SVG done: `search-empty`** (wired in sessions sheet & changes filter; raster pending quota) | `web/img/art/search-empty.svg` | P2 | A matte 3D-clay butter-yellow ghost holding a slate magnifying glass over an empty charcoal field with a faint dashed outline on `#0F1117`; one butter sparkle; gently puzzled; zero text, zero logos. |
| Empty file explorer | text | a ghost for "empty folder" | `files-empty` | SVG 220×140; raster 440×248 | P3 | A matte 3D-clay butter-yellow ghost peeking out of an open empty matte charcoal folder on `#0F1117`; a faint butter glow; quiet; zero text, zero logos. |
| Empty diffs / changes / compare / merge | text | a ghost for "no changes" | **done (SVG + raster): `changes-empty`** (wired in `web/js/panels/changes.js`) | `web/img/art/changes-empty.{svg,webp,avif}` (440×248 / 880×495) | P2 | A matte 3D-clay butter-yellow ghost resting beside two identical charcoal file cards with a mint check spark between them on `#0F1117`; peaceful, nothing to compare; zero text, zero logos. |
| Empty crews / missions | text + button | a ghost for "no crew yet" | **SVG done: `crews-empty`** (raster pending image-generator quota) | `web/img/art/crews-empty.svg` | P2 | A matte 3D-clay butter-yellow ghost standing beside three empty charcoal role pedestals with faint mint, butter and slate place-markers on `#0F1117`; inviting; zero text, zero logos. |
| Empty tasks board / columns | text | a ghost for "empty board" | `board-empty` | SVG 220×140; raster 440×248 | P3 | A matte 3D-clay butter-yellow ghost beside a charcoal three-column board with no cards and a single butter sticky-note spark on `#0F1117`; calm; zero text, zero logos. |
| Empty automations | text + button | a ghost for "no automations" | `automations-empty` | SVG 220×140; raster 440×248 | P3 | A matte 3D-clay butter-yellow ghost beside a quiet charcoal clock-and-gear motif with a faint orbital ring on `#0F1117`; one mint sparkle; patient; zero text, zero logos. |
| Empty agents list | text | a ghost for "no agents" | **done (SVG + raster): `agents-empty`** (wired in `web/js/orch/fanout.js`) | `web/img/art/agents-empty.{svg,webp,avif}` (440×248 / 880×495) | P2 | A matte 3D-clay butter-yellow ghost beside an empty charcoal terminal prompt with a soft butter cursor on `#0F1117`; inviting; zero text, zero logos. |
| Sessions sheet empty | text | reuse `no-sessions` | **done: mounted `createArt('no-sessions')`** in `web/js/sessions/sheet.js` | SVG (exists) | P3 | Reuse the no-sessions illustration in the sessions sheet empty state. |
| Forge (PRs/issues) empty | text | a ghost for "nothing open" | `forge-empty` | SVG 220×140; raster 440×248 | P3 | A matte 3D-clay butter-yellow ghost beside a charcoal pull-request branch motif with a mint merge spark on `#0F1117`; tidy; zero text, zero logos. |
| Insight activity / harness empty | text | a ghost for "no activity" | `activity-empty` | SVG 220×140; raster 440×248 | P3 | A matte 3D-clay butter-yellow ghost beside a flat charcoal pulse line with one faint butter blip on `#0F1117`; quiet; zero text, zero logos. |
| Preview other blocked reasons | text | reuse `nothing-preview` | mount `createArt('nothing-preview')` in `stateBlock` | SVG/raster (exists) | P3 | Reuse the nothing-preview illustration for the preview's other empty reasons. |
| Error toasts / boot-error | text (+ hardcoded English boot-error) | a small error ghost mark; localize boot-error | mini-ghost `error` pose in toasts; localized boot-error with `create-failed` | SVG spot 120×120 | P2 | A small matte 3D-clay butter-yellow ghost with a calm amber warning spark, compact enough for a toast corner on `#0F1117`; zero text, zero logos. (Localize `#boot-error` and give it the create-failed spot.) |
| Handoff / review loading & error | plain "Loading" text | the mini-ghost loading mark | use `createMiniGhost({state:'loading'})` (as workbench does) | SVG 24×24 (exists) | P2 | No new image: reuse the existing mini-ghost loading mark in handoff/review/accounts loading rows for consistency. |
| Relay pairing | stark white QR tile | a ghost beside the QR; frame the tile | `relay-pair` spot + charcoal margin around the QR | SVG 220×140 | P3 | A matte 3D-clay butter-yellow ghost holding a small charcoal phone with a faint mint link spark, beside a framed code tile on `#0F1117`; keep the QR itself pure black-on-white for cameras; zero text, zero logos. |
| Settings dialogs | no art | optional small spot per dialog head | reuse mascot poses | SVG spot | P3 | No new images required; the existing mascot poses (thinking, working, sleeping) can head the settings sections if wanted. |
| PWA icons / splash | flat brand tile; boot splash ghost (on-style) | a clay app-icon variant; manifest screenshots | clay `app-icon` raster; manifest `screenshots` | PNG 192/512 + maskable | P3 | A matte 3D-clay butter-yellow ghost with charcoal pill eyes centered on a rounded charcoal tile (`#0F1117`), full-bleed maskable safe zone; zero text, zero logos. (Keep the flat tile as the fallback icon.) |
| Desktop installer / tray / start-quit screens | default NSIS art; flat tray icon; plain `<h1>` screens | ghost on installer header/sidebar, tray, start/quit | NSIS `installerIcon`/header/sidebar; reuse boot-splash ghost on shell pages | ICO/BMP 150×57 header, 164×314 sidebar; SVG splash | P3 | A matte 3D-clay butter-yellow ghost with charcoal pill eyes on charcoal `#0F1117` for the installer header and sidebar; reuse the web boot-splash ghost on the desktop start and quit screens; zero text, zero logos. |
| Telegram messages | text/HTML only | a brand sticker / start image | `telegram-hello` sticker | WebP 512×512 | P3 | A matte 3D-clay butter-yellow ghost waving with a mint sparkle on transparent/charcoal, friendly sticker crop; zero text, zero logos. |
| README / docs hero | UI screenshots | a clay hero banner | `readme-hero` | raster 1280×640 | P3 | A matte 3D-clay butter-yellow ghost floating beside a frosted glowing terminal with orbital rings and sparse stars on `#0F1117`, wide banner crop; zero text, zero logos. |
| Crew role portraits | 96 portraits, mixed accent colours (see `web/assets/crew/CREDITS.md`) | unify to butter/charcoal clay | recolour the non-butter families to the house palette | WebP 256×256 | P3 | Recolour each role portrait to the matte 3D-clay butter-yellow (`#FCEDB1`) and charcoal (`#0F1117`) house palette with mint/slate accents, keeping each role's pose and prop; zero text, zero logos. |

## Service marks still shown as letters

`web/js/ui/service-mark.js` has official marks for **claude, antigravity, codex (OpenAI blossom),
opencode**; these are letters: **gemini `Ge`, copilot `Co`, qwen `Qw`, kiro `Ki`, pi `Pi`** (and any
unknown id falls back to its first two letters). Per [brand-assets.md](../brand-assets.md) a mark
is only shipped when the vendor's terms clearly allow this use; no such terms were found for these
five (Qwen checked 2026-12-29, see [research/qwen-usage.md](../research/qwen-usage.md)), so they
stay letters in a neutral box beside the name.

A **parallel, inconsistent system**: `web/js/agents/model.js markOf()` only has images for claude
and antigravity; **codex `Cx` and opencode `Oc` are letters there**, even though they have official
marks in `service-mark.js`. So Codex/OpenCode show a real mark in the accounts/usage panels but
letters in the sidebar tree, tabs, handoff choices and chat (everywhere `agentMark()` is used).
**Fix (no new art):** make `agentMark()` draw from `service-mark.js` so the same official mark appears
everywhere, letters only where no mark is licensed.

## Other consistency notes

- `ambient-bg`, `ghost-expressions`, the eight sliced avatars and `celebration-glow` rasters are
  **gallery-only** — never mounted in the app. The celebration moment (`fx/moments.js`) uses a CSS
  ring, not the `celebration-glow` texture; agents/crews use service marks/letters and a separate
  portrait set instead of the ghost avatars. Decide whether to mount them or leave them as gallery
  references.
- The background picker uses NASA Webb **photos** (`web/assets/backgrounds/`), an intentional
  photographic tier; the `ambient-bg` clay plate is the unused vector alternative.
- `sw.js` precache omits `img/art/offline.svg`, so the offline page's illustration may not render
  when actually offline (fix above).