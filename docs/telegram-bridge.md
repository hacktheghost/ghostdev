# Telegram bridge — talk to Claude Code from your phone

An optional module (`telegram/bot.js`) that connects a Telegram bot to the Claude Code CLI
on the machine running ghostdev. Any text you send to your bot runs headless
(`claude -p`) in a configurable working directory, and the answer comes back as a reply.
The conversation **continues across messages** (`--resume`) until you send `/new` — so it
feels like a chat with the same Claude session you'd have in a terminal tab.

```
you (Telegram) ──▶ bot.js (long polling) ──▶ claude -p --resume <session>
                                   ◀── reply (chunked) ◀── JSON result
```

## Security — read this first

**This is remote command execution on your machine, by design.** Anyone who can make the
bridge run a prompt can make Claude read files and (depending on the permission mode) run
commands as the service user. The controls:

- **Chat-id allowlist** (`GHOSTDEV_TELEGRAM_CHAT_IDS`): messages from any other chat are
  ignored and audit-logged (`DENIED chat=…` in the journal). Telegram user ids can't be
  spoofed toward bots, so the allowlist is the perimeter — **as long as the bot token
  stays secret**. Treat the token like an SSH private key; rotate it with @BotFather if
  it ever leaks.
- **Permission mode** (`GHOSTDEV_TELEGRAM_PERMISSION_MODE`):
  - *(unset)* — Claude's default headless behavior: reads work, most write/exec tools are
    blocked. Good for Q&A over your files.
  - `acceptEdits` — file edits allowed, commands still gated.
  - `bypassPermissions` — Claude can run **any tool or command unattended**. Only enable
    this if you're the only allowlisted chat and you understand that a leaked bot token
    then equals a shell on the box.
- The bot token is **stripped from the Claude session's environment**, so a prompt can't
  ask Claude to print it.
- One run at a time (FIFO queue), with a timeout (`GHOSTDEV_TELEGRAM_TIMEOUT_MIN`,
  default 30 min) and `/stop` to abort.
- Every run is logged to the journal: chat id, cwd, session, first 120 chars of the
  prompt, exit code, duration.

## Setup

1. Create a bot with [@BotFather](https://t.me/BotFather) → you get the **token**.
2. Get your numeric **chat id** (message [@userinfobot](https://t.me/userinfobot), or
   `curl https://api.telegram.org/bot<TOKEN>/getUpdates` after texting your bot).
3. Configure:

**Docker** — set the vars in `.env` (see `.env.example`) and `docker compose up -d`.
The entrypoint starts the bridge automatically when a token is present. Note: `claude`
must be logged in inside the container (open a terminal tab, run `claude`, log in once —
the login persists in the home volume).

**Native** — either pass the flags to the installer:

```bash
sudo ./install/install.sh --user youruser --telegram-token '123456:AA...' --telegram-chat '111111111'
```

which installs `/opt/ghostdev-telegram/bot.js`, writes the secrets to
`/etc/ghostdev-telegram.env` (mode 0600) and enables `ghostdev-telegram.service` — or do
the same by hand. Extra knobs (workdir, permission mode, language, model…) go in
`/etc/ghostdev-telegram.env` too; see `.env.example` for the full list.

Only **one** process may long-poll a bot token at a time. If the journal shows
`409 Conflict`, something else (an old bot, another instance) is polling the same token.
A webhook left on the token is cleared automatically at startup.

## Usage

Send any text → Claude answers. Long tasks show a "Working…" placeholder, a typing
indicator, and periodic elapsed-time updates. Replies longer than a Telegram message are
split into chunks (capped — the full text is always in the session, visible from the
terminal via `claude --resume`).

| Command | Effect |
|---|---|
| `/new` | Start a fresh conversation |
| `/cwd <path>` | Change working directory (also starts fresh); `/cwd` alone shows it |
| `/stop` | Abort the current run and clear the queue |
| `/status` | Busy/idle, queue length, cwd, session, permission mode, uptime |
| `/help` `/start` | Usage |

The bridge's own strings speak `en` or `es` (`GHOSTDEV_TELEGRAM_LANG`); Claude itself
answers in whatever language you write.

State (per-chat session id, cwd, poll offset) persists in `~/.ghostdev-telegram.json`,
so conversations survive restarts. If a saved session can't be resumed (e.g. cleaned up),
the bridge retries the same prompt once on a fresh session automatically.

## Troubleshooting

- **No answer at all** → `journalctl -u ghostdev-telegram -f` (native) or
  `docker logs ghostdev` (Docker). A `DENIED chat=…` line means your chat id isn't in the
  allowlist — that line tells you the right id.
- **`409 Conflict`** → another poller on the same token (see above).
- **`Claude run failed` / spawn errors** → the service user must have `claude` on PATH
  and be logged in (`claude` interactively once as that user).
- **Timeouts on big tasks** → raise `GHOSTDEV_TELEGRAM_TIMEOUT_MIN`.
