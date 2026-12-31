#!/usr/bin/env bash
# Start a throwaway ghostdev for looking at the interface: temporary HOME, state directory
# and files root, the server as its own gateway (GHOSTDEV_WEB_ROOT, GHOSTDEV_ENTER_KEY) on a
# free loopback port, and a tmux server of its own (private TMUX_TMPDIR), so that nothing
# reaches the sessions of a real ghostdev on this machine.
#
#   scripts/ui-stack.sh [options]              print the URL, stay up until Ctrl-C or TERM
#   scripts/ui-stack.sh [options] -- CMD...    run CMD with UI_STACK_URL set, then stop
#
# Options:
#   --fake-usage   usage limits for every meter: a Claude record in the state, with the limit
#                  of one model reached, a stand-in `agy` on PATH, a stand-in `qwen` whose
#                  /usage screen shows a plan (75% used) and Qwen usage records in the temporary home, and with --fake-clis a stand-in `codex app-server`
#   --calm-usage   --fake-usage without a limit reached (the pictures of README.md)
#   --fake-host    a stand-in Proxmox node under this VM (GHOSTDEV_HOST_STATS_MODULE): a hot CPU
#                  to show the trouble colours, with load, uptime, temperature and this guest
#   --fake-load    the resource guard is on and reads what UI_STACK_LOAD says (a JSON file, see
#                  GHOSTDEV_GUARD_FAKE in docs/machine-guard.md; written as a calm 16 GB machine), so that a
#                  check can put it under pressure without any. Otherwise the guard is off here:
#                  how busy this machine is must not decide what the interface shows
#   --fake-agent   GHOSTDEV_FAKE_AGENT=1: the test suite's stand-in agent is offered
#   --fake-clis    stand-in `claude`, `codex` and `agy` that print a version and play their
#                  sign-in (claude and codex signed out, agy signed in; nothing real), and a
#                  registry on loopback that knows a newer `claude`; no agent CLI of this
#                  machine is looked for and the public registry is never asked
#   --fake-provider  a stand-in model provider on loopback (server/test/helpers/fake-provider.js;
#                  UI_STACK_PROVIDER, its key in UI_STACK_PROVIDER_KEY), which the catalog of
#                  model providers points at instead of the real ones, and a stand-in `claude` and
#                  `qwen` that ask it (provider-cli.js). Nothing paid can be reached from here
#   --fake-npm     a machine on which `npm install -g` fails: stand-in Node 20.19.2 and npm 9.2.0
#                  whose global folder belongs to root, and a registry and a nodejs.org on
#                  loopback (server/test/helpers/fake-npm.js). Nothing real is installed
#   --fake-ssh     a stand-in for ssh (server/test/helpers/fake-ssh.js): any address leads to a second
#                  "machine" in this stack's folder (UI_STACK_SSH_DIR), with a home and a tmux of
#                  its own. ~/.ssh is not touched and nothing goes out
#   --no-clis      no agent CLI is found at all (the first-run offer to install one)
#   --demo         a small git repository with changes in the files root (demo/)
#   --desktop      the server believes the desktop application started it (GHOSTDEV_DESKTOP_VERSION,
#                  no update checks): what only the application shows
#   --updates PACKAGE  the same, installed as PACKAGE (windows-x64, linux-x64-appimage, linux-x64-deb,
#                  linux-x64-rpm) and just updated from 0.0.9. It asks an update server the check
#                  starts itself, on UI_STACK_UPDATE_PORT, and accepts the key in the file
#                  UI_STACK_UPDATE_KEY. "none": a build that has no update server yet
#   --preview      the preview proxy on a second free loopback port (UI_STACK_PREVIEW_ORIGIN),
#                  so the preview browser can show ports of a workspace
#   --open         no entry key: any local program may open the address, any number of
#                  times (several ui-shot runs against one stack)
#   --auth         the built-in sign-in on (GHOSTDEV_AUTH=password), with a password made here:
#                  UI_STACK_USER and UI_STACK_PASSWORD say what to type. With --ttyd the proxy
#                  asks the server before /tty, as nginx does
#   --sso          people signed in by a proxy (GHOSTDEV_AUTH=proxy), on the path of a real install:
#                  a stand-in identity proxy (scripts/ui-sso-proxy.mjs), a real nginx of this
#                  stack with the site install.sh renders, ttyd and the server. Implies --ttyd;
#                  the owner is UI_STACK_USER, /sso/as?user=NAME signs in as NAME, and
#                  UI_STACK_NGINX is nginx itself, which a client could reach on a LAN
#   --relay        a relay of its own (relay/server.js) on a free loopback port, and remote access
#                  through it (UI_STACK_RELAY, and UI_STACK_RELAY_PID to take it down)
#   --host-terminal  terminals of the session host instead of tmux: needs GHOSTDEV_HOST_BIN
#   --ttyd         real terminals: ttyd attached to this stack's tmux with config/tmux.conf, and
#                  a small proxy in front that puts it at /tty/ (UI_STACK_ORIGIN is the proxy)
#   --publisher FILE  who publishes ghostdev, instead of server/data/publisher.json (Settings, About)
#   --label NAME   what this stack calls itself (default: ui-stack)
#   --keep         keep the temporary folder on exit
#
# Everything started here is stopped on exit: the server, the tmux server, the folder.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FAKE_USAGE=0 CALM_USAGE=0 FAKE_AGENT=0 DEMO=0 DESKTOP=0 KEEP=0 OPEN=0 PREVIEW=0 FAKE_CLIS=0 NO_CLIS=0 AUTH=0 RELAY=0 HOST_TERMINAL=0 TTYD=0 SSO=0 FAKE_NPM=0 FAKE_PROVIDER=0 LABEL=ui-stack PUBLISHER="" FAKE_HOST=0 FAKE_SSH=0 FAKE_LOAD=0 UPDATES=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --fake-usage) FAKE_USAGE=1 ;;
    --calm-usage) FAKE_USAGE=1 CALM_USAGE=1 ;;
    --fake-host) FAKE_HOST=1 ;;
    --fake-load) FAKE_LOAD=1 ;;
    --fake-agent) FAKE_AGENT=1 ;;
    --fake-clis) FAKE_CLIS=1 ;;
    --no-clis) NO_CLIS=1 ;;
    --fake-ssh) FAKE_SSH=1 ;;
    --fake-npm) FAKE_NPM=1 ;;
    --fake-provider) FAKE_PROVIDER=1 ;;
    --demo) DEMO=1 ;;
    --desktop) DESKTOP=1 ;;
    --updates) UPDATES="${2:?--updates needs a package}" DESKTOP=1; shift ;;
    --preview) PREVIEW=1 ;;
    --open) OPEN=1 ;;
    --auth) AUTH=1 ;;
    --sso) SSO=1 TTYD=1 ;;
    --relay) RELAY=1 ;;
    --host-terminal) HOST_TERMINAL=1 ;;
    --ttyd) TTYD=1 ;;
    --keep) KEEP=1 ;;
    --publisher) PUBLISHER="${2:?--publisher needs a file}"; shift ;;
    --label) LABEL="${2:?--label needs a name}"; shift ;;
    --) shift; break ;;
    -h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) echo "ui-stack: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
for tool in node tmux git; do
  command -v "$tool" >/dev/null 2>&1 || { echo "ui-stack: $tool not found on PATH" >&2; exit 1; }
done
[[ "$TTYD" -eq 0 ]] || command -v ttyd >/dev/null 2>&1 || { echo "ui-stack: --ttyd needs ttyd on PATH" >&2; exit 1; }
# Debian keeps nginx in /usr/sbin, which a user's PATH may not have.
NGINX="$(command -v nginx || echo /usr/sbin/nginx)"
[[ "$SSO" -eq 0 || -x "$NGINX" ]] || { echo "ui-stack: --sso needs nginx" >&2; exit 1; }
[[ "$SSO" -eq 0 || "$AUTH" -eq 0 ]] || { echo "ui-stack: --sso and --auth are two ways of signing in" >&2; exit 2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ghostdev-ui-stack.XXXXXX")"
TMP_HOME="$WORK/home" STATE_DIR="$WORK/state" FILES_ROOT="$WORK/files" TMUX_DIR="$WORK/tmux" BIN_DIR="$WORK/bin"
mkdir -p "$TMP_HOME" "$FILES_ROOT" "$BIN_DIR"
mkdir -m 0700 -p "$STATE_DIR" "$TMUX_DIR"
TMUX_SOCKET=""

SERVER_PID="" REGISTRY_PID="" RELAY_PID="" HOST_PID="" TTYD_PID="" PROXY_PID="" NGINX_PID="" PROVIDER_PID=""
CLEANED=0
cleanup() {
  local rc=$?
  [[ "$CLEANED" -eq 1 ]] && return
  CLEANED=1
  trap - EXIT INT TERM
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 50); do kill -0 "$SERVER_PID" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  [[ -z "$RELAY_PID" ]] || kill -TERM "$RELAY_PID" 2>/dev/null || true
  [[ -z "$PROVIDER_PID" ]] || kill -TERM "$PROVIDER_PID" 2>/dev/null || true
  [[ -z "$HOST_PID" ]] || kill -TERM "$HOST_PID" 2>/dev/null || true
  [[ -z "$PROXY_PID" ]] || kill -TERM "$PROXY_PID" 2>/dev/null || true
  [[ -z "$NGINX_PID" ]] || kill -TERM "$NGINX_PID" 2>/dev/null || true
  [[ -z "$TTYD_PID" ]] || kill -TERM "$TTYD_PID" 2>/dev/null || true
  [[ -z "$REGISTRY_PID" ]] || kill -TERM "$REGISTRY_PID" 2>/dev/null || true
  [[ "$FAKE_SSH" -eq 0 ]] || node "$ROOT/server/test/helpers/fake-ssh.js" --cleanup "$WORK/ssh" || true
  # Only this stack's private tmux server (derived from STATE_DIR, inside TMUX_DIR).
  if [[ -n "$TMUX_SOCKET" && "$TMUX_SOCKET" != "default" ]]; then
    TMUX_TMPDIR="$TMUX_DIR" tmux -L "$TMUX_SOCKET" kill-server 2>/dev/null || true
  fi
  [[ "$KEEP" -eq 1 ]] || rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT INT TERM

# Nothing of an outer ghostdev or tmux may leak in.
unset TMUX TMUX_PANE GHOSTDEV_TMUX_SOCKET GHOSTDEV_TMUX_USER GHOSTDEV_HOST_ENDPOINT GHOSTDEV_HOST_TOKEN \
  GHOSTDEV_HOST_TOKEN_FILE GHOSTDEV_BASIC_AUTH GHOSTDEV_PREVIEW_ORIGIN GHOSTDEV_PREVIEW_PORT \
  GHOSTDEV_RELAY_URL GHOSTDEV_RELAY_TOKEN GHOSTDEV_RELAY_PAGE_URL GHOSTDEV_RELAY_TARGET \
  GHOSTDEV_TELEGRAM_TOKEN TELEGRAM_BOT_TOKEN GHOSTDEV_PROXMOX_ENABLED GHOSTDEV_WORKTREES_DIR GHOSTDEV_EXTRA_ROOTS \
  GHOSTDEV_TERMINAL GHOSTDEV_URL GHOSTDEV_WS GHOSTDEV_TOKEN GHOSTDEV_SESSION \
  GHOSTDEV_WORKSPACE GHOSTDEV_API GHOSTDEV_CLI GHOSTDEV_SKILL GHOSTDEV_AGENT_HINT \
  GHOSTDEV_GUARD_MEM_MB GHOSTDEV_GUARD_LOAD GHOSTDEV_GUARD_DISK_MB GHOSTDEV_GUARD_HEAVY GHOSTDEV_HEAVY \
  GHOSTDEV_HOST_STATS_MODULE GHOSTDEV_FAKE_AGENT GHOSTDEV_AGENT_REGISTRY GHOSTDEV_AGENT_UPDATES GHOSTDEV_SOFTWARE_EVERY_MS \
  GHOSTDEV_DESKTOP_VERSION GHOSTDEV_DESKTOP_PACKAGE GHOSTDEV_UPDATE_URL GHOSTDEV_DEFAULT_SHELL GHOSTDEV_AGENT_PATH GHOSTDEV_PROVIDERS_ORIGIN GHOSTDEV_FAKE_LOG_DIR GHOSTDEV_NODE_DIST GHOSTDEV_PLUGIN_CATALOG GHOSTDEV_SHELL GHOSTDEV_TTYD_PORT GHOSTDEV_CHECK_ORIGIN \
  GHOSTDEV_UPDATE_URL GHOSTDEV_UPDATE_ALLOW_HTTP GHOSTDEV_UPDATES_DIR GHOSTDEV_PUBLISHER_FILE GHOSTDEV_TRUSTED_PROXIES GHOSTDEV_INSTALL_BASIC_AUTH GHOSTDEV_INSTALL_TELEGRAM_TOKEN ${!GHOSTDEV_AUTH@}

TMUX_SOCKET="$(node -e 'console.log(require(process.argv[1]).loadConfig({ HOME: process.argv[2], GHOSTDEV_STATE_DIR: process.argv[3] }).tmuxSocket)' \
  "$ROOT/server/lib/config.js" "$TMP_HOME" "$STATE_DIR")"

if [[ "$FAKE_USAGE" -eq 1 ]]; then
  # The lines `agy usage` prints, as server/lib/usage-antigravity.js reads them:
  # group <TAB> window <TAB> percentage remaining <TAB> reset time.
  cat > "$BIN_DIR/agy" <<'AGY'
#!/usr/bin/env bash
case "${1:-}" in
  --version) echo "agy 1.4.2" ;;
  usage)
    reset5="$(date -u -d '+2 hours' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%SZ)"
    reset7="$(date -u -d '+3 days' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'Gemini models\tFive hour limit remaining\t28%%\t%s\n' "$reset5"
    printf 'Gemini models\tWeekly limit remaining\t91%%\t%s\n' "$reset7"
    printf 'Claude and GPT models\tFive hour limit remaining\t100%%\t%s\n' "$reset5"
    printf 'Claude and GPT models\tWeekly limit remaining\t64%%\t%s\n' "$reset7"
    ;;
  login)
    case "${2:-}" in
      --status) [ -e "$HOME/.agy-out" ] && { echo "Not signed in."; exit 1; }; echo "Signed in as ada@example.com (Google OAuth)." ;;
      *) echo "Open this URL in a browser:"; echo "https://accounts.google.com/o/oauth2/auth?client_id=stand-in&scope=openid"; printf "Paste the code: "; read -r _; rm -f "$HOME/.agy-out"; echo "Signed in." ;;
    esac ;;
  logout) touch "$HOME/.agy-out"; echo "Signed out." ;;
  *) exit 2 ;;
esac
AGY
  chmod +x "$BIN_DIR/agy"
  # What the status line of Claude Code would have left in the state.
  node -e '
    const now = Math.floor(Date.now() / 1000);
    const usage = { fiveHour: { pct: 88, resetsAt: now + 3 * 3600 }, sevenDay: { pct: 41, resetsAt: now + 4 * 86400 }, at: Date.now(),
      hits: [{ kind: "model", model: "Fable", resetsAt: now + 6 * 86400, resetsDay: true, at: Date.now() - 2 * 3600 * 1000 }] };
    if (process.argv[2] === "1") { usage.fiveHour.pct = 34; usage.hits = []; }
    require("fs").writeFileSync(process.argv[1], JSON.stringify({ version: 1, data: { usage } }));
  ' "$STATE_DIR/state.json" "$CALM_USAGE"
  # The records Qwen Code keeps: a reported 5-hour window and today's counted requests.
  mkdir -p "$TMP_HOME/.qwen/usage"
  node -e '
    const fs = require("fs"), path = require("path");
    const dir = process.argv[1];
    const now = new Date();
    const iso = (ms) => new Date(ms).toISOString();
    const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const windows = { schemaVersion: 1, windows: [
      { id: "qwen-subscription||5h", provider: "qwen-subscription", window: "5h", label: "5-hour", utilization: 0.62, status: "normal", resetAt: iso(Date.now() + 2 * 3600 * 1000), observedAt: iso(Date.now() - 60000), source: "ratelimit_headers" },
      { id: "qwen-subscription||7d", provider: "qwen-subscription", window: "7d", label: "7-day", utilization: 0.35, status: "normal", resetAt: iso(Date.now() + 3 * 86400 * 1000), observedAt: iso(Date.now() - 60000), source: "ratelimit_headers" }
    ] };
    fs.writeFileSync(path.join(dir, "quota-windows.json"), JSON.stringify(windows));
    const lines = [];
    for (let i = 0; i < 14; i++) {
      const ms = Date.now() - (14 - i) * 7 * 60000;
      lines.push(JSON.stringify({ schemaVersion: 1, id: `stand-in-${i}`, timestamp: iso(ms), localDate, localMonth: localDate.slice(0, 7),
        sessionId: "stand-in-session", executionId: `exec-${i}`, model: "qwen4-max", authType: "qwen-subscription", source: "main",
        inputTokens: 9000 + i * 100, outputTokens: 200 + i * 10, cachedTokens: 8000, thoughtsTokens: 50, totalTokens: 9250 + i * 110, apiDurationMs: 2000 + i * 100 }));
    }
    fs.writeFileSync(path.join(dir, `token-usage-${localDate.slice(0, 7)}.jsonl`), lines.join("\n") + "\n");
  ' "$TMP_HOME/.qwen/usage"
  # Signed in to a plan, whose weekly limit is on the /usage screen of the stand-in `qwen`.
  if [[ "$FAKE_NPM" -eq 0 && "$NO_CLIS" -eq 0 ]]; then
    ln -s "$ROOT/server/test/helpers/fake-qwen.js" "$BIN_DIR/qwen"
    printf '{"security":{"auth":{"selectedType":"qwen-subscription"}}}\n' > "$TMP_HOME/.qwen/settings.json"
    printf '{}\n' > "$TMP_HOME/.qwen/subscription_credentials.json"
  fi
fi

AGENT_UPDATES=""
REGISTRY_URL=""
AGENT_PATH_SET=()
# What ghostdev would download comes from nowhere, unless there are stand-ins for it (--fake-npm).
export GHOSTDEV_SOFTWARE_SOURCES=http://127.0.0.1:9
if [[ "$FAKE_CLIS" -eq 1 || "$NO_CLIS" -eq 1 ]]; then
  # Agents are looked for in one folder of this stack: the stand-ins, or nothing at all. No
  # agent CLI of this machine is found, asked or run.
  mkdir -p "$WORK/no-clis"
  AGENT_PATH_SET=("GHOSTDEV_AGENT_PATH=$WORK/no-clis")
  [[ "$FAKE_CLIS" -eq 0 ]] || AGENT_PATH_SET=("GHOSTDEV_AGENT_PATH=$BIN_DIR")
  AGENT_UPDATES=off
fi
if [[ "$FAKE_CLIS" -eq 1 ]]; then
  # Stand-ins: "signed in" is a file in the configuration folder, and any code is right.
  cat > "$BIN_DIR/claude" <<'CLAUDE'
#!/bin/sh
D="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$*" in
  "auth status --json")
    [ -f "$D/in" ] || { echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; }
    printf '{"loggedIn":true,"authMethod":"claude.ai","email":"%s","subscriptionType":"max"}\n' "$(cat "$D/in")" ;;
  "auth login")
    echo "Opening browser to sign in..."
    echo "Browser didn't open? Use the url below to sign in:"
    echo
    echo "https://claude.ai/oauth/authorize?code=true&client_id=stand-in&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&state=stand-in-state"
    echo
    printf 'Paste code here if prompted > '; read -r _
    mkdir -p "$D"; [ -n "$CLAUDE_CONFIG_DIR" ] && echo grace@example.com > "$D/in" || echo ada@example.com > "$D/in"
    echo "Login successful." ;;
  "auth logout") rm -f "$D/in"; echo "Successfully logged out." ;;
  *) echo "2.1.0 (Claude Code)" ;;
esac
CLAUDE
  cat > "$BIN_DIR/codex" <<'CODEX'
#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const file = path.join(process.env.CODEX_HOME || path.join(process.env.HOME, '.codex'), 'in');
const args = process.argv.slice(2).join(' ');
if (args === 'login status') {
  const signed = fs.existsSync(file);
  console.error(signed ? 'Logged in using ChatGPT' : 'Not logged in');
  process.exit(signed ? 0 : 1);
} else if (args.startsWith('login')) {
  console.log('Follow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n\n2. Enter this one-time code (expires in 15 minutes)\n   GH0S-TDEV1\n');
  process.stdin.once('data', () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); console.log('Successfully logged in'); process.exit(0); });
} else if (args === 'logout') {
  fs.rmSync(file, { force: true }); console.log('Successfully logged out');
} else if (args === 'app-server') {
  const now = Math.floor(Date.now() / 1000);
  const answers = {
    initialize: {}, 'account/read': { account: { type: 'chatgpt', email: 'ada@example.com', planType: 'plus' } },
    'account/rateLimits/read': { rateLimits: { limitId: 'codex', primary: { usedPercent: 72, windowDurationMins: 300, resetsAt: now + 3 * 3600 }, secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: now + 4 * 86400 } } },
  };
  require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.id !== undefined) console.log(JSON.stringify({ id: m.id, result: answers[m.method] }));
  });
} else console.log('codex-cli 0.9.0');
CODEX
  [[ -e "$BIN_DIR/agy" ]] || printf '#!/bin/sh\n[ "$1" != login ] || exit 1\necho "agy 1.4.2"\n' > "$BIN_DIR/agy"
  chmod +x "$BIN_DIR/claude" "$BIN_DIR/codex" "$BIN_DIR/agy"
  # The only registry this stack asks: claude has a newer release, codex is current.
  node -e '
    const versions = { "@anthropic-ai/claude-code": "2.2.0", "@openai/codex": "0.9.0" };
    const server = require("http").createServer((req, res) => {
      const m = /^\/(.+)\/latest$/.exec(req.url);
      const version = m && versions[m[1]];
      res.writeHead(version ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(version ? { version } : {}));
    });
    server.listen(0, "127.0.0.1", () => require("fs").writeFileSync(process.argv[1], String(server.address().port)));
  ' "$WORK/registry.port" &
  REGISTRY_PID=$!
  for _ in $(seq 50); do [[ -s "$WORK/registry.port" ]] && break; sleep 0.1; done
  REGISTRY_URL="http://127.0.0.1:$(cat "$WORK/registry.port")"
  AGENT_UPDATES=on
fi
if [[ "$FAKE_NPM" -eq 1 ]]; then
  # First on the server's PATH as well: the terminals it opens get that one, and a real npm
  # there would really install. The stand-in node runs scripts with the real one.
  mkdir -p "$WORK/npm-bin"
  node "$ROOT/server/test/helpers/fake-npm.js" "$WORK/npm-bin" "$WORK/installs.log" "$WORK/dist" "$WORK/sources.port" &
  REGISTRY_PID=$!
  for _ in $(seq 100); do [[ -s "$WORK/sources.port" ]] && break; sleep 0.1; done
  REGISTRY_URL="http://127.0.0.1:$(cat "$WORK/sources.port")"
  AGENT_PATH_SET=("GHOSTDEV_AGENT_PATH=$WORK/npm-bin" "GHOSTDEV_NODE_DIST=$REGISTRY_URL")
  export GHOSTDEV_SOFTWARE_SOURCES="$REGISTRY_URL"
  AGENT_UPDATES=on
  BIN_DIR="$WORK/npm-bin:$BIN_DIR"
fi

PROVIDER_SET=()
if [[ "$FAKE_PROVIDER" -eq 1 ]]; then
  for name in claude qwen; do
    rm -f "$BIN_DIR/$name"
    printf '#!/usr/bin/env node\nprocess.argv[1] = "%s"; require("%s");\n' "$name" "$ROOT/server/test/helpers/provider-cli.js" > "$BIN_DIR/$name"
    chmod +x "$BIN_DIR/$name"
  done
  export UI_STACK_PROVIDER_KEY=sk-standin-0123456789abcdef UI_STACK_PROVIDER
  node "$ROOT/server/test/helpers/fake-provider.js" 0 "$UI_STACK_PROVIDER_KEY" > "$WORK/provider.url" &
  PROVIDER_PID=$!
  for _ in $(seq 50); do [[ -s "$WORK/provider.url" ]] && break; sleep 0.1; done
  UI_STACK_PROVIDER="$(cat "$WORK/provider.url")"
  mkdir -p "$WORK/cli-log"
  AGENT_PATH_SET=("GHOSTDEV_AGENT_PATH=$BIN_DIR")
  AGENT_UPDATES="${AGENT_UPDATES:-off}"
  PROVIDER_SET=("GHOSTDEV_PROVIDERS_ORIGIN=$UI_STACK_PROVIDER" "GHOSTDEV_FAKE_LOG_DIR=$WORK/cli-log")
fi

if [[ "$DEMO" -eq 1 ]]; then
  (
    cd "$FILES_ROOT" && git init -q -b main demo && cd demo
    git config user.name "UI stack" && git config user.email "ui-stack@example.invalid"
    printf '# Demo\n\nA repository to look at.\n' > README.md
    printf 'export const greet = (name) => `hello ${name}`;\n' > greet.js
    git add -A && git commit -q -m "First commit"
    printf 'export const greet = (name) => `Hello, ${name}!`;\nexport const bye = () => "bye";\n' > greet.js
    printf 'notes\n' > notes.txt
  )
fi

if [[ "$FAKE_SSH" -eq 1 ]]; then
  export FAKE_SSH_DIR="$WORK/ssh" UI_STACK_SSH_DIR="$WORK/ssh"
  node "$ROOT/server/test/helpers/fake-ssh.js" --setup "$FAKE_SSH_DIR" "$BIN_DIR"
  [[ "$DEMO" -eq 0 ]] || cp -r "$FILES_ROOT/demo" "$FAKE_SSH_DIR/home/demo"
fi

PORT="$(node -e 'const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')"
ENTER_KEY=""
PREVIEW_PORT="" PREVIEW_ORIGIN=""
if [[ "$PREVIEW" -eq 1 ]]; then
  PREVIEW_PORT="$(node -e 'const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')"
  PREVIEW_ORIGIN="http://127.0.0.1:${PREVIEW_PORT}"
fi
[[ "$OPEN" -eq 1 ]] || ENTER_KEY="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')"

# tmux reads it when this stack's first session starts its server.
[[ "$TTYD" -eq 0 ]] || cp "$ROOT/config/tmux.conf" "$TMP_HOME/.tmux.conf"

AUTH_MODE=off
if [[ "$AUTH" -eq 1 ]]; then
  AUTH_MODE=password
  export UI_STACK_USER=ui UI_STACK_PASSWORD
  UI_STACK_PASSWORD="$(node -e 'console.log(require("crypto").randomBytes(12).toString("base64url"))')"
  # Through standard input, as the command wants it: never an argument.
  printf '%s\n' "$UI_STACK_PASSWORD" | env HOME="$TMP_HOME" GHOSTDEV_STATE_DIR="$STATE_DIR" node "$ROOT/bin/ghostdev" auth set-password --user "$UI_STACK_USER" >/dev/null
fi

RELAY_SET=()
if [[ "$RELAY" -eq 1 ]]; then
  RELAY_PORT="$(node -e 'const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')"
  export UI_STACK_RELAY="http://127.0.0.1:${RELAY_PORT}" UI_STACK_RELAY_TOKEN=ui-stack-relay-token
  RELAY_PORT="$RELAY_PORT" RELAY_TOKENS="$UI_STACK_RELAY_TOKEN" node "$ROOT/relay/server.js" >"$WORK/relay.log" 2>&1 &
  RELAY_PID=$!
  export UI_STACK_RELAY_PID="$RELAY_PID"
  RELAY_SET=("GHOSTDEV_RELAY_URL=$UI_STACK_RELAY" "GHOSTDEV_RELAY_TOKEN=$UI_STACK_RELAY_TOKEN")
fi
TERMINAL_SET=()
if [[ "$HOST_TERMINAL" -eq 1 ]]; then
  [[ -x "${GHOSTDEV_HOST_BIN:-}" ]] || { echo "ui-stack: --host-terminal needs GHOSTDEV_HOST_BIN" >&2; exit 1; }
  HOME="$TMP_HOME" "$GHOSTDEV_HOST_BIN" --state-dir "$STATE_DIR" --idle-exit 0 >"$WORK/host.log" 2>&1 &
  HOST_PID=$!
  for _ in $(seq 100); do [[ -s "$STATE_DIR/host.json" ]] && break; sleep 0.1; done
  TERMINAL_SET=(GHOSTDEV_TERMINAL=host)
fi

# A stand-in Proxmox node under this VM, shaped as the built-in provider answers: a hot CPU to
# show the trouble colours, load, uptime, temperature, and this guest as the node sees it.
HOST_SET=()
if [[ "$FAKE_HOST" -eq 1 ]]; then
  cat > "$WORK/host-stats.js" <<'JS'
exports.hostStats = async () => ({
  cpu: 91, mem: { used: 12e9, total: 16e9 }, disk: { used: 70e9, total: 100e9 },
  node: 'pve', ip: '10.0.0.9', load: [3.2, 2.1, 1.4], uptime: 5 * 86400, temp: 62,
  guest: { name: 'ui-stack', vmid: 101, cpu: 12, mem: { used: 3e9, total: 4e9 }, disk: { used: 12e9, total: 20e9 }, uptime: 3600 }
});
JS
  HOST_SET=("GHOSTDEV_HOST_STATS_MODULE=$WORK/host-stats.js")
fi

GUARD_SET=(GHOSTDEV_GUARD=off)
if [[ "$FAKE_LOAD" -eq 1 ]]; then
  export UI_STACK_LOAD="$WORK/load.json"
  echo '{"cores":20,"cpu":12,"load1":2.4,"psi":{"cpu":{"some":1,"full":0},"memory":{"some":0,"full":0},"io":{"some":0,"full":0}},"swapInRate":0,"pids":null,"memTotal":16384,"memAvailable":11800,"swapTotal":8192,"swapUsed":300,"disks":[{"id":"state","total":200000,"free":90000}]}' > "$UI_STACK_LOAD"
  GUARD_SET=(GHOSTDEV_GUARD=on "GHOSTDEV_GUARD_FAKE=$UI_STACK_LOAD" GHOSTDEV_GUARD_SCOPES=off)
fi

free_port() { node -e 'const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });'; }
# The server attaches the terminals another machine opens here: it has to know where ttyd is.
TTYD_PORT="$(free_port)"

DESKTOP_SET=()
[[ "$DESKTOP" -eq 0 ]] || DESKTOP_SET=(GHOSTDEV_DESKTOP_VERSION=0.1.0 GHOSTDEV_UPDATE_URL=off)
if [[ -n "$UPDATES" ]]; then
  UPDATE_PORT="$(free_port)"
  DESKTOP_SET=(GHOSTDEV_DESKTOP_VERSION=0.1.0 "GHOSTDEV_DESKTOP_PACKAGE=$UPDATES" "GHOSTDEV_UPDATE_URL=http://127.0.0.1:$UPDATE_PORT")
  [[ "$UPDATES" != none ]] || DESKTOP_SET=(GHOSTDEV_DESKTOP_VERSION=0.1.0 GHOSTDEV_DESKTOP_PACKAGE=windows-x64 GHOSTDEV_UPDATE_URL=)
  export UI_STACK_UPDATE_PORT="$UPDATE_PORT" UI_STACK_UPDATE_KEY="$WORK/update-key.pem"
  node - "$ROOT" "$WORK" "$STATE_DIR" "${PUBLISHER:-$ROOT/server/data/publisher.json}" "$UPDATES" <<'JS'
const [, , root, work, state, publisher, kind] = process.argv, fs = require('fs');
const key = require(`${root}/server/test/helpers/update-site.js`).makeKey();
fs.writeFileSync(`${work}/update-key.pem`, key.pem, { mode: 0o600 });
const facts = JSON.parse(fs.readFileSync(publisher, 'utf8'));
facts.updates = { url: null, keys: kind === 'none' ? [] : [key.pub] };
fs.writeFileSync(`${work}/publisher.json`, JSON.stringify(facts));
const file = `${state}/state.json`;
const doc = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, data: {} };
doc.data['mod:desktop:update'] = { seen: '0.0.9', latest: { version: '0.1.0', notes: { en: 'Updates from inside the application.', es: 'Actualizaciones desde la propia aplicación.' } } };
fs.writeFileSync(file, JSON.stringify(doc), { mode: 0o600 });
JS
  PUBLISHER="$WORK/publisher.json"
fi

WEB_ROOT="$ROOT/web" HEALTH=/api/healthz SSO_SET=()
if [[ "$SSO" -eq 1 ]]; then
  # The identity proxy connects from an address of its own (all of 127/8 is this machine), so
  # that every other client of nginx is somebody else, as on a real network.
  SSO_FROM=127.0.0.9 SSO_HEADER=X-authentik-username NGINX_PORT="$(free_port)"
  export UI_STACK_USER=ui UI_STACK_NGINX="http://127.0.0.1:$NGINX_PORT"
  mkdir -p "$WORK/install/etc" "$WORK/nginx"
  printf 'GHOSTDEV_STATS_PORT="%s"\nGHOSTDEV_TTYD_PORT="%s"\n' "$PORT" "$TTYD_PORT" > "$WORK/install/etc/ghostdev.env"
  "$ROOT/install/install.sh" --root "$WORK/install" --user "$(id -un)" --port "$NGINX_PORT" --auth proxy \
    --sso-owner "$UI_STACK_USER" --sso-proxy "$SSO_FROM" --sso-header "$SSO_HEADER" --sso-logout-url /sso/out >"$WORK/install.log" 2>&1 \
    || { echo "ui-stack: install.sh --root failed:" >&2; tail -n 20 "$WORK/install.log" >&2; exit 1; }
  while IFS= read -r line; do SSO_SET+=("$(sed 's/="\(.*\)"$/=\1/' <<< "$line")"); done < <(grep -E '^GHOSTDEV_(AUTH|TRUSTED_PROXIES)' "$WORK/install/etc/ghostdev.env")
  UI_STACK_SSO_SECRET="$(sed -n 's/^GHOSTDEV_AUTH_PROXY_SECRET="\(.*\)"$/\1/p' "$WORK/install/etc/ghostdev.env")"
  export UI_STACK_SSO_SECRET UI_STACK_SSO_HEADER="$SSO_HEADER"
  sed "s#root /var/www/ghostdev;#root $ROOT/web;#" "$WORK/install/etc/nginx/sites-available/ghostdev.conf" > "$WORK/nginx/site.conf"
  {
    echo "daemon off; worker_processes 1; pid $WORK/nginx/pid; error_log $WORK/nginx/error.log;"
    echo "events {}"
    echo "http { include /etc/nginx/mime.types; access_log off;"
    for kind in client_body proxy fastcgi uwsgi scgi; do echo "${kind}_temp_path $WORK/nginx/$kind;"; done
    echo "include $WORK/nginx/site.conf; }"
  } > "$WORK/nginx/nginx.conf"
  WEB_ROOT="" HEALTH=/healthz
fi

env HOME="$TMP_HOME" PATH="$BIN_DIR:$PATH" TMUX_TMPDIR="$TMUX_DIR" GHOSTDEV_TTYD_PORT="$TTYD_PORT" "${AGENT_PATH_SET[@]}" "${RELAY_SET[@]}" "${TERMINAL_SET[@]}" "${HOST_SET[@]}" "${GUARD_SET[@]}" "${PROVIDER_SET[@]}" \
  GHOSTDEV_AGENT_UPDATES="$AGENT_UPDATES" GHOSTDEV_AGENT_REGISTRY="$REGISTRY_URL" \
  GHOSTDEV_STATE_DIR="$STATE_DIR" GHOSTDEV_FILES_ROOT="$FILES_ROOT" \
  GHOSTDEV_WEB_ROOT="$WEB_ROOT" GHOSTDEV_STATS_BIND=127.0.0.1 GHOSTDEV_STATS_PORT="$PORT" \
  GHOSTDEV_ENTER_KEY="$ENTER_KEY" GHOSTDEV_NODE_LABEL="$LABEL" GHOSTDEV_SHOW_PUBLIC_IP=false \
  "${DESKTOP_SET[@]}" \
  GHOSTDEV_PUSH=false GHOSTDEV_LOGIN_PATH=false GHOSTDEV_AUTH="$AUTH_MODE" "${SSO_SET[@]}" \
  GHOSTDEV_PUBLISHER_FILE="$PUBLISHER" \
  $([[ "$FAKE_AGENT" -eq 1 ]] && echo GHOSTDEV_FAKE_AGENT=1) \
  $([[ "$PREVIEW" -eq 1 ]] && echo "GHOSTDEV_PREVIEW_PORT=$PREVIEW_PORT GHOSTDEV_PREVIEW_ORIGIN=$PREVIEW_ORIGIN") \
  node "$ROOT/server/index.js" >"$WORK/server.log" 2>&1 &
SERVER_PID=$!

ORIGIN="http://127.0.0.1:${PORT}"
for _ in $(seq 200); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "ui-stack: the server stopped while starting:" >&2
    tail -n 20 "$WORK/server.log" >&2
    exit 1
  fi
  node -e 'fetch(process.argv[1]).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$ORIGIN$HEALTH" && break
  sleep 0.1
done

export UI_STACK_SERVER="$ORIGIN${HEALTH%/healthz}" # the API of the server itself, as its agents reach it

if [[ "$TTYD" -eq 1 ]]; then
  env HOME="$TMP_HOME" PATH="$BIN_DIR:$PATH" TMUX_TMPDIR="$TMUX_DIR" TERM=xterm-256color LANG=C.UTF-8 \
    GHOSTDEV_STATE_DIR="$STATE_DIR" GHOSTDEV_TMUX_SOCKET="$TMUX_SOCKET" GHOSTDEV_TTYD_PORT="$TTYD_PORT" \
    "$ROOT/config/ghostdev-ttyd" >"$WORK/ttyd.log" 2>&1 &
  TTYD_PID=$!
  PROXY_PORT="$(free_port)"
  if [[ "$SSO" -eq 1 ]]; then
    "$NGINX" -e "$WORK/nginx/error.log" -c "$WORK/nginx/nginx.conf" >"$WORK/nginx/log" 2>&1 &
    NGINX_PID=$!
    SSO_SECRET="$UI_STACK_SSO_SECRET" node "$ROOT/scripts/ui-sso-proxy.mjs" "$PROXY_PORT" "$NGINX_PORT" "$SSO_FROM" "$SSO_HEADER" >"$WORK/proxy.log" 2>&1 &
  else
    node "$ROOT/scripts/ui-tty-proxy.mjs" "$PROXY_PORT" "$PORT" "$TTYD_PORT" $([[ "$AUTH" -eq 0 ]] || echo auth) >"$WORK/proxy.log" 2>&1 &
  fi
  PROXY_PID=$!
  ORIGIN="http://127.0.0.1:${PROXY_PORT}"
  if [[ "$SSO" -eq 1 ]]; then
    for _ in $(seq 100); do
      node -e 'Promise.all([fetch(process.argv[1] + "/api/healthz"), fetch(process.argv[2] + "/sso/login")]).then((r) => process.exit(r.every((x) => x.ok) ? 0 : 1), () => process.exit(1))' "$UI_STACK_NGINX" "$ORIGIN" && break
      kill -0 "$NGINX_PID" 2>/dev/null || { echo "ui-stack: nginx stopped:" >&2; tail -n 20 "$WORK/nginx/error.log" "$WORK/nginx/log" >&2; exit 1; }
      sleep 0.1
    done
  fi
  for _ in $(seq 100); do
    # ttyd itself, and then the proxy, which refuses (401) with the sign-in on.
    node -e 'const [ttyd, front] = process.argv.slice(1); fetch(ttyd + "/tty/").then((r) => (r.ok ? fetch(front + "/tty/") : r)).then((r) => process.exit(r.ok || r.status === 401 ? 0 : 1), () => process.exit(1))' \
      "http://127.0.0.1:$TTYD_PORT" "$ORIGIN" && break
    sleep 0.1
  done
fi

# The enter address trades the one-time key for the access cookie and lands on the app.
export UI_STACK_URL="$ORIGIN/"
[[ -z "$ENTER_KEY" ]] || UI_STACK_URL="$ORIGIN/api/local/enter?k=$ENTER_KEY"
export UI_STACK_ORIGIN="$ORIGIN" UI_STACK_WORK="$WORK" UI_STACK_SERVER_PID="$SERVER_PID" UI_STACK_FILES="$FILES_ROOT" UI_STACK_TMUX_SOCKET="$TMUX_DIR/tmux-$(id -u)/$TMUX_SOCKET" UI_STACK_TTYD="$TTYD" UI_STACK_PREVIEW_ORIGIN="$PREVIEW_ORIGIN"

if [[ $# -gt 0 ]]; then
  "$@"
  exit $?
fi
echo "URL: $UI_STACK_URL"
echo "ORIGIN: $ORIGIN"
[[ -z "$PREVIEW_ORIGIN" ]] || echo "PREVIEW: $PREVIEW_ORIGIN"
echo "WORK: $WORK"
echo "LOG: $WORK/server.log"
wait "$SERVER_PID"
