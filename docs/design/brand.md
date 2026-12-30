# Brand

The mark is a butter-cream ghost with two cursor-shaped eyes on charcoal. The direction was generated with Antigravity CLI (`docs/research/antigravity-cli.md`), chosen by the owner, and then redrawn by hand as vectors: the files below are the source of truth, not the generated bitmap.

| Colour | Value | Use |
|---|---|---|
| Butter | `#FCEDB1` (gradient `#FFF4CC` → `#F6DC86` on the mark) | The ghost; `--accent` in `web/app.css` |
| Charcoal | `#23252B` | Icon background, the eyes |
| Ink on butter | `#1D1B12` | `--accent-ink` |

"Done" in the tab icon keeps a soft green (`#6FD79D`, the same as `--add`): butter next to the amber of "needs permission" would not tell the two apart.

## Files (`web/brand/`)

| File | What |
|---|---|
| `ghost.svg` | The isotype alone, transparent. For dark backgrounds |
| `ghost-mono.svg` | One colour (`currentColor`), eyes cut out. For print, light backgrounds, masks |
| `app-icon.svg`, `app-icon-1024.png` | The application icon: rounded charcoal tile |
| `favicon.svg` | The tile with a larger ghost, for 16 to 32 px |
| `app-icon.ico` | Windows icon: 16, 24, 32 (favicon drawing), 48, 64, 256 (application icon) |
| `logo.svg` | Isotype and wordmark. The wordmark is live text in the system font, not outlines: convert it before using it outside a browser |

Generated from these, at the paths the app already used: `web/ghost-mark.png` (250 px, tab icon and notifications), `web/icons/icon-192.png`, `icon-512.png`, `maskable-192.png`, `maskable-512.png` (full bleed, ghost inside the safe zone), `apple-touch-icon.png`.

To export again: open the SVG in a browser at the wanted size and take a screenshot with a transparent background (headless Chromium, `--default-background-color=00000000`), which is how these were made.

## Open

- A wordmark in outlines, with a chosen typeface.
- Icons for macOS (`.icns`) and the Tauri bundle, when the desktop shell exists.

## Marks of other services (`web/brand/services/`)

Used only to say which service a usage meter or an account belongs to. Sources and guidelines: [brand-assets.md](../brand-assets.md). They are trademarks of their owners, not part of ghostdev's brand, and are not to be recoloured or redrawn.

| File | Source |
|---|---|
| `claude.svg` | The Claude mark as published by Simple Icons (`cdn.simpleicons.org/claude`), unchanged |
| `antigravity.svg` | The mark from `antigravity.google/favicon.svg`, without the favicon's round plate and cropped to the mark so that it reads at 14 px |
| `openai.svg` | OpenAI's Blossom in white, from its logo package, unchanged |
| `opencode.svg` | opencode's mark for dark backgrounds, unchanged |
