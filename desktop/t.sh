#!/bin/sh
# Development helper: run cargo with a time limit and print only what matters.
#   ./t.sh test [cargo test arguments]      ./t.sh clippy      ./t.sh check-windows
. "$HOME/.cargo/env"
cd "$(dirname "$0")" || exit 1
log=${TMPDIR:-/tmp}/ghostdev-host-cargo.log
mode=$1
shift
case "$mode" in
  test)
    timeout "${LIMIT:-180}" cargo test "$@" > "$log" 2>&1
    echo "exit $?"
    grep -E '^(error|warning)' -A12 "$log" | cut -c1-220 | head -"${LINES_MAX:-60}"
    grep -E '^test ' "$log" | grep -v 'ok$' | cut -c1-200
    grep -E 'panicked at' -A8 "$log" | cut -c1-600 | head -60
    grep -E 'test result|Running' "$log" | cut -c1-160
    ;;
  clippy)
    timeout 300 cargo clippy --all-targets "$@" -- -D warnings > "$log" 2>&1
    echo "exit $?"
    grep -E '^(error|warning)' -A14 "$log" | cut -c1-220 | head -"${LINES_MAX:-80}"
    ;;
  check-windows)
    timeout 300 cargo check --target x86_64-pc-windows-gnu "$@" > "$log" 2>&1
    echo "exit $?"
    grep -E '^(error|warning)' -A12 "$log" | cut -c1-220 | head -"${LINES_MAX:-60}"
    ;;
esac
