#!/usr/bin/env bash
# Runs one agent inside its tmux pane, records the exit status for ghostdev and leaves the user
# in a shell. Everything comes from files, never from the command line, so no user text is ever
# parsed by tmux or a shell.  Usage: bash -l run-agent.sh RUNDIR
#
# The commands that matter stay at the top level on purpose: when Ctrl+C kills a foreground
# job, bash skips the rest of the enclosing "if" or loop.
dir=$1

# This script already runs as a login shell and the environment came from it. A second login
# shell would rebuild PATH (/etc/profile does) and drop a ghostdev command that lives outside
# the system directories, so only then is the shell left behind a plain interactive one.
shell() {
  case "${GHOSTDEV_CLI:-}" in
    '' | /usr/local/bin/* | /usr/bin/*) exec "${SHELL:-/bin/bash}" -l ;;
  esac
  exec "${SHELL:-/bin/bash}" -i
}
[ -d "$dir" ] || { echo "ghostdev: missing launch directory $dir" >&2; shell; }

# Read a file into $v exactly, trailing newlines included.
read_file() { v=$(cat -- "$1"; printf x); v=${v%x}; }
# Atomically write a status number for the server.
record() { printf '%s\n' "$2" > "$dir/$1.tmp" && mv -f "$dir/$1.tmp" "$dir/$1"; }

unset GHOSTDEV_BASIC_AUTH GHOSTDEV_TELEGRAM_TOKEN TELEGRAM_BOT_TOKEN GHOSTDEV_PROXMOX_TOKEN_SECRET GHOSTDEV_RELAY_TOKEN GHOSTDEV_AUTH_PROXY_SECRET

for f in "$dir"/env/*; do
  [ -f "$f" ] || continue
  read_file "$f"
  export "${f##*/}=$v"
done
# Hooks must reach ghostdev directly even behind a proxy.
if [ -n "${http_proxy:-}${HTTP_PROXY:-}" ]; then
  export NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1,localhost" no_proxy="${no_proxy:+$no_proxy,}127.0.0.1,localhost"
fi

read_file "$dir/cwd"
cd -- "$v" 2>/dev/null || cd "$HOME" || exit 1

setup=
[ -f "$dir/setup" ] && read_file "$dir/setup" && setup=$v
args=()
i=0
while [ -f "$dir/argv/$i" ]; do
  read_file "$dir/argv/$i"
  args+=("$v")
  i=$((i + 1))
done

# Ctrl+C must reach the running command without killing this wrapper.
trap : INT QUIT

[ -z "$setup" ] || printf '\033[2m[ghostdev] running the project setup command\033[0m\n'
[ -z "$setup" ] || bash -c "$setup"
rc=$?
[ -z "$setup" ] || record setup-exit "$rc"
[ "$rc" = 0 ] || { printf '\n[ghostdev] setup failed with status %s\n' "$rc"; trap - INT QUIT; shell; }

[ "${#args[@]}" -gt 0 ] || { trap - INT QUIT; shell; }

[ -f "$dir/stdin" ] && exec < "$dir/stdin"
# With job control the agent has its own process group, so Ctrl+Z (which would leave Claude
# Code frozen, waiting for a shell that is not there) stops it and is undone right away.
# Recursion, not a loop: bash leaves a loop when its foreground job stops.
resume() { [ -n "$(jobs -s)" ] || return 0; fg >/dev/null; code=$?; resume; }
set -m
"${args[@]}"
code=$?
resume
interrupted=$? # non-zero when Ctrl+C killed the resumed agent and cut resume() short
[ "$interrupted" = 0 ] || code=$interrupted
set +m
record exit "$code"
[ -f "$dir/stdin" ] && exec < /dev/tty
stty sane 2>/dev/null
[ "$code" = 0 ] || { read_file "$dir/label"; printf '\n[ghostdev] %s exited with status %s\n' "$v" "$code"; }
trap - INT QUIT
shell
