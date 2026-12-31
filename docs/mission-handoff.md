# Mission handoff: where the Ghost Dev mission stands

Written 2026-12-31 by the mission lead for whoever continues the work: the company of agents
that develops ghostdev, a new lead, or a new session of the same one. It is a snapshot; the
changelog and git history are the record. Update it or delete it when it stops being true.

## The goal, in the owner's words

Develop ghostdev into a professional, world-class product with more and better functions than
Deska (deska.dev) and Orca (stablyai/orca), including a native Windows desktop version.
"A final product, not an MVP. It goes global, important people will see it: always go further
than asked." Everything well integrated.

## Standing decisions of the owner

- Working language with the owner: Spanish. Code and docs: English.
- Windows desktop: native, no WSL; PowerShell by default; Tauri 2 shell + Rust session host
  (ConPTY, job objects) + Node server as a sidecar. Unsigned preview: no code-signing
  certificate until the product is established. Do not propose buying one.
- Brand: a butter ghost on charcoal. Official logos for other services (approval not yet
  asked for: see docs/brand-assets.md).
- Company name, legal entity, domain, support contact and licence are undecided. Never invent
  them: they live as placeholders in `server/data/publisher.json` (docs/publisher.md).
- Deploy after each verified merge, from the mission branch: `sudo -n ./install/install.sh`.
- GitHub: pushing the mission branch and `desktop-v0.1.0-preview.N` tags is allowed. `main`
  and `v3` are not touched, and no pull request is opened, unless the owner asks.
- Agents that a lead no longer uses must be released (now a product feature: docs/crews.md).
- The machine must never be brought down again (see "Resource rules").
- Antigravity CLI is used for Google models; Gemini CLI is not run (it used a paid key).
- DeepSeek is configured on the live server (caps: 2 USD a day, 30 a month). Whether it may
  work on private repositories is not decided: do not assign it to crews until it is.

## Resource rules (the machine: 20 cores, 16 GB, shared with the owner's other crews)

On 2026-12-30 parallel Rust builds, test suites and browsers of this mission's agents took the
machine down. Since then:

- One heavy job at a time, machine-wide: `flock /tmp/ghostdev-heavy.lock nice -n 15 <cmd>`,
  or `ghostdev run-heavy -- <cmd>` inside a workspace. Heavy means: the full server suite, any
  `scripts/ui-stack.sh` check, any cargo command.
- `node --test --test-concurrency=4`, from `server/`. `CARGO_BUILD_JOBS=4`. No Rust build
  unless Rust changed. No toolchains installed or rebuilt in /tmp.
- Wait while the 1-minute load is above 16 or less than 3 GB of memory is available.
- At most three agents working at once.
- Throwaway servers only through `scripts/ui-stack.sh` (private tmux socket, temporary state).
  Never ports 9090/8080/7681, `~/.ghostdev` or the real tmux.
- Never read `/home/dev/.env` or `/etc/ghostdev*.env`. No paid API without the owner's word.

The resource guard (docs/machine-guard.md) now enforces part of this on the live server.

## How work is verified before it is merged or deployed

A member's report is never taken on its word. For each branch: merge, then on the merged tree
the full server suite, the web tests, `install/test/install.test.sh`,
`config/test/ghostdev-ttyd.test.sh`, the Rust build/fmt/clippy/tests when Rust changed, and the
browser checks the change touches (each `scripts/ui-*-check.mjs` names its `ui-stack.sh` flags
in its header). After a deploy: `/healthz`, the number of sessions before and after, the four
services. Windows is verified only by CI on a `desktop-v*` tag
(`.github/workflows/desktop.yml`: jobs `windows`, `server-tests`, `linux`).

## What is live (https://ai.pincheghost.com, deployed from this branch)

Everything in CHANGELOG.md under the current version. From the latest wave:

| Feature | Guide | State |
|---|---|---|
| Resource guard | docs/machine-guard.md | On. Never seen under real pressure. No per-agent memory limit (`install.sh --agent-limits` needs the owner's yes) |
| Model providers, billing and usage (DeepSeek) | docs/providers.md | DeepSeek answered a connection test; no agent session has run on it |
| MCP hub | docs/mcp-hub.md | Live; no server registered by this mission |
| Folder browser | docs/api.md (`/roots/browse`) | Live |
| Companies of agents | docs/companies.md | Live; none created. Only run with stand-in agents |
| Release of unused agents | docs/crews.md | Live; released 11 finished sessions after its first hour. Real CLIs leaving on `/exit` not observed |
| About, publisher identity, notices, legal drafts | docs/publisher.md, docs/legal/ | Live. Drafts need a lawyer |
| First-run setup page | docs/desktop-plan.md | Live on the web; seen on Windows in CI screenshots |

## Desktop builds

Latest tag: `desktop-v0.1.0-preview.28`. Windows and Linux installers build and pass their
install/upgrade/uninstall step. The redesigned NSIS installer was seen in CI screenshots
(artifact `installer-screens`, 34 pictures; only four were looked at: ES welcome, options,
uninstall with data, first run).

Open on Windows (job `server-tests`, 2 of 1346 fail in preview.28):

- `server/test/orch-release.test.js` times out as a whole file on the session-host backend.
- `terminal-contract.js` "host: 5 several screens at once" compares captures taken at
  different moments.

The agent that wrote the release work was resumed to fix both and to check that release is
right on Windows at all. Until a tag is green, releasing agents in the Windows app is unproven.

## Known loose ends

- `ui-roles-check`: "an editor's comment names them, and is theirs to delete" failed once in
  three runs on the tree with release merged; cause not found.
- `usage-qwen-screen.test.js` fails now and then with "tmux command failed" (a race when the
  tmux server goes away with its last session).
- MCP hub: plugin MCP servers are not registered in the hub; MCP env and headers live in
  `state.json` instead of the 0600 secrets folder.
- A server run by Node alone on Windows (no desktop app) still leaves behind what a finished
  shell started (desktop/README.md).
- Four illustrations are still missing (they wait for Gemini quota).
- Never tried on real devices: a real phone, the native folder dialog, a real SSH machine,
  real Authentik roles, SmartScreen on the installer, a screen reader.

## A priority the owner set on 2026-12-31: the interaction between ghostdev and agents

"Any model should know what is available without having it explained", and "the interaction
ghostdev - agents must be strengthened a lot". An agent asked for "a team" on Windows wrote
`.claude/agents` files because nothing told it that ghostdev has crews and nothing let it
make one. Every feature needs its agent side in the same change. Known gaps when this was
written:

- Only Claude Code and Qwen Code get ghostdev's own MCP server (`mcpArg`); Codex, Gemini,
  Antigravity, OpenCode, Copilot, Kiro and Pi do not, though most can take MCP servers.
- The skill and the hint are written by hand and had fallen behind the product.
- An agent cannot propose a crew, a company, an automation or a check to the user.
- ghostdev speaks to an agent by typing into its terminal; what the agent answered, whether
  it understood, and what it is waiting for are read from the screen.
- Nothing measures whether an agent, given the user's own words, reaches for ghostdev.

In progress: a capabilities catalogue from which help, skill, hint and MCP tools come, and
`ghostdev crew propose` with import from agent definition files.

## Next, in order

1. Green Windows CI for the release work, then a new preview tag.
2. The organization of agents that develops ghostdev on ghostdev itself ("shadow company",
   part 2): a company from the "software product" template, created paused, autonomy
   "proposes", low caps, Claude only, presented to the owner before it is started. Its
   objectives come from this file's loose ends and from the competitive matrix.
3. The loose ends above.

## Waiting for the owner

- Per-agent memory limit (`--agent-limits`); whether agents may use `run-heavy` unasked.
- DeepSeek on private repositories; its default caps.
- Company name, legal entity, domain, support and security contact, licence, lawyer review.
- Logos of other services: ask for approval or go back to letters.
- Companies: default caps and rhythm, review gate by default, "acts within limits" with
  crews in `yolo` mode, what Editors and Viewers see.
- Uninstall with "remove my data" also removes saved keys and accounts: confirm.
- Activating Authentik roles (docs/reverse-proxy.md), which needs him present.

## Other work on this machine that is not this mission's

Crews "Animated Maynez · YouTube", "MaynezTech · TikTok", "AMP · Servidores de juegos" and
"Homelab Ops" belong to the owner. Their sessions and processes are never stopped or changed
from here. The homelab is operated only under `~/homelab/CLAUDE.md` and its seven safety
rules, and state changes there need the owner's confirmation.
