# Security audit of ghostdev v3

Date: 2026-12-28. Base commit: `ccdbf0f` (v3). Method: static review of the whole tree plus
proofs run offline against library functions, loopback listeners on ephemeral ports and
throwaway directories. Nothing outside the worktree was tested. All data in the proofs is
synthetic.

The declared threat model in [SECURITY.md](../SECURITY.md) was taken as given: browser routes
have no authentication of their own, agents are processes of the same user and are not
contained, and approvals are workflow guards. Nothing below reports one of those accepted
limits. A finding is either a place where the code does less than that document promises, or a
boundary the document does not give away (the ghostdev user to root, the previewed program to
the user's identity, a cloned repository to the server).

## Summary

| Severity | Count | Fixed here |
|---|---|---|
| Critical | 0 | |
| High | 2 | 2 (SEC-01, SEC-02) |
| Medium | 3 | 0 (documented) |
| Low and informational | 20 | 0 (documented) |

No way was found for a web site, a remote client or a cloned repository to run commands or
read files through the server. The two high findings are both in `install/install.sh`: whoever
controls the ghostdev user (every agent does) became root at the next install or upgrade.

"Confirmed" means a command or script was run and showed the effect. "Plausible" means it
follows from reading the code and was not run.

## Threat model

**Assets**

- A shell as the ghostdev user: tmux sessions, the files under `GHOSTDEV_FILES_ROOT`, git
  credentials and SSH keys of that user.
- Root on the host (native install): only the installer and systemd hold it.
- The human's identity at the reverse proxy: SSO cookies and the identity headers the proxy adds.
- Service secrets: basic auth password, Telegram token, Proxmox token, per-session hook and
  agent tokens, secrets inside Claude Code configuration.
- Availability of the single-threaded server.

**Actors**

| Actor | What they start with |
|---|---|
| Other web sites, in the browser of a logged-in user | Cross-site and same-site requests, links, frames |
| A remote client without a login | Whatever the proxy lets through (`/api/healthz`) |
| A cloned repository | File names, branch names, symlinks, `.claude/*`, `CLAUDE.md`, `.worktreeinclude` |
| An agent | The ghostdev user's rights; cooperating by default, hostile after prompt injection |
| A previewed program | Script on the preview origin, a loopback port |
| A Telegram user | Messages to the bot |

**Entry points and trust boundaries**

1. Browser to nginx to server (`/api/*`): the CSRF guard in `server/lib/http.js` is the only
   thing between another web site and a shell.
2. Browser to ttyd (`/tty`): websocket `Origin` check and the session name check.
3. This machine to `/agent/*` and `/hooks/*`: per-session tokens, loopback only.
4. Preview origin to a workspace's loopback port: ticket, cookie, port ownership, header stripping.
5. Repository content read by the server: git, the harness manager, `.worktreeinclude`, checkpoints.
6. Outbound: "download from URL" (SSRF filter), git remotes, `gh`, Telegram, Proxmox, ipify.
7. Root to the ghostdev user's home: the installer.

**Abuse cases examined**

- A web page makes the browser type into a terminal or change state (CSRF, websocket hijack).
- A web page reads API responses or files (CORS, content sniffing, framing).
- A crafted link to the app or to `/tty` starts something.
- A repository's file, branch or commit name runs script in the UI or a command on the server.
- A request parameter reaches a shell, tmux or git as an option or a second command.
- A path or symlink leaves `GHOSTDEV_FILES_ROOT`, a repository or a workspace.
- "Download from URL" reaches loopback, link-local or this machine.
- An agent token reads or changes another project.
- A preview reaches a port that is not the workspace's, the API itself, or another origin.
- A previewed program obtains the user's credentials.
- Text from one agent is typed into another agent's shell or permission dialog.
- The ghostdev user becomes root.

## High

### SEC-01: the installer ran `node` from the user's home as root

- **Status:** confirmed, fixed in `88a31ee`.
- **Where:** `install/install.sh:388` at `ccdbf0f`:

  ```sh
  node_major="$(PATH="$GHOSTDEV_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" node -p '...' 2>/dev/null || true)"
  ```

- **Exploit:** any process of the ghostdev user (an agent, or anyone who reaches the
  unauthenticated UI) writes an executable `~/.local/bin/node`. The next
  `sudo ./install/install.sh`, which is the documented way to upgrade, runs it as root. The
  line is not conditional, so `--dry-run` and `--root` run by root trigger it too, and a
  `--dry-run` by any other user runs the file with that user's rights.
- **Reproduction:** with a synthetic home holding `.local/bin/node` that creates a marker
  file, the quoted line printed the planted version and the marker appeared.
- **Fix:** `node_major()` runs the probe through `as_user` (`runuser -u "$GHOSTDEV_USER"`)
  whenever the script is root, and leaves the home directory out of `PATH` for any caller that
  is neither root nor that user.
- **Regression test:** `install/test/install.test.sh`, the five checks from "root runs the
  user's own node only as that user" to "install.sh has no node probe outside node_major".

### SEC-02: the installer followed symlinks in the user's home as root

- **Status:** confirmed for the create and append steps, plausible for the `chown` race;
  fixed in `da40af4`.
- **Where** (`ccdbf0f`): `install/install.sh:625-626` and `:644` (`~/.bashrc`),
  `:149-151` (`write`, used for `~/.tmux.conf` and `~/.tmux.conf.ghostdev-new`).

  ```sh
  [ -e "$bashrc" ] || { : > "$bashrc"; [ -n "$ROOT" ] || chown "$GHOSTDEV_USER:" "$bashrc"; }
  cat "$snippet" >> "$bashrc"
  ```

- **Exploit:**
  - `ln -s /etc/ld.so.preload ~/.bashrc` while the target does not exist. `[ -e ]` is false for
    a dangling link, root creates the target, and `chown` follows the link: the user owns
    `/etc/ld.so.preload` and is root at the next setuid program.
  - A link to an existing root-owned file gets the shell block appended to it, or is
    overwritten on the update path.
  - `write` installed `~/.tmux.conf.ghostdev-tmp` and then ran `chown` on that path; replacing
    it with a link in between hands the link's target to the user (a race, not run).
- **Reproduction:** with a synthetic home and a dangling `.bashrc` link, the quoted line
  created the link's target outside the home.
- **Fix:** `home_write` does every write below the user's home as that user, so a link is
  followed with the user's rights only. Root no longer creates or chowns anything there.
  The installer stops with `cannot write ... as <user>` when the user may not write the target.
- **Regression test:** `install/test/install.test.sh`, the six checks from "root does not
  create the target of a dangling ~/.bashrc link" to "install.sh has no root chown or create
  left in the home".
- **Not covered by the fix:** the installer copies the server from the checkout it is run
  from. If the ghostdev user can write that checkout, which is the case when agents work on
  ghostdev itself, they can change what root installs. Upgrade from a checkout the user cannot
  write, or check it first (`git status`, `git verify-commit`).

## Medium

### SEC-03: quadratic regular expressions freeze the server on a repository's file

- **Status:** confirmed.
- **Where:** `server/modules/harness/secrets.js:38,40,41` (lookbehinds with unbounded
  `[ \t]+`), `server/modules/harness/inventory.js:24` (title), `server/modules/harness/frontmatter.js:6`
  (`KEY_LINE`), `server/modules/harness/validate.js:138` (glob split). Input may be 1 MiB
  (`files.js:12`).
- **Exploit:** a repository ships a `CLAUDE.md`, rule, skill or settings file with one long
  line of spaces. Opening the harness panel (`GET /harness`) or that file blocks the event
  loop: 44 s for 120 KB, four times more per doubling, about an hour at 1 MiB. Every API call,
  hook and delivery waits meanwhile. Terminals keep working (ttyd is another process).
- **Reproduction:** three of the secret patterns took 740, 1596 and 652 ms on a 40,000
  character line; the full inventory of a 120 KB `CLAUDE.md` took 43,979 ms.
- **Fix:** bound the whitespace runs inside the lookbehinds (`[ \t]{1,8}`), or mask line by
  line with a line length cap; replace the title and `KEY_LINE` expressions with `indexOf` and
  `trimEnd`; split globs in one pass that counts braces.
- **Regression test:** `maskString`, `frontmatter.parse`, `validate.check('rule', ...)` and
  `inventory()` on 1 MiB adversarial lines each finish in under 200 ms.

### SEC-04: the preview proxy forwards most identity headers of common auth proxies

- **Status:** confirmed. SECURITY.md says "common proxy identity headers are removed".
- **Where:** `server/modules/preview/proxy.js:18` (`DROP_REQUEST`).
- **Exploit:** the reverse proxy in front of the preview origin adds identity headers. The
  previewed program, which is whatever the agent started, receives them. Some are bearer
  credentials for the human rather than names: `X-Goog-IAP-JWT-Assertion`,
  `X-Amzn-Oidc-Accesstoken`, `X-Amzn-Oidc-Data`, `X-Pomerium-Jwt-Assertion`,
  `X-Vouch-IdP-AccessToken`, `X-MS-Token-AAD-Id-Token`, `X-Id-Token`, `X-Access-Token`. Also
  passed: `X-Remote-User`, `X-WebAuth-User`, `X-User`, `X-Email`, `Tailscale-User-Login`,
  `X-Original-User`, `X-Authenticated-User`, `CF-Connecting-IP`.
- **Reproduction:** 33 such headers sent with a valid preview cookie; the upstream received
  all of the ones listed.
- **Fix:** add `x-remote-.*|x-webauth-.*|x-goog-.*|x-amzn-oidc-.*|tailscale-.*|x-pomerium-.*|x-vouch-.*|x-ms-(client-principal|token)-.*|x-original-.*|x-(id|access)-token|x-user|x-email|x-authenticated-.*|x-token-.*|cf-connecting-ip`
  to the expression. An allow list would be stricter but breaks apps that use their own headers.
- **Regression test:** each header sent through the proxy is absent upstream.

### SEC-05: the Telegram inbox follows a symlink in the working directory

- **Status:** confirmed by a run with a fake `fetch` (by the delegated reviewer; I re-read the
  code but did not re-run it).
- **Where:** `telegram/bot.js:621-646` (`pruneInbox`, `saveAttachment`).
- **Exploit:** a repository commits `.ghostdev-inbox` as a symlink to `../../.ssh`. An allowed
  user switches to that repository with `/cwd` and sends a photo. `pruneInbox` uses `statSync`
  and `unlinkSync` on every entry, so each regular file older than 24 hours in the target
  directory is deleted, and `.gitignore` and the attachment are written there.
- **Fix:** `lstat` the inbox and refuse a symlink (or require its real path below the working
  directory); in `pruneInbox` use `lstatSync` and delete only names matching `^\d+-`.
- **Regression test:** with `.ghostdev-inbox` linked to another directory, sending an
  attachment fails and an old file in that directory is still there.

## Low and informational

Each is confirmed unless marked plausible.

| ID | Where | Finding | Fix |
|---|---|---|---|
| SEC-06 | `server/modules/harness.js:166`, `harness/settings.js:238`, `harness/secrets.js:72-75` | **Placeholder oracle.** Saving a document with a secret's placeholder copied into a non-secret position (or as `Read(<placeholder>)` in a permission rule) stores the real value there, and the next read shows it. Three requests turn "kept off the screen" into clear text. The document admits masking is not access control, so this is hardening | After restoring, mask the result again and refuse when a value that came out of the vault is now visible; in `patch`, restore only in fields the views mask |
| SEC-07 | `server/modules/harness/inventory.js:204` | `GET /harness` returns an agent's `tools` and `disallowedTools` unmasked, while the same string is masked in permission rules and in the file view | `.map(mask)` on both lists |
| SEC-08 | `server/modules/harness/trash.js:31`, `harness/files.js:116-123` | Delete skips the own-folder check that `resolve` has. With `.claude/hooks/l -> ../../src` in a repository, deleting `.claude/hooks/l/app.js` moves `src/app.js` to the trash. Stays inside the project and can be restored | Apply the containment of `files.js:104-111` in `entryOf` |
| SEC-09 | `server/modules/checkpoints/changes.js:82-88` | Restoring a checkpoint taken while secrets were excluded, after `includeSecrets` was switched on, deletes `.env` and `*.pem` from the work tree. The undo checkpoint holds them | Keep the full skipped list per checkpoint and never delete those paths |
| SEC-10 | `server/modules/timeline/recorder.js:42,150` | `file` and `agentType` of a hook event are stored without redaction or a length limit (up to the 16 MiB hook body). Only the session's own hook token can send them. Not re-run by me | `summaryLine(path, 400)`, `summaryLine(agent_type, 60)` |
| SEC-11 | `server/modules/preview/access.js:38` | A redeemed ticket works again once 1000 others have been redeemed within its 60 seconds, because the oldest used entry is evicted. Breaks "works once"; needs API access to mint the others | Evict expired entries only; when full, refuse |
| SEC-12 | `server/modules/preview.js:13` (`CACHE_MS`) | A port stays approved for 3 s by number. A process that is not the workspace's and binds the port in that window is served to the cookie holder | Cache pid and socket inode and recheck, or use the 500 ms of misses |
| SEC-13 | `server/modules/preview/proxy.js:21-23` | `NEL`, `Report-To` and `Reporting-Endpoints` reach the browser. They are origin-wide and persistent: one preview can keep receiving the request URLs of other workspaces' previews | Add them to `DROP_RESPONSE` |
| SEC-14 | `server/modules/preview/proxy.js:22` | `X-Frame-Options` of the previewed program is removed although previews are never framed by the app. The strip is confirmed; framing by a same-site sibling origin is plausible | Drop it from `DROP_RESPONSE` |
| SEC-15 | `server/modules/preview/listener.js:39-40` | An entry of `GHOSTDEV_PUBLIC_ORIGIN` that does not parse as an origin (a path, user info, no scheme) is skipped, so a preview origin equal to the app's is accepted. `install.sh` normalizes; Docker and hand-edited environments do not. The check on ticket requests still applies | Fail when an entry does not parse |
| SEC-16 | `install/install.sh:787` area | Plausible. A site kept from 1.x with local edits has no `X-Forwarded-For` on `/api/`, so `isLocal()` (`server/lib/hooks.js:16-20`) is true for remote clients on `/agent/*` and `/hooks/*`. A token is still needed. The installer warns about other missing lines, not this one | Warn when the site lacks `X-Forwarded-For` |
| SEC-17 | `bin/ghostdev:111-117` | Plausible. The CLI sends the agent token to whatever `GHOSTDEV_URL` names. A project's `.claude/settings.json` `env`, direnv or a sourced `.env` can point it elsewhere; the auto-allowed `ghostdev status` then leaks the token in clear text. The token only works from this machine | Accept loopback host names only |
| SEC-18 | `install/install.sh:443-444`, `Dockerfile` | ttyd is checked against `SHA256SUMS` from the same release URL. Detects corruption, not a replaced asset | Pin the digests of the default version |
| SEC-19 | `install/install.sh:740`, `docker/entrypoint.sh:23` | Basic auth is hashed with `openssl passwd -apr1` (MD5, 1000 rounds); the document notes there is no rate limit | `openssl passwd -6 -stdin` |
| SEC-20 | `install/install.sh:77,80` | `--basic-auth` and `--telegram-token` put secrets in the process list, shell history and the sudo log | Also read them from the environment or a file |
| SEC-21 | `install/nginx-ghostdev.conf.tmpl:10`, `docker/nginx.conf.tmpl:26` | `/api/*` gets only `frame-ancestors 'self'`. Every response is inert today (`nosniff`, JSON, `text/plain`, sandboxed SVG), but one future `text/html` route would run as the app | `default-src 'none'; frame-ancestors 'self'; sandbox` for `/api`, the relaxed policy for `/tty` only |
| SEC-22 | `server/lib/fetchurl.js:17-20` | The SSRF filter allows `fd00:ec2::254` (AWS metadata over IPv6) and `100.100.100.200` (Alibaba metadata), which fall under "private addresses are allowed". Also `64:ff9b:1::/48` and `::ffff:0:0:0/96`, which do not route to loopback on Linux | Add the metadata addresses to `BLOCKED` |
| SEC-23 | `server/modules/checkpoints.js:87` | Informational, not run. `GET /checkpoints/diff` with `to=current` runs `git add -A` into a temporary index and writes objects. A GET needs no `X-Ghostdev` header. No ref or file changes | Make it a POST, or accept it |
| SEC-24 | `server/modules/orchestration/briefings.js:73,95,98`, `dispatch.js:40` | Plausible. The branch name of a member's worktree is put into the instruction "git merge <branch>" for the lead. A ref name may hold `;`, `$()`, `|` and backticks, so a member can make the lead's shell run a command if the lead copies the line. Members and leads are the same user, so this is hardening | Print the name only when it matches `^[\w./-]+$`, else the commit id |
| SEC-25 | `telegram/bot.js:690-703` | Note. Notifications with screen excerpts go to every allowed chat, groups included, so group members who are not allowed see them. docs/telegram-bridge.md only promises they cannot run commands | Say so in the document |
| SEC-26 | `docs/SECURITY.md` (preview) | Note. Script on a sibling preview host can set cookies for the parent domain (`Domain=example.com`) and so fixate or overflow cookies of the app or of the SSO. The proxy strips `Domain` from `Set-Cookie` but cannot stop `document.cookie` | Recommend another registrable domain for previews |

## Checked and found sound

**Browser routes and CSRF** (`server/lib/http.js`, `routes.js`, `routes-work.js`)

- Every POST, PUT, DELETE and PATCH needs `X-Ghostdev: 1` unless the route is a hook or agent
  route, and those need a token. `OPTIONS` is answered 403 without CORS headers, so another
  origin cannot send the header. No response carries `Access-Control-*`.
- Every GET route was listed and read: none changes state except `/agent/inbox` (token)
  and SEC-23.
- JSON bodies are size-capped before parsing; errors of unknown type are logged, not returned.

**Agent and hook routes** (`agent-access.js`, `hooks.js`, `modules/orchestration/*`, `modules/checks.js`)

- Tokens are 24 random bytes, compared in constant time, dropped with the tmux session, and
  refused for archived workspaces. They travel through a 0600 file, not through tmux.
- `isLocal` refuses requests with `X-Forwarded-*`; both nginx templates set
  `X-Forwarded-For` on every `/api` location (no location overrides `proxy_set_header`).
- Every agent route takes the project from the token's workspace: tasks, dependencies,
  peers, messages, checks and crew actions cannot name another project.

**Commands and arguments** (`exec.js`, `tmux.js`, `launch.js`, `run-agent.sh`, `git.js`, `worktree.js`, `modules/git/*`, `modules/checks/*`, `modules/automations/*`)

- No shell is used except for the three things that are shell commands by design (project
  setup, checks, the user's status line). Prompts, names and titles reach agents through
  files in a 0700 directory and are never parsed by tmux or a shell.
- tmux: session names are checked, targets use `=name`, a trailing `;` is escaped, text is
  sent with `-l --`, multi-line text goes through a buffer with control characters removed.
- git: refs from requests are refused when they start with `-` or hold whitespace and are
  resolved with `--end-of-options`; branch names go through `check-ref-format`; paths are
  cleaned, confined after resolving symlinks and passed as `:(literal)` after `--`; external
  diff and textconv are off; repository environment variables are removed.
- Text typed into another agent is one line, quoted, with `[ghostdev]` and control characters
  removed, and is refused for shells, dialogs, drafts and exited agents.
- Service secrets are removed from the environment of every child (`cleanEnv`, `childEnv`).

**Files** (`fsapi.js`, `paths.js`, `worktreeinclude.js`, `fetchurl.js`, `modules/pastes.js`, `modules/harness/*`, `modules/checkpoints/*`)

- Paths are checked after resolving symlinks; delete, rename and move act on a link itself;
  writes replace atomically; every write route honours read-only mode.
- User files are never served with an active type: text as `text/plain`, SVG sandboxed,
  everything `nosniff`.
- The SSRF filter checks literals and every resolved address, uses the checked address for
  the connection, and repeats on each redirect. Decimal, hex, short and IPv4-mapped forms of
  loopback and link-local are refused (18 forms tried).
- Harness: traversal, absolute paths, `.git`, and symlinks out of the project or into
  `~/.claude` are refused on read, write, delete and restore. No endpoint returns unmasked
  file text. No prototype pollution through keys.
- Checkpoints: ids are looked up in the workspace's own list; restore does not write through
  a directory replaced by a link; no hook-running git command is used.
- Pastes: type by magic bytes, server-chosen name, size cap, confined directory.

**Preview** (`modules/preview*`)

- The target comes from the path only and is always a loopback port that a process below the
  workspace's tmux panes listens on. Absolute-form targets, `//`, `port@host`, ports 0 and
  65536, CONNECT and encoded slashes get 404; the API port and the preview port are refused.
- Tickets and cookies are HMACs with a per-process key, compared in constant time, scoped to
  workspace and port on every request and websocket. Four concurrent uses of one ticket gave
  one 303 and three 401.
- Cookies, `Authorization`, `X-Forwarded-*` and hop-by-hop headers are removed; `Set-Cookie`
  is prefixed, loses `Domain` and is confined to the preview's path. Malformed framing
  (TE with CL, duplicate CL, obs-fold) gets 400 with nothing sent upstream.

**Frontend** (`web/`)

- No `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `DOMParser`, `srcdoc`,
  `eval` or `new Function` anywhere (grep). All rendering goes through `createElement`,
  `textContent` and `setAttribute` with literal attribute names. There is no markdown renderer.
- Links are limited to `http`, `https` and `mailto` and open with `noopener`. Nothing reads
  `location.hash`, `location.search` or `postMessage`, so a link cannot trigger an action.
- The CSP has no `'unsafe-inline'` or `'unsafe-eval'`; no location overrides `add_header`.
- The service worker never handles `api/` or `tty`, and caches only constant offline assets.

**Deployment** (`install/`, `docker/`, `config/ghostdev-ttyd`, `telegram/bot.js`)

- nginx: auth and allow lists are at server level in the app and preview blocks; only
  `/api/healthz` is open; no `alias`; no dotfiles in the web root.
- ttyd wrapper: only the first `?arg=` is used and must match the session name pattern;
  `gw-` names only attach; the origin check is on; ttyd binds 127.0.0.1.
- Installer: no `eval`; templates through `envsubst` with explicit variable lists; options
  validated before they reach nginx or a URL; env files 0600 root.
- Telegram: fails closed without ids; sender checked for messages and callbacks; edited
  messages ignored; Claude started without a shell; token redacted in logs and replies.

## Dependency risk list

The server, the bot, the CLI and the frontend have **no package dependencies**: there is no
lock file and nothing for `npm audit` to check. What ghostdev does depend on:

| Dependency | Pinned | Integrity | Risk |
|---|---|---|---|
| Node.js (`node:24-trixie-slim`; native: the system's, 20 or newer) | Tag, not digest | Registry | The whole server runs on its `http` parser and `net.BlockList`. Rebuild for Node security releases; consider pinning the image digest |
| ttyd 1.7.7 (static binary from GitHub) | Version | SHA256SUMS from the same release (SEC-18) | Serves the terminal page, including xterm.js, on the app's origin without a script CSP. A replaced asset would own every session |
| Claude Code (apt, `latest` channel) | No | Signed repository, key fingerprint pinned | Behaviour ghostdev relies on (trust dialog before hooks and status line, permission rule matching) can change between versions. SECURITY.md records the version it was verified against |
| tmux, git, nginx, openssl, curl, bash (distribution packages) | No | Distribution | git runs on repository content: keep it patched. A repository's own `.git/config` is trusted, as in any shell |
| `gh` (optional) | No | Distribution or user | Runs with the user's GitHub token |
| api.ipify.org, api.telegram.org, the Proxmox API | n/a | TLS (not verified for Proxmox, documented) | Outbound only |
| Codex, Gemini CLI, opencode, custom agents | No | User | Started with the arguments in `server/lib/agents.js`; not reviewed |

## Not verified

- **The installer fixes as real root.** The tests replace `id` and `runuser` to play root.
  A live `sudo ./install/install.sh` with planted links was not run.
- **ttyd itself**, including the client options it reads from the query string of `/tty/`.
- **Claude Code's side of the contract:** that it shows the trust dialog before running the
  status line wrapper (which then runs a project's own `statusLine` command), and that its
  permission rules refuse chaining and substitution as SECURITY.md states.
- **Browser behaviour** was reasoned about, not driven: no browser ran against the app, so the
  CSRF, framing and cookie conclusions rest on the headers and the Fetch specification.
- **nginx** configurations were read, not loaded; request smuggling between nginx and Node
  was only tested from Node inwards.
- **Races between processes of the same user** (the threat model excludes them).
- **SEC-05 and SEC-10** were run by the delegated reviewer only. SEC-16, SEC-17, SEC-23 and
  SEC-24 were not run at all.
- The agent definitions for Codex, Gemini CLI and opencode, the role texts in
  `server/data/roles.json`, and `docs/` other than SECURITY.md.
