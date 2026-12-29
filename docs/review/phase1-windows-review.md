# Independent Code Review: Phase 1 Windows Seams

**Scope:** `server/lib/exec.js`, `server/lib/paths.js`, `server/lib/shells.js`, `bin/ghostdev-hook`, `server/lib/hook-settings.js`, `server/lib/util.js` (`renameRetry` / `renameRetrySync`), `server/lib/worktreeinclude.js`, and their test suites in `server/test/`.
**Environment:** Linux host with Node.js. Existing Phase 1 tests (`cd server && node --test test/exec-win.test.js test/paths-win.test.js test/shells.test.js test/hook-bin.test.js test/platform.test.js`) all pass (48/48).
**Summary:** **21 findings** — **13 confirmed by running code** on Linux (executing the reviewed JS modules and `bash` directly) and **8 identified by reading only** (requiring Windows kernel, `cmd.exe`, PowerShell, or NTFS runtime behavior to observe end-to-end).

---

## Part 1: Confirmed by Running Code

> Each finding below was reproduced by executing the reviewed module(s) with Node.js (or `bash` for `BASH_PROMPT_COMMAND`) on Linux. Where the downstream OS impact occurs on Windows (e.g., `cmd.exe` or Win32 device resolution), the JS-side defective output/behavior was directly observed and is noted explicitly.

### F1. [Critical / Security] `worktreeinclude.js` Windows `EPERM` symlink fallback copies files from outside the repository / `filesRoot`
- **Location:** `server/lib/worktreeinclude.js:34-42`
- **Concrete input:** A gitignored symlink inside `source` pointing outside the repository (e.g., `source/leak -> /tmp/.../outside-secret.txt`, or on Windows `C:\Users\victim\.ssh\id_rsa`), listed in `.worktreeinclude`, with `symlink()` throwing `EPERM`.
- **What happens:** Confirmed by running `copyIncluded(git, source, target, { symlink: epermStub })`. `copyOne()` catches `EPERM`, calls `fsp.stat(from)` (which follows the link to any readable file on the host), and calls `fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL)`. `target/leak` is created as a regular file (`lstatSync(copiedPath).isFile() === true`) containing `"TOP_SECRET_OUTSIDE_REPO\n"`, and `totals` reports `{ copied: 1, skipped: 0, unlinked: [{ path: 'leak', action: 'copied' }] }`. Once materialized as a regular file inside `target`, `resolveIn()` and `fsapi.js` no longer treat it as an external symlink, bypassing symlink confinement.
- **What should happen:** Before copying a symlink's target under the `EPERM` fallback, the resolved real path of `from` must be verified to remain inside `source` (using `inside(realSource, await fsp.realpath(from))`). Links pointing outside `source` must be skipped, not materialized into `target`.
- **Suggested fix:** Resolve `realSource = await fsp.realpath(source)` once in `copyIncluded()`, and in the `EPERM` catch branch resolve `const realPath = await fsp.realpath(from).catch(() => null);` and return `false` if `!realPath || !inside(realSource, realPath)`.
- **Status:** fixed in `Phase 1 review fixes: outside links are never copied, secrets dropped without case on Windows, one kill on overflow`

### F2. [High / Security & Availability] `WIN_DEVICE` misses DOS device names with spaces before the dot and superscript `COM`/`LPT` digits
- **Location:** `server/lib/paths.js:13-14, 18-26, 99-105`
- **Concrete input:** `cleanRel('CON .txt', { platform: 'win32' })`, `cleanRel('NUL   .log', { platform: 'win32' })`, `cleanRel('COM1 .json', { platform: 'win32' })`, `cleanRel('COM\u00b9', { platform: 'win32' })` (`COM¹`), `cleanRel('LPT\u00b2.txt', { platform: 'win32' })` (`LPT²`), and the same inputs to `safeName(name, { platform: 'win32' })`.
- **What happens:** Confirmed by running `cleanRel` and `safeName` in Node: every one of those inputs is **accepted** and returned unchanged (no `fs.badPath` / `fs.badName` error). On Windows, Win32 (`RtlIsDosDeviceName_U`) strips spaces immediately preceding the first `.` when matching DOS device names and reserves `COM¹`, `COM²`, `COM³`, `LPT¹`, `LPT²`, `LPT³` (`\u00b9`, `\u00b2`, `\u00b3`). Opening `CON .txt` opens `\\.\CON` (hanging reads/writes), and `NUL   .log` silently discards writes to `\\.\NUL`.
- **What should happen:** `cleanRel()` and `safeName()` on `win32` must reject DOS device names with optional spaces before `.` and with Unicode superscript digits `¹²³`.
- **Suggested fix:** Update `WIN_DEVICE` to:
  ```js
  const WIN_DEVICE = /^(con|prn|aux|nul|com[1-9\u00b2\u00b3\u00b9]|lpt[1-9\u00b2\u00b3\u00b9]|conin\$|conout\$) *(\.|$)/i;
  ```
- **Status:** fixed in `F2: reject spaced and superscript Windows DOS device names`

### F3. [High / Confinement & Correctness] `inside()` fails on `\\?\` / `\\?\UNC\` prefixes, trailing-slash roots, duplicate slashes, and unnormalized `..`
- **Location:** `server/lib/paths.js:30-37`
- **Concrete input:** With `{ platform: 'win32' }`:
  1. `inside('C:\\Users\\x', '\\\\?\\C:\\Users\\x\\a.txt', WIN)`
  2. `inside('\\\\?\\C:\\Users\\x', 'C:\\Users\\x\\a.txt', WIN)`
  3. `inside('\\\\server\\share', '\\\\?\\UNC\\server\\share\\a.txt', WIN)`
  4. `inside('C:\\Users\\x\\', 'C:\\Users\\x', WIN)` (and `inside('/home/x/', '/home/x', { platform: 'linux' })`)
  5. `inside('C:\\Users\\\\x', 'C:\\Users\\x\\a.txt', WIN)`
  6. `inside('C:\\Users\\x', 'C:\\Users\\x\\..\\y', WIN)`
- **What happens:** Confirmed in Node:
  - Cases 1–5 all return **`false`**, falsely rejecting paths that are inside (or equal to) `root`. Note that `P.win32.relative('C:\\Users\\x\\', 'C:\\Users\\x')` is `''`, so `inside()` disagrees with `path.win32.relative`. On Windows with long paths (`core.longpaths` enabled in T1.8) or `fs.realpath.native`, `\\?\` and `\\?\UNC\` prefixes are produced by the OS and will break confinement checks with false `403 fs.outsideRoot`.
  - Case 6 returns **`true`** even though `..` escapes `root`. While the comment states "both are absolute, real paths", `inside()` is exported and also called on un-realpathed inputs in other modules.
- **What should happen:** Cases 1–5 should return `true`; Case 6 should return `false`.
- **Suggested fix:** Normalize both `root` and `abs` before comparison: on `win32`, normalize `\\?\UNC\` to `\\` and strip `\\?\` (for drive paths like `\\?\C:\...`), run `P.win32.normalize()`, strip trailing `\` unless at a drive/UNC root, and lowercase. On POSIX, run `P.posix.normalize()` and strip trailing `/` unless `root === '/'`.
- **Status:** fixed in `F3: normalize prefixes, slashes and dot-segments in inside()`

### F4. [High / Availability] `run()` invokes `killTree()` on every stdout/stderr chunk after `maxBuffer` is exceeded (Windows `taskkill` spawn storm)
- **Location:** `server/lib/exec.js:89-98`
- **Concrete input:** `run(process.execPath, ['-e', '<emit 4 KiB every 1 ms for 200 ms>'], { maxBuffer: 1024 })`
- **What happens:** Confirmed in Node by instrumenting `process.kill` with an 80 ms termination delay (comparable to Windows `taskkill.exe` startup latency): `stop()` lacks a `if (failure) return;` guard, so `collect()` called `killTree()` **77 times** in 80 ms before the child exited. On Windows, each call spawns a separate `taskkill.exe` process (`server/lib/exec.js:59`), causing a process-spawn storm whenever a chatty child exceeds `maxBuffer`.
- **What should happen:** `killTree()` should be invoked at most once per `run()` failure (timeout or `maxBuffer`).
- **Suggested fix:** Guard `stop`:
  ```js
  const stop = (error) => {
    if (failure) return;
    failure = error;
    killTree(child, { platform });
  };
  ```
- **Status:** fixed in `Phase 1 review fixes: outside links are never copied, secrets dropped without case on Windows, one kill on overflow`

### F5. [High / Security] `cleanEnv()` deletes secret and parent env vars case-sensitively, leaking mixed-case secrets on Windows
- **Location:** `server/lib/exec.js:23-27, 85`
- **Concrete input:** `cleanEnv({ Ghostdev_Basic_Auth: 'topsecret', ghostdev_token: 'tok123', Path: 'C:\\Old' })`
- **What happens:** Confirmed in Node: `cleanEnv()` returns `{ Ghostdev_Basic_Auth: 'topsecret', ghostdev_token: 'tok123', Path: 'C:\\Old' }`. On Windows, `process.env` is a case-insensitive proxy, but `Object.assign({}, env)` materializes a plain case-sensitive object preserving whatever casing the host environment used. `delete out[name]` then misses any key whose casing differs from the uppercase list in `SECRET_ENV` / `PARENT_ENV`. Additionally, in `run()` line 85, `Object.assign({}, baseEnv, env)` creates duplicate keys (`Path` and `PATH`) when `baseEnv` has Windows' default `Path` and `env` passes `{ PATH: ... }`.
- **What should happen:** On Windows (or unconditionally for these known ASCII env var names), `cleanEnv()` should strip matching keys case-insensitively, and env merging in `run()` should replace existing keys case-insensitively on `win32`.
- **Suggested fix:** Build a lowercase `Set` of `SECRET_ENV.concat(PARENT_ENV)` and delete any key in `out` whose `.toLowerCase()` is in the set (or do so when `platform === 'win32'`). For `run()`, write a small `mergeEnv(baseEnv, env, platform)` helper that removes case-colliding keys on `win32` before assigning overrides.
- **Status:** fixed in `Phase 1 review fixes: outside links are never copied, secrets dropped without case on Windows, one kill on overflow` (case-insensitive `cleanEnv()`; `mergeEnv()` in `run()` can still be verified on Windows if `Path`/`PATH` collisions arise)

### F6. [High / Correctness] `which()` / `whichCandidates()` returns non-directly-executable `PATHEXT` files (`.JS`, `.VBS`, `.WSF`, `.MSC`) on real Windows
- **Location:** `server/lib/exec.js:113-126, 134-150`
- **Concrete input:** `whichSync('tool', 'C:\\first;C:\\second', { platform: 'win32', pathExt: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC', isFile })` where `C:\first\tool.js` and `C:\second\tool.exe` both exist.
- **What happens:** Confirmed in Node: `whichSync()` returns `'C:\\first\\tool.js'` instead of `'C:\\second\\tool.exe'`. On real Windows, the default `PATHEXT` includes `.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC`, and `fs.access(file, fs.constants.X_OK)` in `isExecutable()` / `isExecutableSync()` succeeds for **every** readable regular file (libuv maps `X_OK` to existence on Windows). Because `whichCandidates()` iterates directories in the outer loop and `PATHEXT` in the inner loop, `C:\first\tool.js` beats `C:\second\tool.exe`. Then `spawnPlan()` only wraps `.cmd`/`.bat`, and `CreateProcessW` cannot launch `.js`/`.vbs`/`.wsf`/`.msc`, causing `spawn()` to fail.
- **What should happen:** `which()` on Windows should only return files that `spawnPlan()` + `CreateProcessW` can actually execute (`.exe`, `.com`, `.bat`, `.cmd`), intersecting `PATHEXT` with the runnable extensions (or preserving `PATHEXT` ordering among runnable extensions).
- **Suggested fix:** Filter `exts` to the extensions `spawnPlan` + `CreateProcessW` support (`const RUNNABLE = new Set(['.com', '.exe', '.bat', '.cmd']);`) before building candidates.
- **Status:** fixed in `F6: limit Windows PATHEXT lookup to runnable extensions`

### F7. [Medium / Security] `spawnPlan()` omits `/v:off` / `!` rejection (delayed expansion) and misses trailing dots/spaces on `.cmd`/`.bat` filenames
- **Location:** `server/lib/exec.js:33, 40-50`
- **Concrete input:**
  1. `spawnPlan('C:\\npm\\claude.cmd', ['!PATH!'], { platform: 'win32' })`
  2. `spawnPlan('C:\\npm\\claude.cmd.', ['%PATH%'], { platform: 'win32' })`
- **What happens:** Confirmed in Node:
  1. Returns `{ file: 'cmd.exe', args: ['/d', '/s', '/c', '""C:\\npm\\claude.cmd" "!PATH!""'], options: { windowsVerbatimArguments: true } }`. `/d` disables AutoRun in `cmd.exe`, **not** Registry `DelayedExpansion=1` (`HKCU`/`HKLM\Software\Microsoft\Command Processor`). Without `/v:off`, `!VAR!` expands even inside double quotes; and even with `/v:off`, any `.cmd` script that calls `setlocal enabledelayedexpansion` expands `!VAR!` (and if an expanded variable contains `"`, `!Q!&calc` breaks out of quotes).
  2. Returns `{ file: 'C:\\npm\\claude.cmd.', args: ['%PATH%'], options: {} }` without throwing `EARGUNSAFE` or wrapping in `cmd.exe`, because `/\.(cmd|bat)$/i` fails to match the trailing dot (or space). On Windows, Win32 strips trailing dots and spaces from filenames before resolving the target file.
- **What should happen:** `spawnPlan()` should pass `/v:off` to `cmd.exe`, reject `!` in `CMD_UNSAFE` (since batch files can enable delayed expansion internally), and match `/\.(cmd|bat)[. ]*$/i` (or reject trailing dots/spaces in `file`).
- **Suggested fix:** Change `CMD_UNSAFE` to `/[%!"\x00-\x1f\x7f]/`, add `/v:off` to `args` (`['/d', '/v:off', '/s', '/c', line]`), and test `!/\.(cmd|bat)[. ]*$/i.test(file)` (or trim trailing `[. ]+` before checking the extension).
- **Status:** fixed in `F7: disable delayed expansion and match trailing dots/spaces in spawnPlan`

### F8. [Medium / Correctness] `whichCandidates()` and `windowsPath()` mishandle quoted `PATH` entries, drive-relative commands/dirs, empty-after-filter `PATHEXT`, and lowercase `path`
- **Location:** `server/lib/exec.js:139-148, 165-177`
- **Concrete input:** With `{ platform: 'win32' }`:
  1. `whichSync('git', '"C:\\Program Files\\Git\\cmd"', { platform: 'win32', pathExt: '.EXE', isFile })` and `windowsPath({ Path: '"C:\\Program Files\\Git\\cmd";C:\\Windows', USERPROFILE: 'C:\\Users\\x' }, async () => false)`
  2. `whichSync('C:git', 'C:\\Windows\\System32', { platform: 'win32', pathExt: '.EXE', isFile })`
  3. `whichSync('git', '\\bin;/usr/bin', { platform: 'win32', pathExt: '.EXE', isFile })`
  4. `whichSync('git', 'C:\\Git\\cmd', { platform: 'win32', pathExt: ';', isFile })`
  5. `windowsPath({ path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\x' }, async () => false)`
- **What happens:** All five confirmed in Node:
  1. Quoted `PATH` entries (common on Windows) fail `P.win32.isAbsolute('"C:\\..."')` and are silently dropped by both `whichCandidates()` (returns `null`) and `windowsPath()` (returns `'C:\\Windows'`).
  2. `'C:git'` has no `/` or `\`, so line 144 does not reject it; line 147 probes `'C:\\Windows\\System32\\C:git.exe'` (an NTFS alternate data stream path).
  3. `P.win32.isAbsolute('\\bin')` and `P.win32.isAbsolute('/usr/bin')` return `true`, so drive-relative rooted entries are searched (`['\\bin\\git.exe', '\\usr\\bin\\git.exe']`), contradicting `// never "." or relative entries`.
  4. `pathExt = ';'` is truthy so `pathExt || DEFAULT_PATHEXT` keeps `';'`, `.filter(...)` yields `[]`, and `whichSync()` returns `null` for every command.
  5. `windowsPath()` returns `''` when a plain env object uses lowercase `path` (and similarly misses alternate casings of `USERPROFILE`/`APPDATA`/`LOCALAPPDATA`, and does not normalize `/` to `\` in its deduplication key at line 174).
- **What should happen:** Strip surrounding `"` from Windows `PATH` entries; reject `:` in bare command names on `win32` (`if (command.includes('/') || (win && /[\\:]/.test(command)))`); require drive-qualified or UNC paths (`/^([A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/`) instead of `P.win32.isAbsolute`; fall back to `DEFAULT_PATHEXT` when `exts.length === 0`; read env keys case-insensitively in `windowsPath()` and normalize `/` to `\` before deduplicating.
- **Suggested fix:** Add small helpers `isWinAbsolute(p)` (checks drive-letter or UNC root), `unquotePathEntry(d)` (strips `"` on `win32`), `envGet(env, name)` (case-insensitive lookup), and fall back to `DEFAULT_PATHEXT` after filtering `exts`.
- **Status:** fixed in `F8: handle quoted PATH, drive-relative paths, empty PATHEXT and env casing`

### F9. [Medium / Reliability] `bin/ghostdev-hook` hangs forever when stdin does not close, even with invalid/missing arguments
- **Location:** `bin/ghostdev-hook:24-31, 51-59`
- **Concrete input:** Spawn `node bin/ghostdev-hook` (no arguments) with an open `stdin` pipe (`stdio: ['pipe', 'pipe', 'pipe']`, without calling `stdin.end()`).
- **What happens:** Confirmed by running `bin/ghostdev-hook`: after 4,000 ms (well past `TIMEOUT_MS + 500` = 3,500 ms), the process had still not exited. Line 51 computes `file = null`, yet line 52 still `await readStdin()` before checking `if (!file || !body)` on line 53, and the overall deadline `limit` is not armed until line 58 (after `readStdin()` finishes). In addition, `readStdin()` keeps reading until EOF even after `size > MAX_INPUT`. This directly contradicts line 57's comment: `// The whole run is bounded, also when the server accepts the connection and then stalls.`
- **What should happen:** Invalid/missing arguments should exit immediately without waiting for stdin, and the overall timeout must bound `readStdin()` as well as `post()`.
- **Suggested fix:** Check `if (!file) return;` before reading stdin, arm `const limit = setTimeout(() => process.exit(0), TIMEOUT_MS + 500); limit.unref();` at the very start of `main()`, and destroy/resolve `readStdin()` immediately once `size > MAX_INPUT`.
- **Status:** fixed in `F9: bound stdin read and exit immediately on bad args in ghostdev-hook`

### F10. [Medium / Security & Correctness] `bin/ghostdev-hook` accepts Windows reserved device names as session IDs; `hook-settings.js` skips session validation and ignores override env vars on `win32`
- **Location:** `bin/ghostdev-hook:15-21, 55` and `server/lib/hook-settings.js:104-125`
- **Concrete input:**
  1. `SESSION.test('CON')`, `SESSION.test('NUL')`, `SESSION.test('AUX')`, `SESSION.test('PRN')`, `SESSION.test('COM1')`, `SESSION.test('LPT1')` in `bin/ghostdev-hook`.
  2. `hookSettings.write({ session: 'gw-1 & calc', token: 'tok', workspaceId: 'w1' }, null)` with `platform: 'win32'`.
  3. `createHookSettings({ cfg: { stateDir, env: { GHOSTDEV_HOOK_BIN: 'C:\\custom\\my-hook.exe', GHOSTDEV_STATUSLINE_BIN: 'C:\\custom\\my-sl.exe' } }, ..., platform: 'win32' })`.
- **What happens:** Confirmed in Node:
  1. `SESSION` matches all six Windows device names (`CON`, `NUL`, `AUX`, `PRN`, `COM1`, `LPT1`). On Windows, `metaFile(['CON'])` produces `<state>\hooks\CON.hook.json`, and `fs.readFileSync(file, 'utf8')` on line 55 synchronously blocks forever reading from the console device `\\.\CON` (before any timeout can fire).
  2. On `win32`, `hook-settings.js` writes `"command": "ghostdev-hook gw-1 & calc"` and `"command": "ghostdev-statusline gw-1 & calc"` unquoted into `settings.json` without validating `session` against `SESS_RE`, relying purely on callers to validate `session`.
  3. On `win32`, `hook-settings.js` hardcodes `'ghostdev-hook'` and `'ghostdev-statusline'` (lines 108 and 118), completely ignoring the documented `GHOSTDEV_HOOK_BIN` and `GHOSTDEV_STATUSLINE_BIN` overrides (`docs/configuration.md:33-34`).
- **What should happen:** Reject Windows device names in `bin/ghostdev-hook` (and `hook-settings.js`), validate `session` against `SESS_RE` inside `hook-settings.js` before interpolating it unquoted, and honor `GHOSTDEV_HOOK_BIN` / `GHOSTDEV_STATUSLINE_BIN` on Windows or document that they are POSIX-only.
- **Suggested fix:** Add a `WIN_DEVICE` check in `metaFile()` (rejecting `CON`, `NUL`, etc. before `readFileSync`), validate `session` at the top of `hook-settings.js`'s `write()`, and honor `GHOSTDEV_HOOK_BIN` / `GHOSTDEV_STATUSLINE_BIN` when set on `win32` (with safe quoting).
- **Status:** fixed in `F10: reject DOS device session names and honor hook bin overrides on Windows`

### F11. [Medium / Correctness] `BASH_PROMPT_COMMAND` emits unencoded `$PWD` in OSC 7 URIs, and `shellEnv()` ignores `GHOSTDEV_SHELL_INIT=off`
- **Location:** `server/lib/shells.js:31, 95, 112-116`
- **Concrete input:**
  1. Run `BASH_PROMPT_COMMAND` in `bash` with `HOSTNAME=myhost; PWD="/c/Users/John Doe/my#repo%1"`.
  2. Set `process.env.GHOSTDEV_SHELL_INIT = 'off'` and call `shellEnv({ id: 'gitbash', file: 'C:\\Program Files\\Git\\bin\\bash.exe' })`.
- **What happens:** Confirmed by running both:
  1. `bash` emits `"\u001b]7;file://myhost/c/Users/John Doe/my#repo%1\u001b\\"`. Parsing that `file://` URL with `new URL(...)` truncates `pathname` at `#` (`"/c/Users/John%20Doe/my"`, `hash: "#repo%1"`), and raw `%` causes `decodeURIComponent()` to throw `URIError`. Spaces in user profile paths (`C:\Users\First Last`) are routine on Windows.
  2. `initEnabled()` returns `false`, yet `shellEnv()` still returns `{ CHERE_INVOKING: '1', PROMPT_COMMAND: "printf '\\033]7;file://%s%s\\033\\\\' \"$HOSTNAME\" \"$PWD\"" }`. Furthermore, setting `PROMPT_COMMAND` directly clobbers any `PROMPT_COMMAND` configured by the user's environment.
- **What should happen:** Percent-encode `$PWD` (at minimum `%`, space, `#`, `?`, and non-ASCII bytes) before emitting OSC 7, and omit `PROMPT_COMMAND` from `shellEnv()` when `init` is `false` (respecting `GHOSTDEV_SHELL_INIT=off`).
- **Suggested fix:** Accept `{ init = initEnabled() } = {}` in `shellEnv(sh, opts)` and only include `PROMPT_COMMAND` when `init` is true (keeping `CHERE_INVOKING: '1'`). In `BASH_PROMPT_COMMAND`, percent-encode `$PWD` in pure bash (iterating characters or substituting `%`, ` `, `#`, `?`, etc.) before printing `OSC 7`.
- **Status:** fixed in `F11: percent-encode OSC 7 PWD in Git Bash and honor shell init setting`

### F12. [Low / Correctness] `defaultShell()` matches shell paths case-sensitively and slash-sensitively on `win32`, duplicating shells in the registry
- **Location:** `server/lib/shells.js:86-88, 155-156`
- **Concrete input:** `defaultShell(winShells, 'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe', { platform: 'win32' })` or `defaultShell(winShells, 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', { platform: 'win32' })`.
- **What happens:** Confirmed in Node: `shells.find((s) => s.file === want)` returns `undefined`, so `defaultShell()` synthesizes `{ id: 'custom', name: 'powershell.exe', file: want }`. In `createShellRegistry()` (line 156), `shells.includes(chosen)` is `false`, so `chosen` is concatenated onto `shells`, producing two Windows PowerShell entries. Also, `P.win32.isAbsolute('\\Windows\\System32\\cmd.exe')` returns `true` for drive-relative paths.
- **What should happen:** On `win32`, path matching against detected shells should compare normalized, lowercased paths with unified backslashes, and reject drive-relative rooted paths (`\foo`).
- **Suggested fix:** Normalize with `(p) => (win ? P.win32.normalize(p).toLowerCase() : P.posix.normalize(p))` when matching `s.file` against `want`, and require a drive letter or UNC prefix on `win32`.
- **Status:** fixed in `F12: match Windows shell paths case- and slash-insensitively in defaultShell`

### F13. [Low / Correctness] `worktreeinclude.js` misreports `unlinked` when `EPERM` fallback hits `EEXIST` or another `copyFile` error
- **Location:** `server/lib/worktreeinclude.js:34-47, 60-74`
- **Concrete input:** `source` has gitignored symlink `link -> real`, `target` already has tracked file `target/link`, and `symlink()` throws `EPERM`.
- **What happens:** Confirmed in Node: `copyIncluded()` returns `{ copied: 1, skipped: 1, unlinked: [{ path: 'link', action: 'skipped' }] }`. Because `link` sets `denied = true` when `symlink()` throws `EPERM` (which Windows returns before checking `EEXIST` when `SeCreateSymbolicLinkPrivilege` is missing), the fallback `copyFile(..., COPYFILE_EXCL)` throws `EEXIST`, `copyOne()` returns `false`, and line 71 records `{ path: 'link', action: 'skipped' }` even though the comment on line 52 defines `skipped` as `(a folder, or nothing)` — the file was already tracked on the branch. Conversely, if the fallback `copyFile()` throws a different error (e.g., `EACCES`/`ENOSPC`), line 72 catches it and `unlinked` never records `rel` at all.
- **What should happen:** Do not report a symlink as `unlinked` when the target path already exists in `target` (`EEXIST`), and consistently record `unlinked` if the `EPERM` fallback fails for other reasons.
- **Suggested fix:** Check `lstatOrNull(to)` before attempting `symlink()`, or have `copyOne()` return a structured status (`'linked' | 'copied' | 'exists' | 'unlinked-skipped'`) instead of tracking a mutable `denied` flag across an exception boundary.
- **Status:** fixed in `F13: report unlinked accurately on EEXIST and copyFile errors in worktreeinclude`

---

## Part 2: Identified by Reading Only

> These findings depend on Windows runtime semantics (`cmd.exe`, PowerShell 5.1/7, Win32 APIs, NTFS) that could not be executed on Linux. Where applicable, the generated JS command strings/arguments were inspected in Node, and the failure mechanism is derived from documented Windows behavior.

### F14. [High / Correctness] `commandShell()` for PowerShell exits `0` on cmdlet errors and missing commands (`exit $LASTEXITCODE`)
- **Location:** `server/lib/shells.js:120-127`
- **Concrete input:** `commandShell({ id: 'pwsh', file: 'pwsh.exe' }, 'Get-Item C:\\nonexistent')`, `commandShell(..., 'nonexistent-tool')` (e.g. `npm test` when `npm` is not installed), `commandShell(..., 'git status; Get-Item C:\\nonexistent')`, or `commandShell(..., 'Write-Output hi `')` (trailing backtick).
- **What happens:** `commandShell()` encodes `text + '\nexit $LASTEXITCODE'`. In PowerShell (both 5.1 and 7), `$LASTEXITCODE` is **only** populated by native external executables — never by PowerShell cmdlets, functions, or `CommandNotFoundException`. When a cmdlet fails or an executable is not found, `$?` becomes `$false` while `$LASTEXITCODE` remains `$null` (or `0` from an earlier native command). The appended `exit $LASTEXITCODE` then evaluates `exit $null` or `exit 0` and exits with status **`0`**, making failed checks in `modules/checks/runner.js` silently report success! Additionally, if `text` ends with a PowerShell backtick line-continuation character (`` ` ``), `\nexit $LASTEXITCODE` is parsed as an argument to the preceding command instead of a new statement. Finally, unlike `PS_INIT`, `commandShell()` does not set UTF-8 encoding for redirected stdout pipes, so non-ASCII output from Windows PowerShell uses the OEM code page and produces mojibake when decoded as UTF-8.
- **What should happen:** Any PowerShell error (cmdlet error, `CommandNotFoundException`, or non-zero native exit code) must produce a non-zero process exit code, matching `bash -c` semantics.
- **Suggested fix:** Wrap the user script in a scriptblock or check `$?` before `$LASTEXITCODE` (and separate it cleanly from any trailing backtick with an extra newline or `& { ... }`), e.g.:
  ```powershell
  $global:LASTEXITCODE = 0
  & {
  <text>
  }
  if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }
  exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 0 })
  ```
  (Also set `[Console]::OutputEncoding = [Text.UTF8Encoding]::new()` inside a `try {} catch {}` for non-ASCII pipe output.)
- **Status:** fixed in `F14: propagate PowerShell cmdlet errors and set UTF-8 output in commandShell`

### F15. [High / Correctness] `commandSpawn()` for `cmd.exe` silently truncates multiline user commands at the first newline
- **Location:** `server/lib/shells.js:133-137`
- **Concrete input:** `commandSpawn({ id: 'cmd', file: 'C:\\Windows\\System32\\cmd.exe' }, 'npm run lint\nnpm test')`
- **What happens:** `commandSpawn()` produces `args: ['/d', '/s', '/c', '"npm run lint\nnpm test"']` with `windowsVerbatimArguments: true`. `cmd.exe` terminates command-line parsing at the first `\r` or `\n`, so `npm test` is silently dropped and never executed (a two-line check where line 1 passes and line 2 would fail will silently report PASS!). Additionally, if `sh.file` (for a custom `cmd.exe` path) contains spaces, `windowsVerbatimArguments: true` passes `argv[0]` unquoted to `CreateProcessW`, causing `cmd.exe` to misparse its own `GetCommandLineW()`.
- **What should happen:** Multiline commands run through `cmd` must either execute all lines (e.g., via a temporary `.cmd` script or joining/rejecting newlines explicitly) rather than silently discarding everything after line 1.
- **Suggested fix:** For `cmd`, if `text` contains `[\r\n]`, either reject with a clear error or write a temporary `.cmd` file (deleted on exit) / convert non-empty lines joined with `&&` (if single-shell check semantics are desired; a temp `.cmd` preserves full batch semantics including labels and `if` blocks). Also quote `file` or avoid `windowsVerbatimArguments` ambiguity when `file` has spaces.
- **Status:** fixed in `F15: reject multiline cmd.exe commands and quote spaced argv0 in commandSpawn`

### F16. [High / Correctness & Confinement] `fsp.realpath` / `fs.realpathSync` on Windows do not expand 8.3 short names (unlike `.native`)
- **Location:** `server/lib/paths.js:50, 75, 89`
- **Concrete input:** `filesRoot` resolved from `C:\Users\RUNNER~1\project` (common on Windows accounts with spaces or CI runners) and `confineDir(filesRoot, 'C:\\Users\\runneradmin\\project\\sub')` (or vice versa), or accessing `.git` via its 8.3 short name (`GIT~1`) when 8.3 name generation is enabled on the volume.
- **What happens:** Node's `fsp.realpath` and `fs.realpathSync` use the JavaScript implementation, which walks segments with `lstat`/`readlink` and **does not call `GetFinalPathNameByHandleW`**. As a result, 8.3 short names (`RUNNER~1`, `PROGRA~1`, `GIT~1`) are never canonicalized to their long names. Mixing short and long forms between `root` and `abs` causes `inside(root, real)` to return `false` (`403 fs.outsideRoot`) for valid subdirectories; conversely, callers that check segment names like `real.split(P.sep).includes('.git')` (`server/modules/harness/files.js:108`) can be bypassed via an 8.3 alias on volumes with 8.3 names enabled.
- **What should happen:** Real-path canonicalization on Windows should resolve 8.3 short names to their canonical long names.
- **Suggested fix:** Use `fsp.realpath.native` / `fs.realpathSync.native` on `win32` (falling back to JS `realpath` only if needed), paired with F3's `\\?\` / `\\?\UNC\` normalization in `inside()` so long paths returned by `GetFinalPathNameByHandleW` compare cleanly.
- **Status:** open — cannot be tested on Linux (requires NTFS 8.3 short names and `GetFinalPathNameByHandleW`); see Open section below.

### F17. [High / Correctness] `worktreeinclude.js` creates broken file-type symlinks for directory symlinks on Windows when the target does not yet exist
- **Location:** `server/lib/worktreeinclude.js:34`
- **Concrete input:** `source/local/to-dir -> cache` (the exact fixture in `server/test/platform.test.js:90`) on Windows with Developer Mode or elevation enabled, where `target/local/cache` has not been created yet.
- **What happens:** Line 34 calls `await symlink(await fsp.readlink(from), to)` with **no `type` argument**. On Windows, when `type` is omitted, Node attempts to `stat` the link target relative to `P.dirname(to)` to choose `'file'` vs `'dir'`. Because `target\local\cache` does not exist yet in the new worktree, that `stat` fails with `ENOENT` and Node defaults to `'file'`. Windows then creates `target\local\to-dir` as a **file symlink** pointing to a directory, which is unusable on Windows (`ENOTDIR`/`ERROR_DIRECTORY` on every access). Additionally, for unprivileged Windows users (no Developer Mode), passing `'junction'` for directory links pointing inside `source` would succeed without `EPERM`.
- **What should happen:** Determine the link type from `source` (where the target actually exists) via `await fsp.stat(from)` and pass `'dir'` when `real.isDirectory()`, or `'file'` otherwise.
- **Suggested fix:**
  ```js
  const targetStat = await fsp.stat(from).catch(() => null);
  const type = targetStat && targetStat.isDirectory() ? 'dir' : 'file';
  await symlink(await fsp.readlink(from), to, type);
  ```
- **Status:** fixed in `F17: pass explicit dir/file symlink type from source target in worktreeinclude`

### F18. [Medium / Correctness] `PS_INIT` clobbers `$?`, emits non-FileSystem provider paths, and uses different OSC 9;9 quoting than `CMD_INIT`
- **Location:** `server/lib/shells.js:17-28`
- **Concrete input:**
  1. Interactive PowerShell session with Starship, Oh My Posh, posh-git, or any prompt inspecting `$?`, after running a failing command (`Get-Item C:\nonexistent`).
  2. Interactive PowerShell session after running `cd HKLM:\Software` or `cd Env:\`.
  3. Comparing `PS_INIT` (`$([char]27)]9;9;"$($PWD.ProviderPath)"$([char]27)\`) against `CMD_INIT` (`$E]9;9;$P$E\$P$G`).
- **What happens:**
  1. In `PS_INIT` line 23, `"$([char]27)]9;9;`"$($PWD.ProviderPath)`"$([char]27)\\" + (& $__gd)` evaluates the left-hand string expression (including subexpressions) **before** invoking `& $__gd`, resetting `$?` to `$true`. User prompts that inspect `$?` always display success even after a failed command.
  2. `$PWD.ProviderPath` is emitted unconditionally without checking `$PWD.Provider.Name -eq 'FileSystem'`, so navigating to `HKLM:\Software` or `Env:\` emits non-filesystem paths like `HKEY_LOCAL_MACHINE\Software` as `cwd`.
  3. `PS_INIT` wraps the path in literal double quotes (`OSC 9;9;"<path>"`) while `CMD_INIT` emits it unquoted (`OSC 9;9;<path>`), contradicting the comment on line 26 (`The same for cmd.exe`) and `docs/desktop-plan.md:187` (`OSC 9;9;"<path>"`).
- **What should happen:** Preserve `$?` (and `$LASTEXITCODE`) before invoking `& $__gd`, emit OSC 9;9 only for the `FileSystem` provider, and use one consistent OSC 9;9 format between PowerShell and `cmd.exe`.
- **Suggested fix:**
  ```powershell
  function prompt {
    $ok = $?
    $p = if ($PWD.Provider.Name -eq 'FileSystem') { "$([char]27)]9;9;`"$($PWD.ProviderPath)`"$([char]27)\" } else { '' }
    $global:? = $ok # or invoke (& $__gd) first before building $p, then return "$p$out"
  }
  ```
  Invoking `$out = & $__gd` as the **first** statement inside `prompt` preserves `$?` naturally without touching automatic variables, then returns `$p + $out`. Align `CMD_INIT` to `prompt $E]9;9;"$P"$E\$P$G` (or remove quotes from `PS_INIT`) so both match the PTY parser.
- **Status:** fixed in `F18: preserve $? and FileSystem guard in PS_INIT, align OSC 9;9 quotes in CMD_INIT`

### F19. [Medium / Availability & Security] `killTree()` on `win32` spawns bare `'taskkill'` with no `child.kill()` fallback
- **Location:** `server/lib/exec.js:55-63`
- **Concrete input:** `killTree(child, { platform: 'win32' })` when `PATH` lacks `System32`, when `cwd` contains a malicious/unintended `taskkill.exe`, or when `taskkill` fails to spawn (`ENOENT`/error event).
- **What happens:** Line 59 invokes `start('taskkill', ...)` by bare name (Windows `CreateProcessW` searches the process's current working directory before `PATH` for bare names) and discards both synchronous `catch` errors and async `.on('error', () => {})` without calling `child.kill()`. The comment `/* nothing more to try */` is inaccurate: `child.kill()` calls `TerminateProcess` directly via libuv and kills at least the direct child even when `taskkill` cannot start.
- **What should happen:** Resolve `taskkill.exe` via `%SystemRoot%\System32\taskkill.exe` and fall back to `child.kill()` if spawning `taskkill` fails synchronously or emits `'error'`.
- **Suggested fix:**
  ```js
  const taskkill = P.win32.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'taskkill.exe');
  const fallback = () => { try { child.kill(); } catch (e) { /* already gone */ } };
  try { start(taskkill, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', fallback); }
  catch (e) { fallback(); }
  ```
- **Status:** fixed in `F19: resolve taskkill.exe from SystemRoot and fall back to child.kill()`

### F20. [Medium / Correctness] `hook-settings.js` relies on `.cmd` shims that do not exist in `bin/`, and `statusLineOptions()` prefers `env.HOME` over `USERPROFILE`
- **Location:** `server/lib/hook-settings.js:56, 104-125`
- **Concrete input:** Running the Node server directly on Windows (without the future desktop app's `desktop/host/win/launchers/` `.cmd` wrappers on `PATH`), or running with `HOME=/c/Users/x` inherited from Git Bash / MSYS2.
- **What happens:**
  1. `bin/` only contains extensionless `#!` scripts (`bin/ghostdev-hook`, `bin/ghostdev-statusline`). `hook-settings.js` writes bare `ghostdev-hook <session>` and `ghostdev-statusline <session>` on `win32`, which `cmd.exe` and PowerShell cannot execute without `.cmd`/`.exe` shims on `PATH`.
  2. `statusLineOptions()` computes `const home = env.CLAUDE_CONFIG_DIR || P.join(env.HOME || os.homedir(), '.claude')`. On Windows, if `HOME` is set to a POSIX MSYS path (e.g. `/c/Users/x` from Git Bash), `P.win32.join('/c/Users/x', '.claude')` resolves to `\c\Users\x\.claude` on the current drive instead of `C:\Users\x\.claude` (`os.homedir()` / `USERPROFILE`).
- **What should happen:** Either ship `bin/ghostdev-hook.cmd` / `bin/ghostdev-statusline.cmd` alongside `bin/` (or verify `whichSync('ghostdev-hook')` before omitting the warning), and prefer `os.homedir()` (or `env.USERPROFILE`) over `env.HOME` on `win32`.
- **Suggested fix:** On `win32`, use `env.USERPROFILE || os.homedir()` instead of `env.HOME || os.homedir()` in `statusLineOptions()`, and either check `which('ghostdev-hook', ...)` on `win32` or add `.cmd` wrappers so standalone Windows server runs don't silently fail hooks.
- **Status:** open — cannot be tested end-to-end on Linux (requires Windows `PATH`/`.cmd` launcher resolution and Claude Code hook execution); see Open section below.

### F21. [Low / Correctness] `cleanRel()` and `safeName()` allow Windows-illegal filename characters (`< > " | ? *` and `\x01-\x1f`), causing unhandled `EINVAL` in `resolveIn()`
- **Location:** `server/lib/paths.js:18-26, 43-47, 99-105`
- **Concrete input:** `cleanRel('dir/foo*bar', { platform: 'win32' })`, `safeName('a"b', { platform: 'win32' })`, or `resolveIn('C:\\root', 'dir/foo*bar')` on Windows.
- **What happens:** `cleanRel()` and `safeName()` accept `< > " | ? *` and ASCII control characters `\x01-\x1f` (confirmed in Node). On Windows, `fsp.lstat('C:\\root\\dir\\foo*bar')` in `resolveIn()` (line 43) fails with `EINVAL` (not `ENOENT`), so line 45 (`if (e.code !== 'ENOENT' ...) throw e;`) rethrows a raw `EINVAL` error — returning HTTP 500 instead of 400 `fs.badPath` / `fs.badName`.
- **What should happen:** Reject Windows-illegal filename characters `< > " | ? *` and `\x01-\x1f` in `cleanRel()` and `safeName()` on `win32` with 400 `fs.badPath` / `fs.badName`.
- **Suggested fix:** Reject `/[<>:"|?*\x00-\x1f]/` on `win32` in both `cleanRel()` (after splitting or directly on `rel` alongside `\\`) and `safeName()`.
- **Status:** fixed in `F21: reject Windows-illegal filename characters in cleanRel and safeName`

---

## Reviewed Without Code Defects

- **`server/lib/util.js` (`renameRetry`, `renameRetrySync`, lines 77–98):** The retry schedule (1 initial attempt + 10 retries totaling 1,000 ms on `EPERM`/`EBUSY`/`EACCES`, `win32` only; single attempt elsewhere) matches the comments and tests cleanly, and `Atomics.wait` on a `SharedArrayBuffer` works on the Node.js main thread. One operational caveat worth keeping in mind on Windows: `MoveFileExW` also returns `EPERM`/`EACCES` for non-transient failures (e.g., overwriting a read-only file or an existing directory), in which case `renameRetrySync()` will block the event loop for a full 1 second before throwing.

---

## Open (To Check on a Windows Machine)

- **F16 (`realpath.native` / 8.3 short names in `server/lib/paths.js`):** On a Windows volume with 8.3 name generation enabled (e.g. `C:\Users\RUNNER~1\...` or `.git` via `GIT~1`), verify whether switching `fsp.realpath` / `fs.realpathSync` to `.native` on `win32` expands 8.3 short names cleanly, whether any callers break on `\\?\` / `\\?\UNC\` prefixes returned by `GetFinalPathNameByHandleW` (`inside()` now normalizes them via F3), and whether network shares / subst drives / symlinks need a fallback to JS `realpath`.
- **F20 (`.cmd` shims and `HOME` vs `USERPROFILE` in `server/lib/hook-settings.js`):** On Windows, verify how Claude Code invokes `SessionStart` and `statusLine` commands (through `cmd.exe`, PowerShell, or Git Bash), confirm whether standalone server runs need `bin/ghostdev-hook.cmd` and `bin/ghostdev-statusline.cmd` on `PATH` (alongside the desktop host launchers), and check `statusLineOptions()` when Git Bash / MSYS2 sets `HOME=/c/Users/...` alongside `USERPROFILE`.
