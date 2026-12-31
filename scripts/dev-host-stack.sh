#!/usr/bin/env bash
# Start the full ghostdev stack without tmux, ttyd, or nginx:
#   ghostdev-host (Rust session host) + Node server (GHOSTDEV_TERMINAL=host + gateway).
# Uses a throwaway HOME, state directory, and files root, picks a free loopback port,
# prints the URL with the one-time enter key, and stops everything on exit.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST_BIN="${GHOSTDEV_HOST_BIN:-$ROOT/desktop/target/debug/ghostdev-host}"
if [[ ! -x "$HOST_BIN" && -x "$ROOT/desktop/target/release/ghostdev-host" ]]; then
  HOST_BIN="$ROOT/desktop/target/release/ghostdev-host"
fi
if [[ ! -x "$HOST_BIN" ]]; then
  echo "error: ghostdev-host binary not found at $HOST_BIN" >&2
  echo "build it first: cd \"$ROOT/desktop\" && cargo build" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "error: node not found in PATH" >&2
  exit 1
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ghostdev-host-stack.XXXXXX")"
TMP_HOME="$WORK/home"
STATE_DIR="$WORK/state"
FILES_ROOT="$WORK/files"
mkdir -p "$TMP_HOME" "$FILES_ROOT"
mkdir -m 0700 -p "$STATE_DIR"

HOST_PID=""
SERVER_PID=""
TMUX_SOCKET=""
CLEANED=0

cleanup() {
  local rc=$?
  [[ "$CLEANED" -eq 1 ]] && return
  CLEANED=1
  trap - EXIT INT TERM

  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
  fi
  if [[ -n "$HOST_PID" ]] && kill -0 "$HOST_PID" 2>/dev/null; then
    kill -TERM "$HOST_PID" 2>/dev/null || true
  fi

  local deadline=$((SECONDS + 5))
  while [[ $SECONDS -lt $deadline ]]; do
    local alive=0
    [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null && alive=1
    [[ -n "$HOST_PID" ]] && kill -0 "$HOST_PID" 2>/dev/null && alive=1
    [[ "$alive" -eq 0 ]] && break
    sleep 0.1
  done

  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -KILL "$SERVER_PID" 2>/dev/null || true
  fi
  if [[ -n "$HOST_PID" ]] && kill -0 "$HOST_PID" 2>/dev/null; then
    kill -KILL "$HOST_PID" 2>/dev/null || true
  fi
  [[ -n "$SERVER_PID" ]] && wait "$SERVER_PID" 2>/dev/null || true
  [[ -n "$HOST_PID" ]] && wait "$HOST_PID" 2>/dev/null || true

  if [[ -n "$TMUX_SOCKET" && "$TMUX_SOCKET" != "default" ]] && command -v tmux >/dev/null 2>&1; then
    tmux -L "$TMUX_SOCKET" kill-server 2>/dev/null || true
  fi

  if [[ "${KEEP_TEMP:-0}" != "1" ]]; then
    rm -rf "$WORK"
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

# Isolate from any outer ghostdev/tmux environment.
unset TMUX TMUX_PANE GHOSTDEV_TMUX_SOCKET GHOSTDEV_TMUX_USER \
  GHOSTDEV_HOST_ENDPOINT GHOSTDEV_HOST_TOKEN GHOSTDEV_HOST_TOKEN_FILE \
  GHOSTDEV_BASIC_AUTH GHOSTDEV_PREVIEW_ORIGIN GHOSTDEV_PREVIEW_PORT \
  GHOSTDEV_RELAY_URL GHOSTDEV_RELAY_TOKEN GHOSTDEV_AUTH_PROXY_SECRET GHOSTDEV_RELAY_PAGE_URL GHOSTDEV_RELAY_TARGET \
  GHOSTDEV_TELEGRAM_TOKEN TELEGRAM_BOT_TOKEN GHOSTDEV_PROXMOX_ENABLED \
  GHOSTDEV_STATE_DIR GHOSTDEV_FILES_ROOT GHOSTDEV_EXTRA_ROOTS GHOSTDEV_WORKTREES_DIR \
  GHOSTDEV_WEB_ROOT GHOSTDEV_ENTER_KEY GHOSTDEV_STATS_BIND GHOSTDEV_STATS_PORT \
  GHOSTDEV_TERMINAL GHOSTDEV_URL GHOSTDEV_WS GHOSTDEV_TOKEN GHOSTDEV_SESSION \
  GHOSTDEV_WORKSPACE GHOSTDEV_API GHOSTDEV_CLI GHOSTDEV_SKILL GHOSTDEV_AGENT_HINT \
  GHOSTDEV_HOST_STATS_MODULE GHOSTDEV_NODE_LABEL GHOSTDEV_DESKTOP_VERSION GHOSTDEV_DESKTOP_PACKAGE

TMUX_SOCKET="$(node -e 'console.log(require(process.argv[1]).loadConfig({ HOME: process.argv[2], GHOSTDEV_STATE_DIR: process.argv[3] }).tmuxSocket)' \
  "$ROOT/server/lib/config.js" "$TMP_HOME" "$STATE_DIR")"

PORT="${DEV_PORT:-$(node -e '
const net = require("net");
const s = net.createServer();
s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });
')}"
ENTER_KEY="${DEV_ENTER_KEY:-$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')}"

# 1. Start ghostdev-host
HOME="$TMP_HOME" "$HOST_BIN" --state-dir "$STATE_DIR" --idle-exit 0 &
HOST_PID=$!

# Wait for host.json (socket bound and ready)
deadline=$((SECONDS + 10))
while [[ ! -s "$STATE_DIR/host.json" ]]; do
  if ! kill -0 "$HOST_PID" 2>/dev/null; then
    echo "error: ghostdev-host exited before writing host.json" >&2
    exit 1
  fi
  if [[ $SECONDS -ge $deadline ]]; then
    echo "error: timed out waiting for $STATE_DIR/host.json" >&2
    exit 1
  fi
  sleep 0.05
done

# 2. Start ghostdev server with host backend and built-in gateway
HOME="$TMP_HOME" \
GHOSTDEV_STATE_DIR="$STATE_DIR" \
GHOSTDEV_FILES_ROOT="$FILES_ROOT" \
GHOSTDEV_TERMINAL=host \
GHOSTDEV_HOST_BIN="$HOST_BIN" \
GHOSTDEV_WEB_ROOT="$ROOT/web" \
GHOSTDEV_STATS_BIND=127.0.0.1 \
GHOSTDEV_STATS_PORT="$PORT" \
GHOSTDEV_ENTER_KEY="$ENTER_KEY" \
GHOSTDEV_SHOW_PUBLIC_IP=false \
GHOSTDEV_PUSH=false \
node "$ROOT/server/index.js" &
SERVER_PID=$!

# Wait for /api/healthz
node -e '
const url = process.argv[1];
const pid = Number(process.argv[2]);
const deadline = Date.now() + 10000;
(async () => {
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { process.exit(2); }
    try {
      const r = await fetch(url);
      if (r.ok) process.exit(0);
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  process.exit(1);
})();
' "http://127.0.0.1:${PORT}/api/healthz" "$SERVER_PID"

URL="http://127.0.0.1:${PORT}/api/local/enter?k=${ENTER_KEY}"
echo "READY"
echo "URL: $URL"
echo "ORIGIN: http://127.0.0.1:${PORT}"
echo "WORK: $WORK"
echo "HOME: $TMP_HOME"
echo "STATE_DIR: $STATE_DIR"
echo "FILES_ROOT: $FILES_ROOT"
echo "HOST_PID: $HOST_PID"
echo "SERVER_PID: $SERVER_PID"

# Stay alive until signalled or either child exits.
wait -n "$HOST_PID" "$SERVER_PID"
