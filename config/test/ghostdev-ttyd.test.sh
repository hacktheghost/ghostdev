#!/usr/bin/env bash
# Tests for "ghostdev-ttyd session NAME". Uses a tmux server of its own, on a private socket:
# the user's sessions are never touched.
#   ./config/test/ghostdev-ttyd.test.sh
set -uo pipefail

launcher="$(cd "$(dirname "$0")/.." && pwd)/ghostdev-ttyd"
tmp="$(mktemp -d)"
sock="$tmp/tmux.sock"
export GHOSTDEV_TMUX_SOCKET="$sock" TMUX_TMPDIR="$tmp" TERM=xterm-256color
unset TMUX TMUX_PANE GHOSTDEV_SHELL
T() { tmux -S "$sock" -f /dev/null "$@"; }
trap 'T kill-server >/dev/null 2>&1; rm -rf "$tmp"' EXIT

# "sleep" is replaced so the refusals do not wait.
mkdir "$tmp/bin"
printf '#!/bin/sh\n' > "$tmp/bin/sleep"
chmod +x "$tmp/bin/sleep"

pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1"; }
check() { local what="$1"; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }
has() { T has-session -t "=$1" 2>/dev/null; }
# run NAME [VAR=value...]: sets out and rc.
run() {
  local name="$1"; shift
  out="$(env PATH="$tmp/bin:$PATH" "$@" "$launcher" session "$name" 2>&1 </dev/null)"; rc=$?
}
# Run the launcher on a real terminal (a pane of a second private server) to see it attach.
T2() { tmux -S "$tmp/outer.sock" -f /dev/null "$@"; }
attached() { # NAME
  local _ rc
  T2 new-session -d -x 80 -y 24 "env -u TMUX GHOSTDEV_TMUX_SOCKET='$sock' '$launcher' session '$1'"
  for _ in $(seq 50); do
    [ "$(T display-message -p -t "=$1:" '#{session_attached}' 2>/dev/null)" = 1 ] && break
    command sleep 0.1
  done
  [ "$(T display-message -p -t "=$1:" '#{session_attached}' 2>/dev/null)" = 1 ]
  rc=$?
  T2 kill-server >/dev/null 2>&1
  return "$rc"
}

run gw-abcd1234-1
check "gw- without a tmux server: exits non-zero" [ "$rc" -ne 0 ]
check "gw- without a tmux server: says why" grep -q "is not running" <<<"$out"
check "gw- without a tmux server: creates nothing" bash -c "! tmux -S '$sock' has-session 2>/dev/null"

T new-session -d -s gw-abcd1234-12 'command sleep 60'
run gw-abcd1234-1
check "gw- prefix of another session: refused" [ "$rc" -ne 0 ]
check "gw- prefix of another session: not created" bash -c "! tmux -S '$sock' has-session -t '=gw-abcd1234-1' 2>/dev/null"
run gw-abcd1234-1 GHOSTDEV_SHELL=true
check "gw- ignores GHOSTDEV_SHELL" [ "$rc" -ne 0 ]
check "gw- existing session: attaches" attached gw-abcd1234-12
check "gw- existing session: survives the detach" has gw-abcd1234-12

check "other name: created and attached" attached plain
check "other name: the session exists" has plain
check "existing other name: attaches again" attached plain

run main GHOSTDEV_SHELL="echo custom"
check "GHOSTDEV_SHELL gets the name" [ "$out" = "custom main" ]

for name in '-x' 'a b' 'a;b' '../x' "$(printf 'a%.0s' {1..42})"; do
  run "$name"
  check "invalid name refused: $name" grep -q "invalid session name" <<<"$out"
done

printf '#!/bin/sh\nenv\n' > "$tmp/bin/printenv-shell"
chmod +x "$tmp/bin/printenv-shell"
run main GHOSTDEV_SHELL=printenv-shell GHOSTDEV_BASIC_AUTH=u:p GHOSTDEV_TELEGRAM_TOKEN=t TELEGRAM_BOT_TOKEN=t GHOSTDEV_PROXMOX_TOKEN_SECRET=s
secrets='^(GHOSTDEV_BASIC_AUTH|GHOSTDEV_TELEGRAM_TOKEN|TELEGRAM_BOT_TOKEN|GHOSTDEV_PROXMOX_TOKEN_SECRET)='
check "the environment was printed" grep -q '^PATH=' <<<"$out"
# shellcheck disable=SC2016  # expanded by the inner bash
check "secrets are not passed on" bash -c '! grep -qE "$2" <<<"$1"' _ "$out" "$secrets"

# Non-default GHOSTDEV_STATE_DIR without GHOSTDEV_TMUX_SOCKET derives the same gd-<hash> socket as the server.
repo="$(cd "$(dirname "$0")/../.." && pwd)"
alt_state="$tmp/custom-state"
mkdir -p "$alt_state"
derived="$(node -e 'console.log(require(process.argv[1]).resolveTmuxSocket({}, process.argv[2]))' "$repo/server/lib/config.js" "$alt_state")"
check "derived socket has gd-<hash> form" bash -c '[[ "$1" =~ ^gd-[0-9a-f]{12}$ ]]' _ "$derived"
tmux -L "$derived" -f /dev/null new-session -d -s gw-derived1-1 'command sleep 60'
derived_attached() {
  local _ rc
  T2 new-session -d -x 80 -y 24 "env -u TMUX -u GHOSTDEV_TMUX_SOCKET TMUX_TMPDIR='$tmp' GHOSTDEV_STATE_DIR='$alt_state' '$launcher' session gw-derived1-1"
  for _ in $(seq 50); do
    [ "$(tmux -L "$derived" display-message -p -t '=gw-derived1-1:' '#{session_attached}' 2>/dev/null)" = 1 ] && break
    command sleep 0.1
  done
  [ "$(tmux -L "$derived" display-message -p -t '=gw-derived1-1:' '#{session_attached}' 2>/dev/null)" = 1 ]
  rc=$?
  T2 kill-server >/dev/null 2>&1
  tmux -L "$derived" kill-server >/dev/null 2>&1
  return "$rc"
}
check "non-default GHOSTDEV_STATE_DIR attaches to the server's derived gd-<hash> socket" derived_attached
check "and did not start a default tmux server in TMUX_TMPDIR" bash -c "! tmux -L default has-session 2>/dev/null"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
