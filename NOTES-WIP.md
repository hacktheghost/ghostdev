# WIP: agent CLI versions, updates and installation (task yg19dwsl)

Paused on 2026-12-29 for a machine restart. The task is **not finished** and has not been reported. Delete this file before the final commit.

## Done

- **Declarative field** `setup` on every built-in agent in `server/lib/agents.js`: `version` (arguments that print the installed version), `latest` (`{ npm: <package> }` or `null`), `install` and `update` (one command line, or `{ posix, win32 }`). `agents.locate()` and `agents.builtins()` were added for the new module.
- **`server/lib/agent-versions.js`**: `GET /agents/versions` (installed, latest, `update`, the install and update command of this platform) and `POST /agents/setup { id, action }`, wired in `app.js` and `routes-work.js`.
  - Installed versions are cached 5 minutes with a 5 second limit per CLI; `?refresh=1` reads them again.
  - The latest version is a plain `GET <registry>/<package>/latest` to `registry.npmjs.org`, cached 6 hours (15 minutes after a failure), 5 second limit, 512 KB cap, no redirects, only an `accept` header. Only installed agents are looked up.
  - `GHOSTDEV_AGENT_UPDATES=off` stops the lookups. `GHOSTDEV_AGENT_REGISTRY` is honoured only for `http://` loopback addresses (tests and the UI stack).
  - `POST /agents/setup` opens a session `g-setup-<id>` with the default shell and types the command **without Enter**. Commands containing `sudo`, `doas` or `runas` are never offered.
- **Tests** `server/test/agent-versions.test.js`: 8 pass, with stand-in CLIs and a loopback registry.
- **Web**: `web/js/settings/agent-setup.js` (confirmation dialog showing the command, then the terminal), version chip, update notice and Install/Update button in the agents dialog (`web/js/settings/agents.js`), "Check again", the registry note, and the first-run offer in the sidebar (`#side-empty-agents`, `#side-empty-install`). Strings in EN/ES/PT/FR; three new error codes in `web/js/orch/codes.js`, `web/js/i18n/core-codes.js` and its test (`node --test web/js/orch/test/`: 39 pass).
- **QA stack**: `scripts/ui-stack.sh --fake-clis` (stand-in `claude` 2.1.0, `codex`, `agy`, loopback registry answering 2.2.0) and `--no-clis` (no agent CLI on PATH), documented in `docs/qa/README.md`.

## Sources for the catalogue (fetched 2026-12-29, plus docs/research/agent-clis.md)

| Agent | Version | Latest | Install | Update |
|---|---|---|---|---|
| Claude Code | `--version` (setup docs) | npm `@anthropic-ai/claude-code` | claude.ai install script, `.ps1` on Windows | `claude update` |
| Codex | `--version`: **from source only** (clap `version` attribute in `codex-rs/cli/src/main.rs`), not on a documentation page | npm `@openai/codex` | chatgpt.com install script, `.ps1` | `codex update` (CLI reference) |
| Gemini CLI | `--version` (cli-reference) | npm `@google/gemini-cli` | `npm install -g @google/gemini-cli` | `npm install -g @google/gemini-cli@latest` (README). The reference also lists `gemini update`; yesterday's research did not find it, so it is not used |
| opencode | `--version` (troubleshooting page) | npm `@opencode/cli` | opencode.ai/v2/install script; nothing for Windows (ZIP only) | `opencode upgrade` (**source only**, not in the docs pages) |
| Copilot CLI | `copilot version` | npm `@github/copilot` | gh.io/copilot-install script; `winget install GitHub.Copilot` | `copilot update` |
| Qwen Code | `--version` (from yesterday's research, **not re-confirmed today**) | npm `@qwen-code/qwen-code` | `npm install -g @qwen-code/qwen-code@latest` | same command (no update command documented) |
| Kiro CLI | `--version` | none (no public registry found) | cli.kiro.dev script, `.ps1` | `kiro-cli update` |
| Pi | `--version` | npm `@earendil-works/pi-coding-agent` | pi.dev script, `.ps1` | `pi update` |
| Antigravity CLI | `--version` | none | antigravity.google/cli script, `.ps1` | `agy update` |

## Still to do

1. **Screenshots**: the last screenshot run was interrupted. Rerun, look at them, and save into `docs/qa/img/` (`agent-versions-1440/390`, `agent-setup-confirm-1440/390`, `agent-first-run-1440/390`):
   ```sh
   scripts/ui-stack.sh --fake-clis --open -- node scripts/ui-shot.mjs --width 1440,390 --allow 'tty/ticket 501' \
     --eval 'document.querySelector("#set-agents").click()' --wait '.agent-setup-btn' --sleep 300 --out /tmp/agent-versions
   scripts/ui-stack.sh --no-clis --open -- node scripts/ui-shot.mjs --width 1440,390 --allow 'tty/ticket 501' \
     --wait '#side-empty-install' --out /tmp/agent-first-run
   ```
   A first pass at 1440 px looked right. At 390 px the rows wrapped badly; the fix (name on its own line under 480 px, only the "update available" button is primary) is in this commit but **has not been looked at yet**.
2. Check in the browser that confirming opens the terminal tab and closes the agents dialog (`--click '.agent-setup-btn[data-agent=kiro]' --click '#agent-setup-ok'`, then `api/sessions/peek?s=g-setup-kiro`). **Never send Enter to that session.**
3. Check that `--no-clis` really hides every CLI and shows the first-run offer; check the `ui-stack.sh --help` line range (`sed -n '2,25p'`).
4. Docs in English: a new `docs/agent-updates.md` (the table above, privacy of the lookup, the no-Enter rule), rows in `docs/configuration.md` (`GHOSTDEV_AGENT_UPDATES`; `GHOSTDEV_AGENT_REGISTRY` among the test-only variables) and `docs/api.md` (`GET /agents/versions`, `POST /agents/setup`). The comment in `agents.js` already points at `docs/agent-updates.md`.
5. A small web test for `setupOf` and `noAgentInstalled` (pure functions in `web/js/settings/agent-setup.js`; `web/js/settings/` has no `package.json` with `"type": "module"` yet).
6. Full suite `cd server && node --test`, the web tests, clean tree, then `ghostdev report`.

## To tell the lead in the report

- **Incident during testing.** An early version of the test pressed Enter in the setup terminal. That terminal is a login shell, `/etc/profile` reset its PATH, so the line `claude update` most likely reached the real `/usr/local/bin/claude` once (with a temporary HOME) instead of the stand-in. Checked afterwards: `claude --version` is still 2.1.358, the root-owned binary keeps its 00:37 timestamp, nothing new is in `~/.local/bin` (that folder's own timestamp changed at 09:19:00, cause not established). The test no longer presses Enter.
- The brief says "Agent setup"; the version UI went into the **Agents dialog** (Settings > Manage agents), which is where installed/not installed is already shown. The panel titled "Agent setup" is the per-project harness manager (rules, skills, hooks).
- `server/lib/stats.js` `cliVersion` was left as it is.
- The npm version of Claude Code is used as "latest" also for native installs; the two channels were not compared.
