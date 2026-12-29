# Desktop app, phase 1: implementation plan

Phase 1 of [ADR 0001](adr/0001-desktop-app.md): an Electron app for Windows that connects to an existing ghostdev server. Read the ADR first for the reasons; this file says what to build.

It assumes the owner accepted the ADR's recommendations (D1 Electron, D2 client first, D5 HTTP to private addresses with a warning, D7 identity, D8 defaults). If one was decided differently, the affected task says so.

Nothing here has been built or run. Electron API names are from memory of the documentation; check each against the version you pin (section 7).

## 1. Layout

All new files. `server/` is not touched. `web/` changes are in section 4.

```
desktop/
  package.json            name "ghostdev-desktop", private, main "src/main.js"
  package-lock.json       committed; CI uses npm ci
  .gitignore              dist/, node_modules/
  electron-builder.yml
  assets/
    icon.ico  icon.png  tray.png  tray-attention.png
    overlay-perms.png  overlay-error.png  overlay-done.png      16x16
  src/
    main.js               start-up order, single instance, wiring
    ids.js                APP_ID, SCHEME, IPC channel names
    url-policy.js         pure: server URLs, navigation and external-link rules
    profiles.js           pure + fs: profile and settings store
    deeplink.js           pure: parse ghostdev:// links
    ipc-guard.js          pure: is this sender allowed to call the bridge
    probe.js              GET <origin>/api/healthz and classify the answer
    main-window.js        the remote window and its session rules
    connect-window.js     the local window
    auth.js               basic auth prompt, safeStorage, auth-origin approval
    attention.js          overlay icon, flash, tray state
    tray.js               tray icon and menu
    shortcuts.js          global shortcut, in-window reload keys
    updater.js            electron-updater wiring
    preload.js            main window: exposes window.ghostdevShell
    connect-preload.js    connect window: exposes window.ghostdevConnect
    ui/
      connect.html  connect.js  connect.css
      login.html    login.js                    basic auth prompt
  test/
    url-policy.test.js  profiles.test.js  deeplink.test.js  ipc-guard.test.js  probe.test.js
.github/workflows/desktop.yml
docs/desktop.md           user documentation (task T9)
```

Rule for testability: `url-policy.js`, `profiles.js`, `deeplink.js`, `ipc-guard.js` and the classifying half of `probe.js` **must not `require('electron')`**. They take what they need as arguments, so `node --test` runs them on Linux with no dependency installed.

`desktop/` is not copied by the `Dockerfile` (it copies named directories) and `node_modules/` is already in the root `.gitignore`; neither file needs a change.

## 2. Constants (`src/ids.js`)

```js
APP_ID  = 'dev.ghostdev.desktop'   // also electron-builder appId and the AppUserModelID
SCHEME  = 'ghostdev'
MIN_SERVER = '3.0.0'
CH = {                             // IPC channels; no others exist
  openExternal: 'shell:open-external',   // renderer -> main, send
  download:     'shell:download',        // renderer -> main, send
  attention:    'shell:attention',       // renderer -> main, send
  focus:        'shell:focus',           // renderer -> main, send
  open:         'shell:open',            // main -> renderer
  connect:      'connect:call'           // connect window -> main, invoke
}
```

`APP_ID` and `SCHEME` cannot change after the first public installer (ADR D7).

## 3. Interfaces

### 3.1 `window.ghostdevShell` (main window, remote content)

The contract between the app and `web/`. Version 1. Methods are only ever added; callers feature-detect each one.

```ts
interface GhostdevShell {
  readonly version: 1;
  readonly platform: 'win32' | 'darwin' | 'linux';

  // Already used by web/js/core/external.js and web/js/panels/preview.js.
  openExternal(url: string): void;
  download(url: string, name?: string): void;

  // New in this phase.
  setAttention(state: { count: number; level: '' | 'perms' | 'error' | 'done' }): void;
  focus(): void;                                   // show, restore and focus the window
  onOpen(handler: (target: OpenTarget) => void): () => void;   // returns unsubscribe
}
type OpenTarget = { workspace?: string; session?: string };
```

Behaviour:

- Every method is fire-and-forget. None returns data from the main process, none throws; an invalid or refused call is dropped and logged in the main process.
- `openExternal`: accepted only for `http:`, `https:` and `mailto:` URLs up to 4096 characters; opened with the system handler.
- `download`: accepted only when `new URL(url).origin` equals the profile origin. The main process starts the download; the user picks the place in a save dialog. `name` is a suggestion for that dialog, reduced to its base name.
- `setAttention`: `count` an integer 0–999 (clamped), `level` one of the four strings.
- `onOpen`: the handler gets only the two string fields, already validated by the main process (section 3.5). If the page registers after a link arrived, the main process delivers the pending target once (it keeps the last one for 30 seconds).
- The preload exposes exactly these names with `contextBridge.exposeInMainWorld` and wraps `ipcRenderer` so that no `event` object or channel name reaches the page.

**Enforcement is in the main process, not the preload** (`ipc-guard.js`):

```js
// frame: { isMainFrame: boolean, origin: string, webContentsId: number }
// ctx:   { mainWebContentsId: number, profileOrigin: string | null }
allowed(frame, ctx) -> boolean
//  true only if frame.webContentsId === ctx.mainWebContentsId
//            && frame.isMainFrame && ctx.profileOrigin !== null
//            && frame.origin === ctx.profileOrigin
```

Each `ipcMain.on` handler builds `frame` from `event.senderFrame` and returns early when `allowed` is false. A sign-in page has the bridge object but cannot use it.

### 3.2 `window.ghostdevConnect` (connect window, local files only)

```ts
interface GhostdevConnect {
  call(method: 'state'): Promise<ConnectState>;
  call(method: 'probe', url: string): Promise<ProbeResult>;
  call(method: 'saveProfile', p: { id?: string; name: string; url: string }): Promise<Profile>;
  call(method: 'removeProfile', id: string): Promise<void>;
  call(method: 'connect', id: string): Promise<void>;
  call(method: 'setSettings', patch: Partial<Settings>): Promise<Settings>;
  call(method: 'checkForUpdate'): Promise<void>;
}
type ConnectState = {
  profiles: PublicProfile[]; active: string | null; settings: Settings;
  appVersion: string; update: { state: 'idle' | 'checking' | 'downloading' | 'ready' | 'error'; version?: string };
  problem: null | { profile: string; kind: ProbeResult['kind']; detail: string };  // why this window is showing
};
type PublicProfile = { id: string; name: string; url: string; insecure: boolean; hasPassword: boolean; lastUsedAt: number };
```

The handler for `connect:call` checks that the sender is the connect window's own `webContents` and that its URL is the app's `connect.html`, then dispatches on a fixed table of method names. Errors reject with `{ code, message }`; codes are those of sections 3.3 and 3.4. Stored secrets never appear in `ConnectState`.

### 3.3 `url-policy.js`

```js
// Normalise what the user typed into a server origin.
parseServerUrl(input: string) ->
  { ok: true, origin: string, url: string /* origin + '/' */, insecure: boolean }
| { ok: false, code: 'url.invalid' | 'url.scheme' | 'url.credentials' | 'url.path' | 'url.publicHttp' }
```

- No scheme typed: assume `https://`.
- Only `http:` and `https:`. User name or password in the URL: `url.credentials`.
- A path other than `/`, a query or a fragment: `url.path` (`docs/reverse-proxy.md` requires the app at the root of its host).
- `https:` any host: `insecure: false`.
- `http:` with host `localhost`, `127.0.0.0/8` or `[::1]`: `insecure: false`.
- `http:` with a literal address in `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `169.254/16`, `fc00::/7`, `fe80::/10`: `insecure: true`.
- `http:` with any other host, **including every DNS name other than `localhost`**: `url.publicHttp`. Names are not resolved to decide; a name over plain HTTP is refused. (If D5 was decided "no", the previous bullet returns `url.publicHttp` too.)

```js
// What to do with a navigation of the main window.
classifyNavigation({ url, isMainFrame, profileOrigin, authOrigins: string[] }) ->
  'allow' | 'ask' | 'deny'
```

- Same origin as the profile: `allow`.
- Sub-frame, any other origin: `deny`.
- Top frame, `https:`, origin in `authOrigins`: `allow`; not in it: `ask`.
- Everything else (`http:` to another origin, `file:`, `data:`, `javascript:`, custom schemes): `deny`. `about:blank` in a sub-frame: `allow`.

```js
isExternalOpenable(url: string) -> boolean     // http, https, mailto; length <= 4096
```

### 3.4 `profiles.js`

File: `<userData>/profiles.json`, written atomically (temporary file, then rename), read once at start.

```json
{
  "version": 1,
  "active": "p3k9x2ab",
  "profiles": [{
    "id": "p3k9x2ab",
    "name": "devbox",
    "url": "https://term.example.com/",
    "insecure": false,
    "authOrigins": ["https://auth.example.com"],
    "basicAuth": { "user": "ghost", "secret": "<base64 of safeStorage ciphertext>" },
    "addedAt": 1798400000000,
    "lastUsedAt": 1798400000000
  }],
  "settings": { "closeToTray": true, "trayNoticeShown": false, "startAtLogin": false, "globalShortcut": "" }
}
```

```js
createProfiles({ file, readFile, writeFile, rename, now, randomId }) -> {
  load(): Promise<void>,              // missing file -> empty store; unreadable JSON -> keep it as
                                      // profiles.json.broken-<ts> and start empty
  list(): Profile[], get(id), active(): Profile | null,
  save({ id?, name, url }): Profile,  // validates with parseServerUrl; throws { code }
  remove(id): void,
  setActive(id): void, touch(id): void,
  addAuthOrigin(id, origin): void,    // https origins only, at most 8 per profile
  setBasicAuth(id, { user, secret } | null): void,
  settings(): Settings, setSettings(patch): Settings,
  partition(id): string               // 'persist:server-' + id
}
```

- `id`: `p` + 8 characters `[a-z0-9]`. `name`: 1–40 characters, trimmed; defaults to the host name.
- Limits: 20 profiles (`profile.tooMany`); two profiles may not share an origin (`profile.duplicate`).
- Changing a profile's `url` to another origin clears its `authOrigins` and `basicAuth`, and the caller clears the partition's storage: credentials never follow a profile to a new origin.
- `settings.globalShortcut` is an Electron accelerator string or `""`.
- State ownership: the main process owns this file. The connect window sees it through `ghostdevConnect`; the main window never does.

### 3.5 `deeplink.js`

```
ghostdev://open?server=<profile id or name>&workspace=<id>&session=<name>
```

```js
parseDeepLink(raw: string) ->
  { ok: true, server: string | null, target: { workspace?: string, session?: string } }
| { ok: false, code: 'link.invalid' }
```

- Scheme `ghostdev:`, host `open`, nothing else. Unknown parameters are ignored. Total length at most 512.
- `workspace` must match `^[a-z0-9]{8}$` (ids from `newId()` in `server/lib/util.js`), `session` must match `^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$` (`SESS_RE` in `server/lib/tmux.js`). A parameter that does not match makes the whole link invalid.
- `server` is matched against existing profiles by id, then by name without regard to case. No match: the app shows the connect window with "unknown server" and does nothing else. A link never creates or edits a profile and never carries a URL.
- No `server`: the active profile.

### 3.6 `probe.js`

```js
probe(origin, { fetch, timeoutMs = 8000 }) -> Promise<ProbeResult>
type ProbeResult =
  | { kind: 'ghostdev', version: string }        // 200, JSON { ok: true, version }
  | { kind: 'old', version: string }             // as above, version < MIN_SERVER
  | { kind: 'login' }                            // 401, 403, a redirect, or 200 that is not that JSON
  | { kind: 'tls', detail: string }              // certificate error
  | { kind: 'unreachable', detail: string }      // DNS, refused, timeout
  | { kind: 'notGhostdev' }                      // 404 or 5xx on /api/healthz
```

Request: `GET <origin>/api/healthz`, `redirect: 'manual'`, no credentials, made in the main process with the profile's session (`session.fetch`, or `net.fetch` with that session), so the profile's proxy and certificate settings apply. `login` is not a failure: the connect window says "this server asks you to sign in" and proceeds to load it. `fetch` is injected so the classification is unit-tested with canned responses.

## 4. Changes in `web/`

Three small edits and one new file. Each is inert without `window.ghostdevShell`, so they can merge before the app exists.

**`web/js/app/attention.js`**

1. In `update()`, after `faviconKey` is computed and next to the existing `setAppBadge` block:
   ```js
   window.ghostdevShell?.setAttention?.({ count: waiting.length, level: key });
   ```
   Call it only when `waiting.length` or `key` changed since the last call (keep the last pair in a module variable), as the badge code does.
2. In `announce()`, the notification click handler becomes:
   ```js
   note.onclick = () => { window.ghostdevShell?.focus?.(); window.focus(); open(notice); note.close(); };
   ```
3. Export the existing `open(notice)` logic in a form the new module can call: `export function openTarget({ session, workspace })`, which does what `open` does today with `notice.session` and `notice.workspaceId`; `open(notice)` calls it.

**`web/js/app/desktop.js`** (new)

```js
// Desktop shell integration. Does nothing in a browser.
import { openTarget } from './attention.js';
export function initDesktop() {
  const shell = window.ghostdevShell;
  if (!shell) return;
  document.documentElement.dataset.shell = 'desktop';
  shell.onOpen?.((target) => openTarget(target));
}
```

`openTarget` must tolerate ids the store does not know yet (the link may arrive before the first `sessions` fetch): if neither the session nor the workspace is in the store, wait for the next `sessions` and `workspaces` events once, retry, then give up silently.

**`web/js/main.js`**: import `initDesktop` and call it right after `attention.init()`.

**Not changed:** `core/external.js` (already uses the shell), `panels/preview.js` (already opens previews through `openExternal`), `app/pwa.js` and `sw.js` (the service worker keeps working inside the app; the app handles an unreachable server itself, section 5 T2), the CSP in the nginx templates.

**Tests:** `web/js` has no test for `attention.js` (it needs a DOM). Verify by hand in a browser with a stub pasted in the console before load, or through a bookmarklet:
`window.ghostdevShell = { setAttention: console.log, focus: () => console.log('focus'), onOpen: (h) => (window.fire = h) }`.

## 5. Tasks

In order. After each one the repository works and the listed check can be run. "Linux" means the check runs on a Linux development machine with Electron for Linux; "Windows" means it needs a Windows machine.

### T1. Package skeleton and pure modules

Create `desktop/package.json` (scripts: `start` = `electron .`, `test` = `node --test test/`, `dist` = `electron-builder --win nsis`), `.gitignore`, `src/ids.js`, `url-policy.js`, `profiles.js`, `deeplink.js`, `ipc-guard.js`, the classifier of `probe.js`, and their tests.

Tests to write, at least:

- `parseServerUrl`: each rule of 3.3, plus `HTTPS://Term.Example.com` (normalised), `term.example.com:8443`, `http://[::1]:7680`, `http://192.168.1.10:7680` (insecure), `http://example.com` (refused), `https://user:pw@host`, `https://host/app/`, `javascript:alert(1)`, the empty string.
- `classifyNavigation`: the full table of 3.3, including a sub-frame to an approved auth origin (`deny`).
- `profiles`: round trip through a fake file system; duplicate origin; URL change clears credentials; broken JSON is set aside; 21st profile refused.
- `parseDeepLink`: valid forms; bad session name; extra host or path; `ghostdev://open?server=https://evil.example` resolves to no profile.
- `allowed`: wrong `webContentsId`, sub-frame, other origin, null profile.

Check (Linux, no install needed): `cd desktop && node --test test/` passes. `cd server && npm test` still passes.

### T2. Windows, session rules, connect flow

`main.js`, `main-window.js`, `connect-window.js`, `connect-preload.js`, `ui/connect.*`, the network half of `probe.js`.

Start-up order in `main.js`:

1. `app.requestSingleInstanceLock()`; if it fails, quit (the first instance gets `second-instance`).
2. `app.setAppUserModelId(APP_ID)`.
3. `Menu.setApplicationMenu(null)` so that `Alt` reaches the web app and no browser menu exists.
4. After `ready`: load profiles; if there is an active profile, open the main window on it, else the connect window.

Main window (`main-window.js`), created per connection and destroyed when the profile changes:

```js
new BrowserWindow({
  show: false, backgroundColor: '#0f1117', autoHideMenuBar: true,
  webPreferences: {
    partition: profiles.partition(id), preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true, sandbox: true, nodeIntegration: false,
    nodeIntegrationInSubFrames: false, webviewTag: false, webSecurity: true,
    spellcheck: false, backgroundThrottling: false
  }
})
```

`backgroundThrottling: false` keeps the event stream and timers alive while the window is hidden in the tray, which is when notifications matter.

Rules attached to the window and its session, once per partition:

| Hook | Rule |
|---|---|
| `webContents.setWindowOpenHandler` | Always `{ action: 'deny' }`; if `isExternalOpenable(url)`, `shell.openExternal(url)` |
| `will-navigate`, `will-redirect`, `will-frame-navigate` | `classifyNavigation`; `deny` → `preventDefault()`; `ask` → `preventDefault()`, then T4's approval, then `loadURL` again on approval |
| `session.setPermissionRequestHandler` and `setPermissionCheckHandler` | Grant `notifications`, `clipboard-read`, `clipboard-sanitized-write` when the requesting origin is the profile origin; refuse everything else |
| `session.on('will-download')` | Cancel unless the item's URL origin is the profile origin; otherwise let Electron show its save dialog (do not set a save path) |
| `certificate-error` | Never call `callback(true)`. Close the main window, show the connect window with `problem.kind = 'tls'` |
| `did-fail-load` (main frame, not an aborted navigation) | Show the connect window with `problem.kind = 'unreachable'` and the error text; it retries `probe` every 5 seconds while visible and reconnects on success |
| `render-process-gone` | Reload once; a second time within a minute, show the connect window |
| `page-title-updated` | Title is `<page title>` and, for an insecure profile, the suffix ` — not encrypted`. While the top frame is on another origin (sign-in), the title is that origin's host |
| `before-input-event` | `Ctrl+Shift+R` reloads; `F12` or `Ctrl+Shift+I` opens the developer tools. Nothing else is taken from the page |

Connect window: `loadFile('src/ui/connect.html')`, its own default session, `connect-preload.js`, same hardening flags, CSP as a `<meta>` tag (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'`). It lists profiles, adds and edits one (running `probe` on the typed address and showing its result in words), removes one, shows settings and the app version. Its `will-navigate` and window-open handlers deny everything.

Removing a profile: `session.fromPartition(partition).clearStorageData()` then `profiles.remove(id)`.

Check (Linux): `npm start` against a running ghostdev (`http://127.0.0.1:7680` from the native install): add the profile, the UI loads, a terminal works, restart keeps the profile. Stop nginx: the connect window appears with "cannot reach" and reconnects when nginx is back. In the main window's developer tools `typeof require === 'undefined'` and `window.ghostdevConnect === undefined`.

### T3. Bridge and web changes

`preload.js`, the `ipcMain` handlers for the four `shell:*` channels behind `ipc-guard`, and the `web/` edits of section 4.

Check (Linux): an external link in the UI opens the system browser; a download from the file panel opens a save dialog; `Object.keys(window.ghostdevShell)` is exactly `version, platform, openExternal, download, setAttention, focus, onOpen`. Load a test page from another origin in the main window (temporarily approve it as auth origin) and confirm in the main-process log that its `ghostdevShell.openExternal('https://example.com')` was refused. Web UI in a normal browser: no change, no console error.

### T4. Sign-in

`auth.js`, `ui/login.*`.

- **Auth-origin approval.** On `ask` from `classifyNavigation`: a modal `dialog.showMessageBox` on the main window, "‹profile name› wants to continue at ‹origin›. Only allow this if it is where you sign in.", buttons "Allow and remember" / "Cancel". Allow → `profiles.addAuthOrigin`, then load the URL. No "allow once".
- **Basic auth.** `app.on('login')`: only for requests whose `webContents` is the main window and whose `authInfo.host` is the profile's host (others: do not handle, which cancels). If the profile has a stored credential and it has not been tried in this session, answer with it. Otherwise open the `login.html` modal (user, password, "remember"). Remember → `safeStorage.encryptString`, `profiles.setBasicAuth`. A stored credential that was just rejected is deleted before prompting. If `safeStorage.isEncryptionAvailable()` is false, "remember" is disabled.
- Proxy authentication (`authInfo.isProxy`) is not handled in this phase.

Check (Linux): a server with `GHOSTDEV_BASIC_AUTH`: prompt, wrong password prompts again, remembered password survives a restart, `profiles.json` does not contain the password in clear. Windows: the same, plus the owner's real SSO.

### T5. Tray, attention, lifecycle

`tray.js`, `attention.js`.

- Tray menu: Open ghostdev; Servers… (connect window); Reload; Check for updates; Start at login (checkbox, `app.setLoginItemSettings`); Quit. Left click: show and focus the main window.
- Close button with `closeToTray` on: `event.preventDefault()`, `win.hide()`. The first time, a tray balloon says the app is still running, and `trayNoticeShown` is set. "Quit" sets a flag that lets the close through.
- `shell:attention`: `win.setOverlayIcon(overlay[level] || null, text)`; tray icon switches to `tray-attention.png` when `count > 0`; tooltip "ghostdev — N waiting"; `win.flashFrame(true)` when `count` rose and the window is not focused, cleared on focus.
- `shell:focus`: `win.show()`, `win.restore()` if minimised, `win.focus()`.
- `second-instance`: focus the window; pass any `ghostdev://` argument to T6.
- `powerMonitor.on('resume')`: nothing if the page is alive; the web app reconnects its event stream by itself (`web/js/core/live.js`). Verify rather than add code.

Check: Linux for the logic (tray exists on most desktops). Windows for the overlay, flashing, the toast and its click, and start at login. A session asking for permission with the window hidden must produce a toast whose click shows that session.

### T6. Deep links and global shortcut

- `app.setAsDefaultProtocolClient(SCHEME)` and the `protocols` entry in `electron-builder.yml`. Sources of a link: `process.argv` at start, `second-instance` argv on Windows and Linux, `open-url` on macOS. Take the first argument that starts with `ghostdev://`; ignore every other argument.
- Flow: `parseDeepLink` → resolve profile → if it is not the active one, switch (destroy and recreate the main window) → `focus` → send `shell:open` with the target once the main frame has finished loading, or keep it pending for `onOpen`.
- Global shortcut: `globalShortcut.register(settings.globalShortcut, toggle)`; `toggle` hides the window if it is focused, else shows and focuses it. A failed registration (taken by another program) is reported in the connect window's settings and the setting is cleared. Unregister on quit and before re-registering.

Check: Linux partially (`xdg-open ghostdev://…` if the desktop registers the scheme from a development run; otherwise pass the link as an argument to a second `npm start`). Windows: `Win+R`, `ghostdev://open?session=main`.

### T7. Packaging and CI

`electron-builder.yml`:

```yaml
appId: dev.ghostdev.desktop
productName: ghostdev
directories: { output: dist }
files: [src/**, assets/**, package.json]
asar: true
protocols: [{ name: ghostdev, schemes: [ghostdev] }]
win:
  target: [{ target: nsis, arch: [x64] }, { target: zip, arch: [x64] }]
  icon: assets/icon.ico
nsis: { oneClick: true, perMachine: false, deleteAppDataOnUninstall: false }
publish: { provider: github }
electronFuses:
  runAsNode: false
  enableNodeOptionsEnvironmentVariable: false
  enableNodeCliInspectArguments: false
  onlyLoadAppFromAsar: true
  enableEmbeddedAsarIntegrityValidation: true
```

(The fuse keys are electron-builder's; if the pinned version lacks them, use `@electron/fuses` in an `afterPack` hook.)

The acceptance criterion "uninstalling asks whether to keep settings" needs a custom NSIS include; with `oneClick: true` electron-builder keeps app data silently. Either add the include or change the criterion to "keeps settings; documented how to delete them". Decide with the lead.

`.github/workflows/desktop.yml`:

- Triggers: pull requests touching `desktop/**` or the three `web/` files of section 4; tags `desktop-v*`.
- Job `test` on `ubuntu-latest` and `windows-latest`: `npm ci`, `npm test` in `desktop/`.
- Job `build` on `windows-latest`, needs `test`: `npm ci`, `npm run dist -- --publish never`, upload `dist/*.exe`, `dist/*.zip`, `dist/latest.yml` as artefacts. On a tag: publish to a **draft** GitHub release, which a person publishes after trying the installer.
- Permissions: `contents: read` for `test`; `contents: write` only in the tagged `build`. Actions pinned by commit hash. No signing secrets in this phase.

Version: `desktop/package.json` has its own version, starting at `0.1.0`; it is not tied to the server's.

Check: CI green on a pull request; a tag produces a draft release with the installer. Windows: install without admin, start, uninstall.

### T8. Update

`updater.js`: `autoUpdater` from `electron-updater`; `autoDownload = true`, `autoInstallOnAppQuit = true`; check 30 seconds after start and every 6 hours; states forwarded to the connect window (`ConnectState.update`) and the tray ("Restart to update" appears when `ready`). No update check in an unpackaged run. Errors are logged and shown as `error` in settings, never as a dialog.

Check (Windows only): install `0.1.0`, publish `0.1.1`, the app offers the restart and comes back as `0.1.1` with profiles intact.

### T9. Documentation and manual checklist

- `docs/desktop.md`: install, add a server, what each tray item does, the link format, where settings live (`%APPDATA%\ghostdev`), how to remove them, what is not supported (client certificates, proxy authentication, sign-in providers that refuse embedded browsers).
- `docs/SECURITY.md`: a "Desktop app" section, taken from ADR section 4: what the app can do on the machine, what a compromised server or page can make it do (open URLs in the browser, start downloads from its own origin), where credentials are kept.
- `README.md`: replace "There is no desktop app" and add the row to the feature table.
- `docs/desktop-test-windows.md`: the phase 1 acceptance list of the ADR as a checklist to run by hand before each release.

## 6. What phase 1 does not include

Left out on purpose; do not add them while building the above.

- Signing, winget, MSI, MSIX, arm64, macOS and Linux packages (phase 2).
- Any local backend, WSL management, bundled server (phase 3).
- More than one main window, or two servers on screen at once.
- Client certificates, proxy authentication, a "proceed anyway" for certificate errors.
- A bridge method for notifications or the clipboard. The page's own `Notification` and `navigator.clipboard` are used; over plain HTTP they do not work, exactly as in a browser. If the owner wants notifications for HTTP-over-VPN servers, that is one more method (`notify`) in a later version of the bridge.
- Settings sync, telemetry, crash reporting.
- Changes to `server/`.

## 7. Open points for whoever builds this

1. **Pin versions on day one**: the current stable Electron major, electron-builder and electron-updater, exact versions in `package.json`, lockfile committed. This plan names none because they could not be looked up.
2. **Run ADR phase 0 before T2** if nobody has yet seen the ghostdev UI inside Electron with the owner's sign-in.
3. **`event.senderFrame`** can be `null` for a frame that was destroyed or navigated before the message was handled; treat `null` as not allowed.
4. **Sandboxed preload limits**: it can use `contextBridge`, `ipcRenderer` and a reduced `process`. If `process.platform` is not available there in the pinned version, pass the platform through `webPreferences.additionalArguments`.
5. **Toasts in development**: on Windows an unpackaged run may show no toast because no Start menu shortcut carries the AppUserModelID. Test notifications with an installed build.
6. **Service worker**: the web app registers `sw.js` in secure contexts; it will also do so inside the app. If its offline page ever shows instead of the connect window when the server is down, prefer the connect window: detect the offline page by its URL (`offline.html`) in `did-navigate` and treat it as `unreachable`.
7. **Session expiry**: when the SSO session ends while the app is open, API calls start returning the sign-in page and the UI shows itself offline (existing browser behaviour). `Ctrl+Shift+R` or the tray's "Reload" brings up the sign-in. Detecting it automatically belongs in `web/js/core/live.js` and would help browsers too; it is a separate task for the frontend engineer, not part of this plan.
