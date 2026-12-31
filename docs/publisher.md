# Who publishes ghostdev

One file says it: [`server/data/publisher.json`](../server/data/publisher.json). The name on the installers, the About screen, the copyright line, the support and security contacts and the links to the terms all come from there. What is `null` is shown nowhere.

**Not decided yet:** the name of the company, its legal entity, website, support address and security contact. They are `null` on purpose, and `publisher` holds the name of the product in the meantime. Fill them in only when they are real.

To change it:

1. Edit `server/data/publisher.json`.
2. Run `node scripts/publisher.mjs`.

The script writes the facts into the files that need them literally and prints which ones changed. `server/test/about.test.js` fails while they differ.

| Field | Today | What it is for |
|---|---|---|
| `product` | `ghostdev` | Name of the product: page title, installed web app, About |
| `summary`, `description` | | One line and one paragraph about it: packages, installer, web app. The line's translations for About are `about_summary` in `web/js/i18n/about.js` |
| `publisher` | `ghostdev` | Name shown as publisher |
| `legalName` | none | Registered name. When there is one it replaces `publisher` in the copyright line and the packages |
| `copyrightYear` | `2026` | `2026` or `2026-2027` |
| `website` | none | `https` address. Also the home page of the Linux packages |
| `supportUrl`, `supportEmail` | none | Where **Report a problem** leads, [SUPPORT.md](SUPPORT.md), and reports under the [code of conduct](../CODE_OF_CONDUCT.md) |
| `securityUrl`, `securityEmail` | none | Private contact in [SECURITY.md](../SECURITY.md) |
| `repository` | GitHub | Source code |
| `signed` | `false` | `true` once the installers are signed. Until then About, [SUPPORT.md](SUPPORT.md) and the desktop README say *unsigned preview* |
| `updates` | `{ "url": null, "keys": [] }` | Where the desktop application looks for newer versions, and the public keys it accepts them from, the one in use first. Without an address it does not look; without a key it installs nothing. The private keys are never here ([desktop-updates.md](desktop-updates.md#the-signing-key)) |
| `terms`, `privacy` | not published | `{ "published": true, "url": "https://…" }` once a lawyer has completed the drafts in [legal/](legal/) and they are online. Until then no link is shown |

Not covered, because changing them breaks existing installations: the name of the program and its folders (`productName` and `identifier` in `tauri.conf.json`), the `ghostdev` command, the `GHOSTDEV_` variables and `~/.ghostdev`. The copyright line of the project's own licence is in `LICENSE`.

## Licences of others

`server/data/NOTICES.txt` and `notices.json` ship with the application and are shown in About. They are made by `node scripts/notices.mjs` from `desktop/Cargo.lock` and `desktop/notices/components.json`; the script says when to run it. The marks of other services are in [brand-assets.md](brand-assets.md).
