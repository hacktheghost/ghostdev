#!/usr/bin/env bash
# Tests for install.sh: --allow, previews and the tmux session check. Installs only into a
# scratch directory (--root) and uses a tmux server of its own, so nothing on this machine
# changes. Needs the tools the installer needs; no root.
#   ./install/test/install.test.sh
set -uo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
root="$tmp/root"
user="$(id -un)"
site="$root/etc/nginx/sites-available/ghostdev.conf"
envf="$root/etc/ghostdev.env"
conf="$root/etc/ghostdev/install.conf"

pass=0; fail=0
check() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then pass=$((pass + 1)); echo "ok   - $what"; else fail=$((fail + 1)); echo "FAIL - $what"; fi; }
refused() { ! "$repo/install/install.sh" --root "$root" --user "$user" "$@"; }
# shellcheck disable=SC2120  # called with and without options
install_() { "$repo/install/install.sh" --root "$root" --user "$user" "$@" > "$tmp/out" 2>&1; }
# shellcheck disable=SC2119
unchanged() { install_ && ! grep -qE '^  (create|update|remove|state|set) ' "$tmp/out"; }
servers() { [ "$(grep -c '^server {' "$site")" = "$1" ]; }
absent() { ! grep -q -- "$1" "$2"; }

check "fresh install" install_ --port 8080 --bind 0.0.0.0 --allow 192.0.2.10
check "allowlist rendered" grep -q 'allow 127.0.0.1; allow ::1; allow 192.0.2.10; deny all;' "$site"
check "one server block without previews" servers 1
check "the app origin proxies no preview" absent api/preview "$site"
check "CLI installed" test -x "$root/usr/local/bin/ghostdev"
check "skill installed" cmp -s "$repo/agent-skill/ghostdev/SKILL.md" "$root/usr/local/share/ghostdev/skill/SKILL.md"
check "re-run remembers --allow and changes nothing" unchanged
check "--allow survives" grep -qx 'ALLOW=192.0.2.10' "$conf"

check "preview port needs an origin" refused --preview-port 8090
check "preview origin needs a port" refused --preview-origin http://p.example
check "preview port equal to the app port is refused" refused --preview-port 8080 --preview-origin http://p.example
check "origin with a path is refused" refused --preview-port 8090 --preview-origin http://p.example/x
check "the app's local origin is refused" refused --preview-port 8090 --preview-origin http://localhost:8080
check "the public origin is refused" refused --preview-port 8090 --public-origin https://dev.example --preview-origin https://DEV.example:443/

echo 'MINE="kept"' >> "$envf"
check "previews on" install_ --preview-port 8090 --preview-origin https://p.example/ --public-origin https://dev.example
check "two server blocks" servers 2
check "preview block has the allowlist" test "$(grep -c 'allow 192.0.2.10; deny all;' "$site")" = 2
check "preview block proxies without a URI part" grep -qE 'proxy_pass http://127.0.0.1:[0-9]+;$' "$site"
check "internal port written" grep -qE '^GHOSTDEV_PREVIEW_PORT="9[0-9]{3}"$' "$envf"
check "origin written" grep -qx 'GHOSTDEV_PREVIEW_ORIGIN="https://p.example"' "$envf"
check "public origin written" grep -qx 'GHOSTDEV_PUBLIC_ORIGIN="https://dev.example"' "$envf"
check "other settings kept" grep -qx 'MINE="kept"' "$envf"
check "re-run remembers previews and changes nothing" unchanged
check "still two server blocks" servers 2
check "--no-preview" install_ --no-preview
check "preview block gone" servers 1
check "preview keys gone" absent PREVIEW_ "$envf"
check "allowlist kept" grep -q 'allow 192.0.2.10; deny all;' "$site"
check "--no-allow" install_ --no-allow
check "allowlist gone" absent 'deny all' "$site"
check "an allow list with directives is refused" refused --allow '192.0.2.1;return'

# The session check the installer runs around the service restart.
export TMUX_TMPDIR="$tmp/tmux"
unset TMUX TMUX_PANE
mkdir -p "$TMUX_TMPDIR"
info() { echo "==> $*"; }
export GHOSTDEV_USER="$user"   # read by the sourced functions
# shellcheck disable=SC1090  # the block is cut out of install.sh
source <(sed -n '/^# >>> session check/,/^# <<< session check/p' "$repo/install/install.sh")
check "no tmux server: nothing to report" check_sessions "$(tmux_sessions)"
# Both end on their own: "doomed" first, "kept" a few seconds later.
tmux -f /dev/null new-session -d -s kept 'sleep 8'
tmux new-session -d -s doomed 'sleep 2'
before="$(tmux_sessions)"
check "all sessions present: quiet success" check_sessions "$before"
sleep 3
lost() { ! check_sessions "$before" 2> "$tmp/warn" && grep -q '  - doomed' "$tmp/warn" && absent '  - kept' "$tmp/warn"; }
check "a session that vanished is reported, and only that one" lost
sleep 6

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
