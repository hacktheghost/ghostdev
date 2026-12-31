# Accounts and usage limits

Settings > Agents and accounts > **AI accounts** shows, for every agent CLI, whether you are signed in and as whom, and lets you sign in, sign out, add accounts or use an API key.

## Signing in

ghostdev has no sign-in of its own with Anthropic, OpenAI, Google or anybody else. **Sign in** opens a terminal that runs the CLI's own command, for example `claude auth login`, and a card next to it with what that command prints for you:

1. **Open the sign-in page.** The address is offered as a link only when it belongs to that provider (`links` in `server/lib/account-catalog.js`). Any other address stays in the terminal, for you to judge.
2. Depending on the CLI, **type a code on the page**, or **copy a code from the page into the terminal**. The card never asks for one.
3. The card says when the CLI reports that you are signed in.

From a phone or another computer choose "On this device or any other". "On the computer ghostdev runs on" lets the CLI open a browser there, which only helps if you sit at it. If a page ends at `localhost` and does not load, it tried to reach the CLI on your device instead of the server: use the code, or sign in again with the first option.

Agents without a sign-in command (Gemini CLI, opencode, Qwen Code, Pi) open their program; the card says what to type. Qwen Code reports whether a sign-in of its chosen kind is saved (from its settings and sign-in file, never their contents); Pi says whether one is saved at all. Gemini CLI and opencode cannot tell whether you are signed in, and the page then says so.

## Several accounts

Claude Code, Codex, Qwen Code (`QWEN_HOME`) and Pi document a variable that moves their whole configuration. **Add another account** makes a folder for it under `~/.ghostdev/accounts/` and signs in there. That account has its own settings, MCP servers and conversation history as well. New sessions use the selected account; running ones, and those restored after a reboot, keep theirs. Removing an account deletes its folder.

## API keys

For Claude Code, Antigravity CLI and Gemini CLI a key can be used instead of a sign-in. **A key is billed for every use, separately from a subscription.** ghostdev:

- keeps it in `~/.ghostdev/secrets/api-keys.json`, readable only by your user;
- puts it in the environment of that agent's sessions, through a file of the same permissions that lasts as long as the session;
- never shows it again: the page and the API give the last four characters;
- does not serve those folders through the file explorer.

Programs in your sessions run as your user and can read what you can, including that file. Deleting a key removes the files; a session that is already running keeps it in memory until it ends.

Qwen Code also takes a key, but only together with a base URL and a model (`OPENAI_API_KEY` + `OPENAI_BASE_URL` + `OPENAI_MODEL`), which one stored key does not capture; no key form is offered for it. Set those in the environment, or use `/auth` inside the program.

## Services billed by the token

DeepSeek, Kimi, OpenRouter, a local Ollama and others are not accounts of a CLI: they are [model providers](providers.md), in **Settings > Model providers**, with their own key, balance, caps and meter. Each is an agent of its own and does not touch the accounts on this page.

## Limits

The top bar has a meter per service with the limit that will stop you first. Click it for all of them, with their resets, a warning when the pace so far would use one up early, and where the numbers come from.

**The limit of one model, such as Fable, has no percentage.** Claude Code only reports the five-hour and weekly windows. ghostdev learns of a model's limit when a session it started is stopped by it, and shows it as reached until its reset, or until a turn with that model ends well. A limit reached outside ghostdev is not seen. While one is reached, the dialogs that start agents warn about that model and offer the others, and every list of models marks it with its reset.

Codex's numbers come from `codex app-server`, asked every five minutes while the interface is open; `GHOSTDEV_CODEX_USAGE=off` turns that off.

Qwen Code shows the **weekly limit** of a Qwen Subscription only on its own `/usage` screen, so ghostdev opens that screen in a hidden terminal, reads the percentage and the reset, and closes it. This takes a few seconds and calls no model. It happens every 10 to 30 minutes while the interface is open, so the row says when it was read, and says that it may have changed when that is more than 45 minutes ago. How many full resets you have available is not told by Qwen Code; the panel links to your account for that.

It also keeps its own usage records under `~/.qwen/usage/`, and ghostdev reads them (never a credential). The **quota windows** the CLI wrote from the service's answers are shown as reported. The **requests and tokens of today** are counted here from its request ledger and labelled as counted, not reported: a subscription's limit is weekly. A session that stops on a quota error marks the limit **reached** until its reset, or until a later request succeeds. The free tier published in 2025 (2,000 requests a day, 60 a minute) was discontinued on 2026-04-15; its daily number is used only as a labelled estimate for legacy free-tier records. `GHOSTDEV_QWEN_USAGE=log` reads only these records and never starts Qwen Code; `off` turns all of it off. Sources and file shapes: [research/qwen-usage.md](research/qwen-usage.md).

Commands and sources per agent: [research/agent-auth.md](research/agent-auth.md). API: [api.md](api.md#accounts).
