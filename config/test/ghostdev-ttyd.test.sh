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

run ""
check "no name: refused" [ "$rc" -ne 0 ]
check "no name: says why" grep -q "no session was named" <<<"$out"
out="$(env PATH="$tmp/bin:$PATH" "$launcher" session 2>&1 </dev/null)"; rc=$?
check "no argument at all: refused" [ "$rc" -ne 0 ]
check "no name: creates nothing" bash -c "! tmux -S '$sock' has-session 2>/dev/null"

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

# Watching (the second argument "view"): read-only, and the end of the session ends it.
T set-option -g detach-on-destroy off
T2 new-session -d -x 80 -y 24 "env -u TMUX GHOSTDEV_TMUX_SOCKET='$sock' '$launcher' session gw-abcd1234-12 view"
readonly_client() { for _ in $(seq 50); do [ "$(T list-clients -t '=gw-abcd1234-12' -F '#{client_readonly}' 2>/dev/null)" = 1 ] && return 0; command sleep 0.1; done; return 1; }
check "view: attached read-only" readonly_client
check "view: the end of the session does not show another one" [ "$(T show-options -v -t '=gw-abcd1234-12:' detach-on-destroy)" = on ]
T2 kill-server >/dev/null 2>&1
T set-option -g detach-on-destroy on
run_args() { out="$(env PATH="$tmp/bin:$PATH" "$launcher" session "$@" 2>&1 </dev/null)"; rc=$?; }
run_args gw-abcd1234-1 view
check "view: a session that does not run is not created" [ "$rc" -ne 0 ]
run_args mine view
check "view: only workspace sessions" grep -q "only workspace sessions" <<<"$out"
check "view: and nothing was created" bash -c "! tmux -S '$sock' has-session -t '=mine' 2>/dev/null"
run_args gw-abcd1234-12 rw
check "any other second argument is refused" [ "$rc" -ne 0 ]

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
run main GHOSTDEV_SHELL=printenv-shell GHOSTDEV_BASIC_AUTH=u:p GHOSTDEV_TELEGRAM_TOKEN=t TELEGRAM_BOT_TOKEN=t GHOSTDEV_PROXMOX_TOKEN_SECRET=s GHOSTDEV_RELAY_TOKEN=r GHOSTDEV_AUTH_PROXY_SECRET=p
secrets='^(GHOSTDEV_BASIC_AUTH|GHOSTDEV_TELEGRAM_TOKEN|TELEGRAM_BOT_TOKEN|GHOSTDEV_PROXMOX_TOKEN_SECRET|GHOSTDEV_RELAY_TOKEN|GHOSTDEV_AUTH_PROXY_SECRET)='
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

# Root reading another user's tmux (GHOSTDEV_TMUX_USER): that user's ~/.ghostdev means the default
# tmux server too, as in resolveTmuxSocket(). `id`, `getent` and `tmux` are replaced to play root
# and to see which socket the launcher asks for, without being root or touching a tmux server.
mkdir -p "$tmp/rootbin" "$tmp/roothome/.ghostdev" "$tmp/alice/.ghostdev" "$tmp/elsewhere"
cat > "$tmp/rootbin/id" <<EOF
#!/bin/sh
[ "\$1" = -u ] && { echo 0; exit 0; }
exec $(command -v id) "\$@"
EOF
cat > "$tmp/rootbin/getent" <<EOF
#!/bin/sh
case "\$2" in
  0|root) echo "root:x:0:0:root:$tmp/roothome:/bin/sh" ;;
  alice) echo "alice:x:1000:1000::$tmp/alice:/bin/sh" ;;
  *) exit 2 ;;
esac
EOF
cat > "$tmp/rootbin/tmux" <<EOF
#!/bin/sh
echo "tmux \$*" >> "$tmp/tmux.args"
exit 1
EOF
chmod +x "$tmp/rootbin/"*
# asked STATE_DIR [VAR=value...]: the first tmux command line the launcher runs as "root".
asked() {
  local state="$1"; shift
  rm -f "$tmp/tmux.args"
  env -u GHOSTDEV_TMUX_SOCKET PATH="$tmp/rootbin:$tmp/bin:$PATH" HOME="$tmp/roothome" GHOSTDEV_STATE_DIR="$state" "$@" \
    "$launcher" session gw-root0000-1 >/dev/null 2>&1 </dev/null
  head -n 1 "$tmp/tmux.args" 2>/dev/null
}
by_default='tmux has-session -t =gw-root0000-1'
derived_for() { printf 'tmux -L gd-%s has-session -t =gw-root0000-1' "$(printf '%s' "$1" | sha256sum | cut -c1-12)"; }
check "root for another user: a state directory in that user's home uses their default tmux server" \
  [ "$(asked "$tmp/alice/.ghostdev" GHOSTDEV_TMUX_USER=alice)" = "$by_default" ]
check "root for another user: root's own ~/.ghostdev still uses the default tmux server" \
  [ "$(asked "$tmp/roothome/.ghostdev" GHOSTDEV_TMUX_USER=alice)" = "$by_default" ]
check "root for another user: any other state directory keeps its gd-<hash> socket" \
  [ "$(asked "$tmp/elsewhere" GHOSTDEV_TMUX_USER=alice)" = "$(derived_for "$tmp/elsewhere")" ]
check "root without GHOSTDEV_TMUX_USER: another user's ~/.ghostdev is not the default" \
  [ "$(asked "$tmp/alice/.ghostdev")" = "$(derived_for "$tmp/alice/.ghostdev")" ]
check "root for a user the system does not know: nothing changes" \
  [ "$(asked "$tmp/alice/.ghostdev" GHOSTDEV_TMUX_USER=nobody-here)" = "$(derived_for "$tmp/alice/.ghostdev")" ]
# The server agrees, given the same facts.
as_server() { # STATE_DIR TMUX_USER
  node -e '
    const [config, state, user, rootHome, aliceHome] = process.argv.slice(1);
    const { resolveTmuxSocket } = require(config);
    console.log(resolveTmuxSocket({ HOME: rootHome, GHOSTDEV_TMUX_USER: user }, state,
      { uid: 0, userHome: rootHome, homeOf: (name) => (name === "alice" ? aliceHome : "") }));
  ' "$repo/server/lib/config.js" "$1" "$2" "$tmp/roothome" "$tmp/alice"
}
check "the server resolves the same socket for that user's state directory" [ "$(as_server "$tmp/alice/.ghostdev" alice)" = default ]
check "and the same gd-<hash> for another directory" \
  [ "tmux -L $(as_server "$tmp/elsewhere" alice) has-session -t =gw-root0000-1" = "$(derived_for "$tmp/elsewhere")" ]

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
