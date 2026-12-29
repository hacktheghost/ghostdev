# ADR 0001: Desktop app for Windows

| | |
|---|---|
| Status | Proposed. Nothing here is built. Section 9 lists what the product owner must decide before work starts |
| Date | 2026-12-28 |
| Scope | A desktop app for Windows, designed so that macOS and Linux builds can follow from the same code |
| Companion | [desktop-plan.md](../desktop-plan.md): phase 1 broken into tasks |

This note was written on Linux, without Windows, Docker or Electron available, by reading the repository. Nothing in it was run on Windows. Section 10 lists every assumption that could not be checked.

## 1. Context

### 1.1 How ghostdev works today

```
browser -> nginx -> /      static UI (web/)
                 -> /tty   ttyd -> tmux session named after the tab
                 -> /api/  ghostdev server (server/)
```

| Part | Where | Platform assumption |
|---|---|---|
| UI | `web/`, plain ES modules, no build step, PWA (`web/sw.js`, `web/manifest.webmanifest`) | Any Chromium. README: Safari and Firefox are not tested |
| API client | `web/js/core/api.js`, `web/js/core/live.js` | **Relative URLs** (`api/...`, `api/events`): the UI must be served from the same origin as the API |
| Terminals | `web/js/terminal/frames.js` | One `<iframe src="tty/?arg=<session>">` per tab. The UI reaches into the frame (`contentWindow.term`, replaces `WebSocket` and `window.open`, adds key handlers), so **the terminal must be same-origin with the UI** |
| Terminal server | `config/ghostdev-ttyd`, ttyd 1.7.7 | bash, tmux; `ttyd -O` compares `Origin` with `Host` |
| Sessions | `server/lib/tmux.js` | tmux is the source of truth: `list-panes`, `capture-pane`, `send-keys`, `paste-buffer`, `new-session`. Persistence across UI and server restarts comes from tmux |
| Agent start | `server/lib/launch.js`, `server/lib/run-agent.sh` | `bash -l run-agent.sh <dir>`, files with mode 0600/0700 |
| Process inspection | `server/lib/procs.js`, `server/lib/stats.js`, `server/modules/preview/ports.js` | `/proc` |
| Exec | `server/lib/exec.js` | Process groups (`process.kill(-pid)`), `PATH` split on `:`, `bash -lic` to read the login `PATH` |
| Hooks | `server/lib/hook-settings.js` | `curl` and POSIX shell quoting in Claude Code hook commands |
| Routing, CSP, static files | `install/nginx-ghostdev.conf.tmpl`, `docker/nginx.conf.tmpl` | nginx |
| Services | `install/install.sh`, `install/*.service.tmpl` | systemd, apt/dnf/pacman |
| State | `~/.ghostdev` (`server/lib/config.js`, `GHOSTDEV_STATE_DIR`) | POSIX paths |
| Authentication | none (`docs/SECURITY.md`) | A reverse proxy with a login, a VPN, or `GHOSTDEV_BASIC_AUTH` |

Three facts shape every option below:

1. **The UI cannot be bundled into the app and pointed at a remote API.** Relative URLs and same-origin terminal frames mean the window has to load the UI from the server it talks to. A desktop shell is therefore a window showing *remote content*, with the security consequences of that.
2. **The web app already expects a shell.** `web/js/core/external.js` routes every outgoing link and download through `window.ghostdevShell = { openExternal(url), download(url, name) }` when it exists, and `web/js/panels/preview.js` checks for it. That object is the natural seam; it only needs to grow.
3. **The backend is Linux end to end.** `createTmux(cfg)` in `server/lib/tmux.js` returns one object (`list`, `capture`, `captureMany`, `captureStyled`, `has`, `newSession`, `typeInto`, `peek`, `kill`, `rename`, `send`) that is the only user of tmux apart from one direct call in `server/modules/preview.js:32`. That is a usable seam for another terminal backend, but ttyd, nginx, bash and `/proc` are separate dependencies with no seam.

### 1.2 What a desktop app adds over the installed PWA

The PWA already gives a standalone window, notifications, an app badge and an offline page. A desktop app is only worth building for what the PWA cannot do:

- Stay in the tray and keep notifying after the window is closed.
- A global shortcut to bring it forward; taskbar overlay and flashing when an agent needs you.
- `ghostdev://` links that open a workspace or session.
- Several server profiles, with separate cookies per server and remembered credentials.
- Keys the browser reserves (`Ctrl+W`, `Ctrl+N`, `Ctrl+T`) reach the terminal.
- Later: start and manage a local backend, which a web page cannot do at all.

### 1.3 Requirements and constraints

Stated in the task:

- Windows first, macOS and Linux not ruled out.
- Phase 1 must be useful on its own.
- Server and web keep their properties: no dependencies in `server/`, no build step in `web/`.

Not written down anywhere, assumed here:

- **One user per installation.** The person who installs the app administers the server. No fleet management, no group policy.
- **One maintainer.** Whatever is chosen must be maintainable by one person, including shipping security updates of the runtime.
- **The server is not on the desktop machine** in the first phase (homelab or VPS over VPN, or behind a proxy with SSO).
- **Volume is small.** One window, up to 12 live terminal frames (`MAX_LIVE_TERMINALS`), one event stream, a handful of server profiles.
- **Failure modes to handle:** server unreachable at start or later; laptop sleep and resume; SSO session expiry while the app is open (the API then answers with an HTML login page, which `api.js` reports as a bad response); a second copy of the app being started; a server older or newer than the app.
- **Version skew.** The web UI is served by the server, so UI and server always match. The app must work with a UI that does not know it, and the UI with an app that lacks newer bridge methods. Both sides feature-detect; no version negotiation.
- **Migration.** None: there is no desktop app today. Browser use stays supported unchanged.

## 2. Decision 1: the shell

### Options

| | Electron | Tauri 2 | WebView2 host in .NET | Improve the PWA only |
|---|---|---|---|---|
| Engine on Windows | Bundled Chromium | System WebView2 (Chromium) | System WebView2 | User's browser |
| Engine on macOS / Linux | Bundled Chromium | WKWebView / WebKitGTK | none | User's browser |
| Installer size (approx.) | 80–100 MB | 5–10 MB | 1–5 MB | 0 |
| Languages added to the repo | JavaScript only | Rust | C# | none |
| Tray, global shortcut, deep links, single instance | Built in | Plugins | Hand written | No tray, no global shortcut; protocol handlers limited |
| Native notifications from the page's own `Notification` | Works without changes (assumed, section 10) | Needs the plugin and a bridge; WebView2 behaviour for remote pages unverified | Hand written | Works |
| Auto-update | `electron-updater`, NSIS, GitHub Releases | Updater plugin, own signature key mandatory | Hand written or MSIX | n/a |
| IPC to remote content | Preload + `contextBridge`, checked per sender frame | Capabilities with remote URL patterns; whether they can be set at run time for a user-typed server is unverified | Hand written | n/a |
| Runtime security updates | **Ours to ship** with every Chromium fix | Microsoft updates WebView2 | Microsoft | Browser vendor |
| Can host a Node backend later (decision 2, option c) | Yes, Node is inside | Needs a bundled Node sidecar (40–80 MB) | Needs Node installed or bundled | No |

### Recommendation: Electron

- The UI is tested on Chromium only. Electron gives the same engine on all three systems. Tauri would put the app on WKWebView and WebKitGTK the day macOS or Linux is wanted, engines the README says are untested, and the terminal frame code (`frames.js`, `patches.js`) is the most engine-sensitive code in the project.
- The repository is JavaScript and nothing else. A Rust toolchain for a tray icon and a bridge of five functions is a second language to maintain for one person.
- If a native Windows backend is ever built, it is the existing Node server plus a PTY library. Electron already carries Node; with Tauri the size advantage disappears the moment Node is bundled.
- The seam already in the code (`window.ghostdevShell`) maps directly onto a preload script.

### What Electron costs

- 80–100 MB download and roughly 150–300 MB of memory, for an app that is mostly one web page.
- **A standing duty to release when Chromium has a security fix.** The window renders content from a server and from whatever identity provider the user signs in to. An app left on an old Electron is an old browser. If the owner cannot commit to a release every one to two months, choose Tauri (the system updates the engine) or stay with the PWA.
- A `desktop/` package with development dependencies (`electron`, `electron-builder`) and one runtime dependency (`electron-updater`), with a lockfile. `server/` and `web/` stay as they are.

### Rejected

- **Tauri 2.** Serious alternative, and the right one if size or the update duty weighs more than engine parity. Rejected for the three reasons above. Revisit if macOS and Linux are dropped for good: on Windows alone WebView2 is Chromium and the main objection goes away.
- **WebView2 host in .NET.** Smallest, but Windows-only by construction and a third language.
- **PWA only.** Cheapest, and honest to consider: it covers notifications and the badge today. It cannot do the tray, global shortcut, profiles or a local backend. It remains the fallback if the owner does not accept Electron's maintenance cost.

## 3. Decision 2: where the backend runs on Windows

### Options

**(a) Remote client.** The app connects to a ghostdev server running on Linux elsewhere.

- Changes to existing code: none in `server/`; about 30 lines in `web/` (section 2 of the plan).
- The app is useful the day it ships to anyone who already runs ghostdev.
- Useless to someone with only a Windows machine.

**(b) Backend inside WSL2, managed by the app.** The app finds a WSL distribution, runs `install/install.sh` in it, starts it and connects to `http://localhost:7680`.

- The backend runs unchanged: WSL2 is Linux with systemd (when enabled in `/etc/wsl.conf`), apt, tmux and `/proc`.
- From the app's side this is option (a) with a profile whose server happens to be local, plus a manager that calls `wsl.exe`. `localhost` is a secure context, so notifications and the clipboard work without TLS.
- Projects live in the Linux file system. Windows-side tools (Visual Studio, Windows builds of compilers) are out of reach of the agents, and working under `/mnt/c` is slow.
- Costs: WSL must be installed (virtualisation, admin rights once); the WSL virtual machine may stop when idle; `install.sh` needs root inside the distribution; `localhost` forwarding depends on the WSL networking mode.
- **Security is worse than on a single-user Linux host:** the port on `localhost` is reachable by every process of every Windows user, and the server has no authentication (`docs/SECURITY.md`, "Any local process can call the browser routes"). Managed installs should always set `GHOSTDEV_BASIC_AUTH` with a generated password that the app stores.

**(c) Native Windows backend.** No tmux, ttyd, nginx or bash; ConPTY through `node-pty`.

What would have to be replaced or abstracted:

| Today | Needed on Windows |
|---|---|
| tmux as session store (`server/lib/tmux.js`) | A session host process that owns the PTYs and **outlives both the UI and the server** (today a server restart leaves agents running; `KillMode=process` exists for that reason). It must keep a screen model per session (for `capture-pane`, which `server/lib/detect.js` classifies) and implement paste, key sending, rename and copy-mode checks |
| ttyd (`config/ghostdev-ttyd`) | A websocket endpoint and a terminal page that exposes `window.term` and speaks what `frames.js` expects (it inspects ttyd's message type `0x32` and rewrites its `?arg=`) |
| nginx | Static files, `/api`, `/tty`, the CSP and the origin check served by Node |
| `run-agent.sh`, `bash -l`, `bash -lic` | A PowerShell or Node launcher; a different way to learn the user's `PATH` |
| `/proc` in `procs.js`, `stats.js`, `preview/ports.js` | Windows process and socket APIs |
| `process.kill(-pid)`, `PATH` split on `:`, modes 0600/0700, symlink checks in `paths.js`/`fsapi.js` | Job objects, `;`, ACLs, Windows path rules |
| `curl` + POSIX quoting in hook commands | Windows quoting, `curl.exe` |
| `install.sh`, systemd units | A Windows service or a per-user background process |
| Server tests need tmux and git | A second test matrix |

This is a port of most of the backend plus a rewrite of what tmux and ttyd do, and it adds native dependencies to a server whose stated property is having none. The interface is there to start from (the object returned by `createTmux`), but the estimate is months, not weeks, and every later server feature would have to be built and tested twice.

### Recommendation: (a) now, (b) next, (c) only after a spike says it is worth it

| Phase | Delivers | Depends on |
|---|---|---|
| 1 | Remote client for Windows: profiles, sign-in, tray, notifications, overlay, shortcut, deep links, installer, update | Decisions D1–D8 |
| 2 | Signed builds on a stable update channel; macOS and Linux builds of the same client | D3, D9; an Apple developer account for macOS |
| 3 | "Local (WSL)" profile: detect, install, start, stop, health | Phase 1; a Windows machine for testing; D11 |
| 4 | Native Windows backend | A time-boxed spike first (session host with `node-pty` and a headless terminal model, one agent, persistence across server restart). Go or no-go is the owner's call |

Phase 1 is useful by itself to every current user. Phase 3 reuses all of phase 1 and changes almost no server code. Phase 4 is the only one that restructures the server, so it is last and gated.

### Rejected ordering

**Native backend first**, to make ghostdev a "real Windows app" from day one. Rejected: it delays anything usable by months, doubles the test surface while v3 features are still landing (crews, checks, checkpoints are "API only for now"), and the people who run agents on Windows mostly have WSL already because the agents themselves work best there.

## 4. Decision 3: security of the connection

The threat model, in order of weight:

1. **The remote content is powerful and partly untrusted.** The UI comes from the user's own server, but it renders agent output, file names, diffs and commit messages. An XSS in the web app must not become code execution on the desktop.
2. **The window visits third-party origins**: the identity provider during sign-in.
3. **Stored credentials** on the Windows machine.
4. **Links from outside** (`ghostdev://`) are attacker-controlled input.

### 4.1 Authentication against the server

The app adds no authentication scheme. It uses whatever protects the server today:

| Server protection | What the app does |
|---|---|
| Reverse proxy with SSO (forward auth) | The sign-in pages load in the main window. Cookies persist in a storage partition that belongs to the profile |
| Basic auth (proxy or `GHOSTDEV_BASIC_AUTH`) | Electron's `login` event opens a small prompt; "remember" stores the password encrypted |
| VPN or `localhost` only | Nothing to do |
| Client certificates | Windows certificate store through Electron's `select-client-certificate`; not in phase 1 |

Known weak point: **some identity providers refuse embedded browsers** (Google sign-in does), and passkeys or security keys may not work inside Electron on Windows (unverified). Signing in through the system browser is not a way out, because the cookie would land in the wrong browser. The real fix is a pairing token issued by the server, which means ghostdev gaining authentication of its own. That is a product decision (D6), not part of phase 1.

### 4.2 Transport

- `https://` to any host; certificate errors are **never** bypassed. A private CA has to be trusted in Windows.
- `http://` to loopback always.
- `http://` to private and VPN ranges (RFC 1918, 100.64.0.0/10, link-local, `fd00::/8`): recommended allowed with a permanent "not encrypted" mark in the title bar, because `docs/SECURITY.md` lists a VPN as the first recommended way to reach ghostdev. Over plain HTTP the page is not a secure context, so notifications and `navigator.clipboard` do not work, the same as in a browser today. Owner's decision (D5).
- `http://` to public addresses: refused.

### 4.3 Isolation of web content

- Two windows with two different preload scripts. The **connect window** shows local files only and can manage profiles. The **main window** shows remote content and gets only `window.ghostdevShell`. The remote page never has a channel to the profile store.
- Main window: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `nodeIntegrationInSubFrames: false`, `webviewTag: false`, `webSecurity: true`. The preload runs in the top frame only; terminal frames get nothing.
- **Every IPC message is checked in the main process**: the sender must be the top frame of the main window and its origin must equal the active profile's origin. The bridge object exists on a sign-in page too, but every call from there is refused.
- One storage partition per profile (`persist:server-<id>`), so cookies of one server are never sent to another. Removing a profile clears its partition.
- Navigation: sub-frames may only load the profile's origin. The top frame may load the profile's origin, and other `https` origins only after the user has approved that origin once for that profile (stored as `authOrigins`). New windows are always denied; `http`, `https` and `mailto` targets are handed to the system browser.
- Permissions: `notifications`, `clipboard-read` and `clipboard-sanitized-write` for the profile's origin; everything else denied for everyone.
- Downloads only from the profile's origin, always through a save dialog.
- Electron fuses: `RunAsNode` off, `NODE_OPTIONS` and `--inspect` off, load only from the packed archive, archive integrity on.

### 4.4 Content Security Policy

- Remote UI: the server's own CSP (`default-src 'self'`, in the nginx templates) applies unchanged. The preload is not subject to it. The app does not weaken or inject headers.
- Local pages (connect, basic auth prompt): `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'`, no inline script, no remote resource.

### 4.5 What the renderer must never get

- Node, `require`, the file system, `child_process`, the environment.
- A generic `ipcRenderer` or `invoke(channel, ...)`. The bridge exposes named functions only.
- The profile list, other profiles' URLs, stored passwords, the update feed, settings.
- `openExternal` for anything but `http`, `https` and `mailto` (no `file:`, no custom schemes, no UNC paths).
- A way to choose where a download is saved, or to open a downloaded file.
- A way to add or change a server. In particular **a `ghostdev://` link can only select a profile that already exists**; it can never introduce a new server URL.

### 4.6 Stored credentials

- SSO cookies: Chromium's cookie store inside the profile's partition, under the Windows user's profile directory.
- Basic auth passwords: `safeStorage` (DPAPI, bound to the Windows user), written into the profile file as ciphertext. No native keychain module.
- Limit, stated plainly: this protects against other Windows users and against copying the files to another machine. It does not protect against malware running as the same user. Neither does a browser.

## 5. Decision 4: packaging and delivery

| | NSIS | MSI | MSIX |
|---|---|---|---|
| Install without admin | Yes (per user) | Usually no | Yes |
| Auto-update | `electron-updater`, differential | Not supported by `electron-updater`; needs own mechanism | Through the Store or App Installer |
| Signing needed to install | No (SmartScreen warns) | No (warns) | **Yes**, always |
| Fit | Individual users | Managed fleets | Microsoft Store |

**Recommendation:** NSIS, per-user, x64, built by `electron-builder`; updates through `electron-updater` from GitHub Releases; a portable `.zip` beside it. MSI and MSIX only if a fleet or the Store becomes a goal (D9).

**Code signing** is the part that costs money and identity, and the owner must choose (D3):

| Option | Effect | Cost and conditions (to be confirmed, section 10) |
|---|---|---|
| Unsigned | SmartScreen shows "Windows protected your PC" on every install; the updater cannot check the publisher | Free. Acceptable for a preview used by the owner |
| Azure Trusted Signing | Signed by a Microsoft-run CA from CI, no hardware token | About 10 USD a month; identity validation; availability depends on country and on being an organisation or an individual |
| OV or EV certificate | Signed; keys must live on a hardware token or cloud HSM, which complicates CI | A few hundred USD a year |
| SignPath Foundation | Free signing for open-source projects that qualify | Application and their build rules |

**Auto-update policy (D4).** Recommended: the updater is on from the first build, checks at start and every six hours, downloads in the background and installs on quit, and only ever takes releases from this repository. While builds are unsigned the only protection is TLS to GitHub plus the SHA-512 in the release metadata, which means whoever controls the GitHub repository controls every installed desktop. Signing in CI does not remove that risk; branch protection and a protected release environment reduce it.

**CI.** The repository has no CI today. A new workflow builds on `windows-latest`.

| Can be checked on Linux | Needs Windows |
|---|---|
| Unit tests of the pure modules (URL policy, profile store, deep-link parsing, IPC validation) with `node --test`, without Electron installed | The NSIS installer installs, starts and uninstalls |
| The app running under Electron for Linux against a real ghostdev server (same Chromium, same main-process code), manually or with Playwright under xvfb | Toast notifications and their click action; the AppUserModelID |
| The `web/` changes, in a browser, with a stubbed `window.ghostdevShell` | Tray, taskbar overlay, flashing, global shortcut |
| That `server/` tests still pass | `ghostdev://` registration and the second-instance hand-over |
| | SmartScreen behaviour, signature, update from version N to N+1 |
| | DPAPI storage, start at login |

Cross-building the Windows installer from Linux (through Wine) is possible in principle and deliberately not relied on.

## 6. Consequences

- A new top-level `desktop/` directory with its own `package.json`, lockfile and tests; the first part of the repository with third-party dependencies and a release pipeline.
- `web/` gains a few feature-detected calls to `window.ghostdevShell` and one small module; a browser without the shell behaves exactly as before.
- `server/` does not change in phase 1.
- `window.ghostdevShell` becomes a public interface between two separately released things. It is versioned and only ever grows.
- Previews (`web/js/panels/preview.js`) open in the system browser, as that file already intends. The user signs in there separately, because cookies are not shared with the app.
- The README sentence "There is no desktop app" and `docs/SECURITY.md` need new text once phase 1 ships (a section on the desktop app's trust model).
- The app identifier, product name, publisher name and URL scheme become fixed the day the first installer is published (D7).
- Someone has to release when Electron does.

## 7. Phases and acceptance criteria

"Windows" below means a real Windows 10 22H2 or Windows 11 machine, not CI alone.

### Phase 0: spike on Windows (one to two days, before committing to phase 1)

Checks the assumptions of section 10 that could sink the design.

- [ ] An unpackaged Electron window loading an existing ghostdev server over HTTPS shows the UI, and a terminal connects and accepts typing and paste.
- [ ] The same through the owner's actual sign-in (SSO or basic auth), and again after restarting the app without signing in again.
- [ ] A page `Notification` produces a Windows toast, and clicking it reaches the page.
- [ ] `Alt` shortcuts of the web app work and do not open a menu bar.

If the sign-in check fails, stop and decide D6 first.

### Phase 1: remote client for Windows

- [ ] Installing the NSIS build needs no admin rights and creates a Start menu entry; uninstalling removes the program and asks whether to keep settings.
- [ ] First start shows the connect window. Entering the address of a ghostdev 3.x server and confirming opens the UI. A wrong address, an unreachable host, a TLS error and a host that is not ghostdev each give a different, specific message.
- [ ] Two profiles can exist; signing in to one does not sign in to the other; removing one deletes its cookies.
- [ ] After sign-in and an app restart the UI opens without signing in again (while the server-side session is valid).
- [ ] With the server stopped, the app shows the connect window with "cannot reach" and a retry, and reconnects when the server is back.
- [ ] After sleep and resume the UI becomes live again without a manual reload (`data-live="events"` on `<html>` within one minute).
- [ ] When an agent asks for permission while the window is hidden: a toast appears, the taskbar icon has an overlay and the tray tooltip gives the count. Clicking the toast shows the window on that session.
- [ ] Closing the window with "keep in tray" on leaves the app running; "Quit" in the tray ends it. Starting it a second time focuses the first.
- [ ] `ghostdev://open?server=<profile>&session=<name>` from the Run dialog brings the app forward on that session; a link naming an unknown server or a malformed name does nothing but show a message.
- [ ] From the UI: an external link opens in the default browser; a file download opens a save dialog.
- [ ] In the main window's developer console, `typeof require`, `typeof process` and `window.ghostdevConnect` are `undefined`, and `Object.keys(window.ghostdevShell)` lists exactly the documented names.
- [ ] A page of another origin loaded in the main window (test fixture) gets every `ghostdevShell` call refused.
- [ ] `cd desktop && npm test` passes on Linux and on `windows-latest`; `cd server && npm test` still passes; the web UI in a plain browser is unchanged.
- [ ] CI produces the installer as an artefact for every tag `desktop-v*`.
- [ ] An installed version N updates itself to N+1 published as a GitHub release.

### Phase 2: signed releases, macOS and Linux

- [ ] The Windows installer and the installed executable carry a valid signature from the chosen publisher; the updater refuses an update signed by anyone else.
- [ ] macOS build signed and notarised; Linux AppImage or deb. The phase 1 checklist passes on each, with the platform's own tray and notification behaviour.

### Phase 3: local backend in WSL2

- [ ] On a machine with WSL2 and an Ubuntu distribution, "Add local server" installs ghostdev inside it and opens the UI at `http://localhost:<port>` without the user opening a terminal.
- [ ] The managed install has basic auth with a generated password, stored by the app; another Windows user on the machine cannot use the port without it.
- [ ] Sessions survive closing the app. Whether they survive `wsl --shutdown` is documented, not promised.
- [ ] Without WSL the app explains what is missing and links to Microsoft's instructions; it never enables Windows features itself.

### Phase 4: native Windows backend

No criteria yet. They are written after the spike, if the owner decides to go on.

## 8. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| The owner's sign-in does not work in an embedded browser (Google-backed SSO, passkeys) | Medium | Phase 1 unusable for that setup | Phase 0 checks it first; D6 (pairing token) is the real fix |
| Electron falls behind on security updates | Medium, grows with time | A browser with known holes that renders agent output | Release cadence agreed up front; dependency update automation; otherwise choose Tauri or the PWA |
| XSS in the web UI reaches the desktop | Low | Limited by design to the bridge: open a URL in the browser, start a download from the same origin, set a badge | Sandbox, top-frame and origin checks, no generic IPC, section 4.5 |
| Unsigned builds: SmartScreen frightens users; update channel trusted only through GitHub | Certain while unsigned | Adoption; supply chain | D3; keep "preview" label until signed |
| `ttyd` origin check or the frame patches behave differently in Electron | Low (same engine) | Terminals do not connect | Phase 0 |
| Windows toasts need a packaged app with the right AppUserModelID | Medium | Notifications silent in development builds | Test with the installed build; documented in the plan |
| WSL2 idle shutdown, networking modes, systemd off (phase 3) | High | Local backend unreliable | Phase 3 starts with its own spike; keep-alive process owned by the app |
| The bridge becomes a compatibility burden | Low | Old apps against new servers | Feature detection on both sides; methods are only added |
| Scope creep into a native backend | Medium | Months of work, two backends to maintain | Phase 4 is gated behind a spike and an explicit decision |
| A `ghostdev://` link is used to steer the app | Low | Opens a workspace the user did not intend | Links only select existing profiles and validated names; nothing is executed or typed |

## 9. Decisions for the product owner

Marked **costly to reverse** where changing course later means re-doing work or breaking installed copies.

| # | Decision | Recommendation | Costly to reverse |
|---|---|---|---|
| D1 | Shell: Electron, Tauri, or stay with the PWA | Electron, if a release every one to two months is acceptable | **Yes** |
| D2 | First goal: client for an existing server, or a self-contained Windows product | Client first | **Yes** (decides phase order) |
| D3 | Code signing: none, Azure Trusted Signing, OV/EV certificate, SignPath; and under whose name | Unsigned preview now; Azure Trusted Signing or SignPath before announcing | Publisher name: **yes** |
| D4 | Auto-update on while unsigned? Which channel? | On, from GitHub Releases of this repository, with branch protection | No |
| D5 | Allow plain HTTP to private and VPN addresses? | Yes, with a permanent warning; never to public addresses | No |
| D6 | Should ghostdev get authentication of its own (pairing token for apps)? | Not in phase 1; decide after phase 0 shows whether embedded sign-in works | **Yes** (server security model) |
| D7 | Identity: app id `dev.ghostdev.desktop`, name "ghostdev", scheme `ghostdev://`, install per user | As listed | **Yes**, once published |
| D8 | Defaults: closing keeps the app in the tray; start at login; global shortcut | Tray: on, with a one-time notice. Start at login: off. Shortcut: none until the user sets one (`Ctrl+Alt+letter` collides with AltGr on many keyboards) | No |
| D9 | Distribution: GitHub Releases only, or also winget, or the Microsoft Store | GitHub Releases, winget after signing | No |
| D10 | Supported Windows: 10 22H2 and 11, x64 only, or arm64 too | x64 only at first | No |
| D11 | After phase 1: WSL2-managed backend, or the native backend spike | WSL2 | **Yes** if native is chosen |
| D12 | Telemetry and crash reports | None | No |
| D13 | Who releases, and how often, when Electron publishes security fixes | Owner; within two weeks of a Chromium security release | n/a |

## 10. Assumptions that were not verified

Nothing was run on Windows or in Electron. In particular:

1. That the ghostdev UI, the terminal frames and `ttyd -O` work unchanged in an Electron window. Expected, since it is Chromium loading the same origin, but not seen.
2. That a page-created `Notification` becomes a Windows toast in Electron, that it needs an installed build with a matching AppUserModelID, and that its `onclick` reaches the page while the window is hidden.
3. That SSO sign-in (Authentik, Authelia, oauth2-proxy, Cloudflare Access) completes inside Electron and that its cookies persist in a `persist:` partition. That WebAuthn and passkeys do or do not work there.
4. That Electron on Windows honours root certificates added to the Windows trust store.
5. That Electron encrypts its cookie store on Windows, and the exact protection `safeStorage` gives.
6. That `process.platform` and `contextBridge` are all a sandboxed preload needs here.
7. Tauri 2 details in the comparison table: run-time capabilities for user-supplied remote URLs, notification behaviour of WebView2 for remote pages, initialisation scripts in sub-frames.
8. Sizes and memory figures: orders of magnitude from general knowledge, not measured.
9. Code-signing facts: prices, the hardware-key requirement for OV certificates, country and entity limits of Azure Trusted Signing, SignPath's conditions, and how SmartScreen currently treats EV-signed files. All of these change; check them on the day of deciding.
10. `electron-updater` behaviour with unsigned NSIS builds, and that archive-integrity fuses are supported on Windows in the Electron version chosen.
11. WSL2: systemd availability, `localhost` forwarding in each networking mode, idle shutdown, whether `install/install.sh` runs there unchanged.
12. Current version numbers of Electron, electron-builder and Tauri. None is pinned in this note on purpose; pin them when the work starts.
13. That the server's `/api/healthz` is reachable without credentials behind the owner's proxy. It is exempt from the built-in basic auth (`install/nginx-ghostdev.conf.tmpl`), but an outer proxy may protect it; the design treats "not JSON" as "sign-in needed" for that reason.
14. The effort estimate for a native backend ("months") is a judgement from reading the code, not from a prototype.
