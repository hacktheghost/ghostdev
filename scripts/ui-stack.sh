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
#                  of one model reached, a stand-in `agy` on PATH, and with --fake-clis a
#                  stand-in `codex app-server`
#   --fake-agent   GHOSTDEV_FAKE_AGENT=1: the test suite's stand-in agent is offered
#   --fake-clis    stand-in `claude`, `codex` and `agy` that print a version and play their
#                  sign-in (claude and codex signed out, agy signed in; nothing real), and a
#                  registry on loopback that knows a newer `claude`; no agent CLI of this
#                  machine is looked for and the public registry is never asked
#   --no-clis      no agent CLI is found at all (the first-run offer to install one)
#   --demo         a small git repository with changes in the files root (demo/)
#   --preview      the preview proxy on a second free loopback port (UI_STACK_PREVIEW_ORIGIN),
#                  so the preview browser can show ports of a workspace
#   --open         no entry key: any local program may open the address, any number of
#                  times (several ui-shot runs against one stack)
#   --auth         the built-in sign-in on (GHOSTDEV_AUTH=password), with a password made here:
#                  UI_STACK_USER and UI_STACK_PASSWORD say what to type
#   --keep         keep the temporary folder on exit
#
# Everything started here is stopped on exit: the server, the tmux server, the folder.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FAKE_USAGE=0 FAKE_AGENT=0 DEMO=0 KEEP=0 OPEN=0 PREVIEW=0 FAKE_CLIS=0 NO_CLIS=0 AUTH=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --fake-usage) FAKE_USAGE=1 ;;
    --fake-agent) FAKE_AGENT=1 ;;
    --fake-clis) FAKE_CLIS=1 ;;
    --no-clis) NO_CLIS=1 ;;
    --demo) DEMO=1 ;;
    --preview) PREVIEW=1 ;;
    --open) OPEN=1 ;;
    --auth) AUTH=1 ;;
    --keep) KEEP=1 ;;
    --) shift; break ;;
    -h|--help) sed -n '2,29p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ui-stack: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
for tool in node tmux git; do
  command -v "$tool" >/dev/null 2>&1 || { echo "ui-stack: $tool not found on PATH" >&2; exit 1; }
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ghostdev-ui-stack.XXXXXX")"
TMP_HOME="$WORK/home" STATE_DIR="$WORK/state" FILES_ROOT="$WORK/files" TMUX_DIR="$WORK/tmux" BIN_DIR="$WORK/bin"
mkdir -p "$TMP_HOME" "$FILES_ROOT" "$BIN_DIR"
mkdir -m 0700 -p "$STATE_DIR" "$TMUX_DIR"
TMUX_SOCKET=""

SERVER_PID="" REGISTRY_PID=""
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
  [[ -z "$REGISTRY_PID" ]] || kill -TERM "$REGISTRY_PID" 2>/dev/null || true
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
  GHOSTDEV_TELEGRAM_TOKEN TELEGRAM_BOT_TOKEN GHOSTDEV_PROXMOX_ENABLED GHOSTDEV_WORKTREES_DIR \
  GHOSTDEV_TERMINAL GHOSTDEV_URL GHOSTDEV_WS GHOSTDEV_TOKEN GHOSTDEV_SESSION \
  GHOSTDEV_WORKSPACE GHOSTDEV_API GHOSTDEV_CLI GHOSTDEV_SKILL GHOSTDEV_AGENT_HINT \
  GHOSTDEV_HOST_STATS_MODULE GHOSTDEV_FAKE_AGENT GHOSTDEV_AGENT_REGISTRY GHOSTDEV_AGENT_UPDATES \
  GHOSTDEV_AGENT_PATH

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
    require("fs").writeFileSync(process.argv[1], JSON.stringify({ version: 1, data: { usage } }));
  ' "$STATE_DIR/state.json"
fi

AGENT_UPDATES=""
REGISTRY_URL=""
AGENT_PATH_SET=()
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

PORT="$(node -e 'const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')"
ENTER_KEY=""
PREVIEW_PORT="" PREVIEW_ORIGIN=""
if [[ "$PREVIEW" -eq 1 ]]; then
  PREVIEW_PORT="$(node -e 'const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')"
  PREVIEW_ORIGIN="http://127.0.0.1:${PREVIEW_PORT}"
fi
[[ "$OPEN" -eq 1 ]] || ENTER_KEY="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')"

AUTH_MODE=off
if [[ "$AUTH" -eq 1 ]]; then
  AUTH_MODE=password
  export UI_STACK_USER=ui UI_STACK_PASSWORD
  UI_STACK_PASSWORD="$(node -e 'console.log(require("crypto").randomBytes(12).toString("base64url"))')"
  # Through standard input, as the command wants it: never an argument.
  printf '%s\n' "$UI_STACK_PASSWORD" | env HOME="$TMP_HOME" GHOSTDEV_STATE_DIR="$STATE_DIR" node "$ROOT/bin/ghostdev" auth set-password --user "$UI_STACK_USER" >/dev/null
fi

env HOME="$TMP_HOME" PATH="$BIN_DIR:$PATH" TMUX_TMPDIR="$TMUX_DIR" "${AGENT_PATH_SET[@]}" \
  GHOSTDEV_AGENT_UPDATES="$AGENT_UPDATES" GHOSTDEV_AGENT_REGISTRY="$REGISTRY_URL" \
  GHOSTDEV_STATE_DIR="$STATE_DIR" GHOSTDEV_FILES_ROOT="$FILES_ROOT" \
  GHOSTDEV_WEB_ROOT="$ROOT/web" GHOSTDEV_STATS_BIND=127.0.0.1 GHOSTDEV_STATS_PORT="$PORT" \
  GHOSTDEV_ENTER_KEY="$ENTER_KEY" GHOSTDEV_NODE_LABEL=ui-stack GHOSTDEV_SHOW_PUBLIC_IP=false \
  GHOSTDEV_PUSH=false GHOSTDEV_LOGIN_PATH=false GHOSTDEV_AUTH="$AUTH_MODE" \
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
  node -e 'fetch(process.argv[1]).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$ORIGIN/api/healthz" && break
  sleep 0.1
done

# The enter address trades the one-time key for the access cookie and lands on the app.
export UI_STACK_URL="$ORIGIN/"
[[ -z "$ENTER_KEY" ]] || UI_STACK_URL="$ORIGIN/api/local/enter?k=$ENTER_KEY"
export UI_STACK_ORIGIN="$ORIGIN" UI_STACK_WORK="$WORK" UI_STACK_FILES="$FILES_ROOT" UI_STACK_PREVIEW_ORIGIN="$PREVIEW_ORIGIN"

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
