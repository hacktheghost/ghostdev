# Telegram bridge

`telegram/bot.js` connects a Telegram bot to Claude Code on the ghostdev machine. A message to the bot runs `claude -p` in a working directory and the answer comes back as a reply. The conversation continues across messages until `/new`.

It is off unless a bot token is configured.

## Security

This is remote command execution by design. Whoever can make the bot run a prompt can make Claude read files and, depending on the permission mode, change them and run commands as the bot's user.

- **Allowlist.** Only chats in `GHOSTDEV_TELEGRAM_CHAT_IDS` are served. In a group or channel, the sender's own ID must be in the list too, so allowlisting a group does not open it to all members. Refused messages are logged as `DENIED`.
- **Token.** Anyone holding the token can read what is sent to the bot and write as it. Keep it secret and rotate it with @BotFather if it leaks. It is removed from the environment of the Claude run, but Claude runs as the same user and could read it from the bot's `/proc/<pid>/environ`. Do not treat it as hidden from Claude.
- **Permission mode** (`GHOSTDEV_TELEGRAM_PERMISSION_MODE`, default `default`). It is always passed to `claude`, so the default mode configured in your Claude settings does not apply to bot runs. In `default`, anything that would need approval is refused and the reply names the blocked tools. `acceptEdits` allows file edits. `bypassPermissions` lets Claude run anything unattended: a leaked token or a compromised Telegram account then means a shell on the machine. `auto`, `manual`, `dontAsk` and `plan` are passed through; see the Claude Code documentation. An unknown value falls back to `default` with a warning.
- **What leaves the machine.** Replies, `/peek`, `/sessions` and notifications send file contents and screen text to Telegram.
- **Groups read everything.** The sender check decides who may give orders, not who may read. Replies and notifications, screen excerpts included, are posted to every chat in the list, so in a group every member sees them, allowed or not. List a group only if all of its members may see what your terminals show.
- Each run is logged with chat ID, directory, session and the first 120 characters of the prompt.

## Setup

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token.
2. Find your numeric chat ID: send the bot a message and open `https://api.telegram.org/bot<TOKEN>/getUpdates`, or ask a bot such as @userinfobot.
3. Make sure `claude` is installed and logged in for the user that will run the bot.

**Docker.** Set `GHOSTDEV_TELEGRAM_TOKEN` and `GHOSTDEV_TELEGRAM_CHAT_IDS` in `.env` and run `docker compose up -d`. Log in to Claude once from a web terminal tab.

**Native.**

```bash
sudo ./install/install.sh --user youruser \
  --telegram-token-file /root/telegram-token --telegram-chat '111111111'
```

The file holds the token on its first line; delete it afterwards. The installer also reads the token from the variable `GHOSTDEV_INSTALL_TELEGRAM_TOKEN` (`sudo --preserve-env=GHOSTDEV_INSTALL_TELEGRAM_TOKEN ./install/install.sh ...`). `--telegram-token '123456789:your-token'` still works, but while the installer runs any user of the machine can read it in the process list, and it stays in the shell history and the sudo log.

This installs `/opt/ghostdev-telegram/`, writes `/etc/ghostdev-telegram.env` (mode 0600) and enables `ghostdev-telegram.service`. Put other settings in that file and run the installer again, or `sudo systemctl restart ghostdev-telegram`.

All settings are listed in [`.env.example`](../.env.example).

## Commands

| Command | Effect |
|---|---|
| `/new` | Start a new conversation |
| `/cwd <path>` | Change the working directory and start a new conversation. Without a path, show it |
| `/stop` | Stop the current run and clear the queue |
| `/status` | State, queue, directory, session, permission mode, model, notifications, uptime |
| `/sessions` | tmux sessions of the web terminal with their state |
| `/peek <session>` | Last lines of a session |
| `/help`, `/start` | Help |

Edited messages are ignored.

## Runs and replies

- One run at a time, in order of arrival across all allowed chats. A run is stopped after `GHOSTDEV_TELEGRAM_TIMEOUT_MIN` minutes (default 30), together with the processes it started.
- While a run is in progress, a status message shows the minutes elapsed and the current tool.
- Replies are sent as formatted messages, falling back to plain text. A reply longer than eight messages is also attached as `reply.md`.
- **Photos and documents** up to 20 MB are saved to `<workdir>/.ghostdev-inbox/` and passed to Claude with the caption as the prompt. Files older than 24 hours are deleted when the next file arrives. Each photo of an album is a separate run.

## Notifications

Set `GHOSTDEV_TELEGRAM_NOTIFY=true` to get a message when a web terminal session needs you (a permission request or a question) or stops with an error. A turn that simply finishes is not announced unless you also set `GHOSTDEV_TELEGRAM_NOTIFY_FINISHED=true`; even then, not for crew members reporting to another agent, nor for a session that is open on your screen. The bot asks the backend every 10 seconds. It notifies when a session that had been working for at least `GHOSTDEV_TELEGRAM_NOTIFY_AFTER_SEC` seconds (default 60) is in one of those states and still is at the next check. The message includes the last lines of the screen and goes to every allowed chat.

**Files an agent asks for.** With the same setting on, a request made with `ghostdev files request` ([files-drop.md](files-drop.md)) is sent to you too: which session asks, what for, the kinds it accepts, and a link to the app if `GHOSTDEV_TELEGRAM_APP_URL` is set (the address you open ghostdev at; the bot cannot know it).

- **Reply to that message** with a photo or a document and the agent gets it. The caption goes along as a note, and an album counts as one answer. The file goes through the server's own API, with its checks and limits (`GHOSTDEV_DROP_MAX_MB` and the others), and is not run as a prompt.
- Telegram does not let a bot download more than 20 MB. For a larger file the bot says so, with the link.
- A photo arrives as Telegram's JPEG. Send it as a file to keep the original.
- A file of another kind than asked for, or more files than asked for, is refused. "Send anyway" and declining are only in the app.
- Whoever may give the bot orders may answer. The text of the request is the agent's: do not send a password because it asks for one.

Permission notifications have buttons `1`, `2`, `3` and `Esc` that type that key into the session. **Pressing one can approve a command**, so read the excerpt, or use Peek. A button works once, and only while the same prompt is still waiting.

State detection is heuristic ([claude-status.md](claude-status.md)).

## Agent notifications (`ghostdev notify`)

An agent or crew lead inside a workspace can send you a message or attach files without ever seeing the bot token:

```bash
ghostdev notify "Build passed on feat-auth" --file screenshots/result.png --file summary.txt
```

- **How it works.** `ghostdev notify` posts to `/agent/notify` on the local ghostdev server using its session token. The server validates the request and writes an entry to `<GHOSTDEV_STATE_DIR>/telegram-outbox/`. `ghostdev-telegram` watches that directory, sends the message and files to Telegram, and writes the delivery status back so the CLI reports sent or failed. If the Telegram service is not installed or not running, the CLI says so immediately instead of waiting.
- **Private chats only.** Unlike session alerts, agent notifications are sent only to allowlisted private chats (positive numeric IDs) and **never** to groups or channels.
- **Files.** Only regular files inside the calling session's workspace, `GHOSTDEV_FILES_ROOT` or another allowed folder (after resolving symlinks; protected state files are excluded), up to `GHOSTDEV_TELEGRAM_MAX_FILE_MB` MB (default `20`, Telegram's hard maximum is `50`), at most 5 files per call. Images (`.jpg`, `.jpeg`, `.png`, `.webp`) up to 10 MB are sent as photos (falling back to documents if Telegram rejects dimensions); larger images and other files are sent as documents. The bot re-checks every path and refuses symlinks in the outbox itself.
- **Limits and opt-out.** Text is capped at 4000 characters. Rate-limited per session (`GHOSTDEV_TELEGRAM_NOTIFY_PER_SESSION`, default `10`/hour) and across all sessions (`GHOSTDEV_TELEGRAM_NOTIFY_PER_HOUR`, default `30`/hour). Set `GHOSTDEV_TELEGRAM_AGENT_NOTIFY=false` to disable the feature in both the server and the bot.

## State and restarts

Conversations, working directories and the queue are kept in `~/.ghostdev-telegram.json` (mode 0600). A run interrupted by a restart is reported and not run again. If a saved conversation no longer exists, the prompt is retried once in a new one.

## Troubleshooting

Logs: `journalctl -u ghostdev-telegram -f` (native) or `docker logs ghostdev` (Docker).

- No reply: look for `DENIED chat=...`, which shows the ID to allow.
- `409`: another process is polling with the same token.
- "Cannot run claude": the bot's user needs `claude` on its PATH (`~/.local/bin`, `/usr/local/bin`, `/usr/bin`) or `GHOSTDEV_TELEGRAM_CLAUDE_BIN`.
- Long tasks time out: raise `GHOSTDEV_TELEGRAM_TIMEOUT_MIN`.
