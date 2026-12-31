#!/usr/bin/env bash
# Runs one agent inside its tmux pane, records the exit status for ghostdev and leaves the user
# in a shell; with --here it is run in a shell already ("ghostdev agent start") and goes back to
# it. Everything comes from files, never from the command line, so no user text is ever
# parsed by tmux or a shell.  Usage: bash -l run-agent.sh RUNDIR | bash run-agent.sh RUNDIR --here
#
# The commands that matter stay at the top level on purpose: when Ctrl+C kills a foreground
# job, bash skips the rest of the enclosing "if" or loop.
dir=$1 here=${2:-}

# This script already runs as a login shell and the environment came from it. A second login
# shell would rebuild PATH (/etc/profile does) and drop a ghostdev command that lives outside
# the system directories, so only then is the shell left behind a plain interactive one.
shell() {
  [ -z "$here" ] || exit "${code:-1}"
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

# The tmux server may have been started by a service the kernel spares (OOMScoreAdjust): its
# terminals are not meant to be.
adj=0
read -r adj 2>/dev/null < /proc/self/oom_score_adj
[ "${adj:-0}" -ge 0 ] || echo 0 2>/dev/null > /proc/self/oom_score_adj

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
#
# The guard stops an agent on purpose while the machine is short of memory: "frozen" is there
# meanwhile, and holds until when. A server that never comes back must not leave it stopped for
# good, so after that moment everything is woken up from here. No child process while waiting:
# there may be no room for one.
held() {
  [ -f "$dir/frozen" ] || return 0
  local until now p clock
  exec {clock}<> <(:)
  while [ -f "$dir/frozen" ]; do
    until=
    read -r until 2>/dev/null < "$dir/frozen"
    printf -v now '%(%s)T' -1
    if [ -n "$until" ] && [ "$now" -ge "$until" ]; then
      for p in $(cat "$dir/frozen.pids" 2>/dev/null); do kill -CONT "$p" 2>/dev/null; done
      rm -f "$dir/frozen" "$dir/frozen.pids"
    fi
    read -rt 1 -u "$clock" 2>/dev/null
    [ "$?" -gt 128 ] || sleep 1 # it timed out, as it should; without that descriptor: slower, never a busy loop
  done
  exec {clock}>&-
}
resume() { [ -n "$(jobs -s)$(jobs -r)" ] || return 0; held; fg >/dev/null; code=$?; resume; }
# Under load the user's typing comes before the agents, and when memory runs out the kernel ends
# something of an agent before the server or a terminal (server/lib/guard). None of it needs root,
# and none of it may keep the agent from starting.
start=()
i=0
while [ -f "$dir/prefix/$i" ]; do
  read_file "$dir/prefix/$i"
  start+=("$v")
  i=$((i + 1))
done
# The cgroup may have become unavailable since the server looked.
[ "${#start[@]}" -eq 0 ] || "${start[@]/#--unit=/--unit=try-}" true </dev/null >/dev/null 2>&1 || start=()
nice=0 oom=0
[ ! -f "$dir/guard" ] || read -r nice oom < "$dir/guard"
# shellcheck disable=SC2016  # expanded by the inner bash, which becomes the agent
[ "${nice:-0}${oom:-0}" = 00 ] || start+=(bash -c '
  [ "$2" = 0 ] || echo "$2" 2>/dev/null > /proc/self/oom_score_adj
  n=$1; shift 2; exec nice -n "$n" "$@"' ghostdev "$nice" "$oom")
: > "$dir/freezable"
set -m
"${start[@]}" "${args[@]}"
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
