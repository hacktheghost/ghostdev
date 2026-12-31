#!/usr/bin/env bash
# ghostdev container entrypoint: renders the nginx config, then runs the ghostdev server,
# ttyd, nginx and (optionally) the Telegram bridge. If the server, ttyd or nginx exits, the
# container exits non-zero so Docker restarts it; the bridge is just restarted.
set -euo pipefail

export GHOSTDEV_NODE_LABEL="${GHOSTDEV_NODE_LABEL:-$(hostname)}"
export GHOSTDEV_STATS_PORT="${GHOSTDEV_STATS_PORT:-9090}"
export GHOSTDEV_STATS_BIND=127.0.0.1
export GHOSTDEV_TTYD_PORT="${GHOSTDEV_TTYD_PORT:-7681}"
export GHOSTDEV_STATE_DIR="${GHOSTDEV_STATE_DIR:-$HOME/.ghostdev}"
(umask 077; mkdir -p "$GHOSTDEV_STATE_DIR")
chmod 0700 "$GHOSTDEV_STATE_DIR" || echo "ghostdev: cannot make $GHOSTDEV_STATE_DIR private" >&2

# Everything written at runtime outside $HOME lives under /tmp.
RUN_DIR=/tmp/ghostdev
mkdir -p "$RUN_DIR"/{body,proxy,fastcgi,uwsgi,scgi}

# GHOSTDEV_BASIC_AUTH="user:pass" protects the whole app (UI, API and terminal).
AUTH_DIRECTIVES=""
if [ -n "${GHOSTDEV_BASIC_AUTH:-}" ]; then
  [[ $GHOSTDEV_BASIC_AUTH == ?*:?* ]] || { echo "GHOSTDEV_BASIC_AUTH must be user:password" >&2; exit 1; }
  # SHA-512 crypt ($6$), which nginx checks with the system's crypt(); not apr1 (MD5).
  hash="$(printf '%s' "${GHOSTDEV_BASIC_AUTH#*:}" | openssl passwd -6 -stdin)"
  [[ $hash == '$6$'* ]] || { echo "openssl could not hash GHOSTDEV_BASIC_AUTH (openssl passwd -6)" >&2; exit 1; }
  (umask 077; printf '%s:%s\n' "${GHOSTDEV_BASIC_AUTH%%:*}" "$hash" > "$RUN_DIR/htpasswd")
  AUTH_DIRECTIVES="auth_basic \"ghostdev\"; auth_basic_user_file $RUN_DIR/htpasswd;"
fi

# GHOSTDEV_AUTH: password is the server's own sign-in, proxy the one of the identity proxy in
# front (GHOSTDEV_AUTH_PROXY_*, docs/reverse-proxy.md). It covers the API by itself; the terminal
# is ttyd's, so nginx asks the server before every request under /tty (auth_request). Both
# values stay empty otherwise. The password: docker compose exec -T ghostdev ghostdev auth set-password
TTY_AUTH="" AUTH_LOCATION="" IDENTITY_MAPS="" IDENTITY_PASS="" IDENTITY_NONE=""
case "${GHOSTDEV_AUTH:-off}" in
  off|OFF|Off|"") ;;
  password|PASSWORD|Password|proxy|PROXY|Proxy)
    if [[ ${GHOSTDEV_AUTH,,} == proxy ]]; then
      [ -n "${GHOSTDEV_TRUSTED_PROXIES:-}" ] || { echo "GHOSTDEV_AUTH=proxy needs GHOSTDEV_TRUSTED_PROXIES: the address the identity proxy connects from" >&2; exit 1; }
      # shellcheck source=config/proxy-identity.sh
      . /usr/local/share/ghostdev/proxy-identity.sh
      identity_blocks "${GHOSTDEV_AUTH_PROXY_HEADER:-X-authentik-username}" "$GHOSTDEV_TRUSTED_PROXIES" || exit 1
    fi
    TTY_AUTH=$'\n        auth_request /_ghostdev_auth;'
    # shellcheck disable=SC2016  # literal nginx variables
    AUTH_LOCATION=$'\n\n    # Is this browser signed in? 204, 401 or 403 from the server; never reachable from outside.\n    location = /_ghostdev_auth {\n        internal;\n        proxy_pass http://127.0.0.1:'"$GHOSTDEV_STATS_PORT"$'/auth/check;\n        proxy_pass_request_body off;\n        proxy_set_header Content-Length "";\n        proxy_set_header Upgrade "";\n        proxy_set_header X-Original-URI $request_uri;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;'"$IDENTITY_PASS"$'\n    }' ;;
  *) echo "GHOSTDEV_AUTH must be off, password or proxy" >&2; exit 1 ;;
esac

# Previews: off unless GHOSTDEV_PREVIEW_ORIGIN says where browsers reach container port 7690.
# FRAME_SRC lets the app's page show that origin in a frame (the preview panel).
PREVIEW_SERVER="" FRAME_SRC=""
if [ -n "${GHOSTDEV_PREVIEW_ORIGIN:-}" ]; then
  [[ ${GHOSTDEV_PREVIEW_ORIGIN%/} =~ ^https?://(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?$ ]] \
    && FRAME_SRC=" ${GHOSTDEV_PREVIEW_ORIGIN%/}"
  export GHOSTDEV_PREVIEW_PORT="${GHOSTDEV_PREVIEW_PORT:-9091}"
  export GHOSTDEV_PREVIEW_BIND=127.0.0.1
  [[ $GHOSTDEV_PREVIEW_PORT =~ ^[0-9]+$ ]] || { echo "GHOSTDEV_PREVIEW_PORT must be a number" >&2; exit 1; }
  case "$GHOSTDEV_PREVIEW_PORT" in
    7680|7690|"$GHOSTDEV_STATS_PORT"|"$GHOSTDEV_TTYD_PORT")
      echo "GHOSTDEV_PREVIEW_PORT $GHOSTDEV_PREVIEW_PORT is already used in the container" >&2; exit 1 ;;
  esac
  # shellcheck disable=SC2016  # envsubst takes the variable names literally
  PREVIEW_SERVER="$(PREVIEW_PORT="$GHOSTDEV_PREVIEW_PORT" AUTH_DIRECTIVES="$AUTH_DIRECTIVES" \
    IDENTITY_NONE="$IDENTITY_NONE" envsubst '${PREVIEW_PORT} ${AUTH_DIRECTIVES} ${IDENTITY_NONE}' < /etc/nginx/templates/ghostdev-preview.conf.tmpl)"
else
  unset GHOSTDEV_PREVIEW_PORT
fi

# shellcheck disable=SC2016  # envsubst takes the variable names literally
NGINX_LISTEN=7680 STATS_PORT="$GHOSTDEV_STATS_PORT" TTYD_PORT="$GHOSTDEV_TTYD_PORT" \
  AUTH_DIRECTIVES="$AUTH_DIRECTIVES" PREVIEW_SERVER="$PREVIEW_SERVER" GHOSTDEV_FRAME_SRC="$FRAME_SRC" \
  TTY_AUTH="$TTY_AUTH" AUTH_LOCATION="$AUTH_LOCATION" \
  IDENTITY_MAPS="$IDENTITY_MAPS" IDENTITY_PASS="$IDENTITY_PASS" IDENTITY_NONE="$IDENTITY_NONE" \
  envsubst '${NGINX_LISTEN} ${STATS_PORT} ${TTYD_PORT} ${AUTH_DIRECTIVES} ${PREVIEW_SERVER} ${GHOSTDEV_FRAME_SRC} ${TTY_AUTH} ${AUTH_LOCATION} ${IDENTITY_MAPS} ${IDENTITY_PASS} ${IDENTITY_NONE}' \
  < /etc/nginx/templates/ghostdev.conf.tmpl > "$RUN_DIR/nginx.conf"

stopping=0
trap 'stopping=1' TERM INT

start_telegram() {
  # $1: seconds to wait first (restart back-off).
  (sleep "$1"
   exec env -u GHOSTDEV_PROXMOX_TOKEN_SECRET -u GHOSTDEV_BASIC_AUTH -u GHOSTDEV_RELAY_TOKEN -u GHOSTDEV_AUTH_PROXY_SECRET \
     node /opt/ghostdev-telegram/bot.js) &
  TG_PID=$!
}

# It keeps the basic auth, which ttyd asks for when another machine opens a terminal here; no
# session gets it (server/lib/exec.js).
env -u GHOSTDEV_TELEGRAM_TOKEN -u TELEGRAM_BOT_TOKEN \
  node /opt/ghostdev-server/index.js &
STATS_PID=$!
ghostdev-ttyd &
TTYD_PID=$!
nginx -e /dev/stderr -c "$RUN_DIR/nginx.conf" &
NGINX_PID=$!
TG_PID=""
if [ -n "${GHOSTDEV_TELEGRAM_TOKEN:-}${TELEGRAM_BOT_TOKEN:-}" ]; then
  start_telegram 0
fi

echo "ghostdev up: nginx :7680 -> ttyd :$GHOSTDEV_TTYD_PORT + stats :$GHOSTDEV_STATS_PORT (label=$GHOSTDEV_NODE_LABEL)"

status=0
while [ "$stopping" -eq 0 ]; do
  dead=""
  rc=0
  wait -n -p dead "$STATS_PID" "$TTYD_PID" "$NGINX_PID" ${TG_PID:+"$TG_PID"} || rc=$?
  [ "$stopping" -eq 0 ] || break
  if [ -n "$TG_PID" ] && [ "$dead" = "$TG_PID" ]; then
    echo "ghostdev: telegram bridge exited ($rc), restarting in 30s" >&2
    start_telegram 30
    continue
  fi
  echo "ghostdev: a service exited ($rc), stopping the container" >&2
  status=1
  break
done

PIDS=("$STATS_PID" "$TTYD_PID" "$NGINX_PID" ${TG_PID:+"$TG_PID"})
kill -TERM "${PIDS[@]}" 2>/dev/null || true
# Do not let a slow child hold up "docker stop".
(sleep 5; kill -KILL "${PIDS[@]}" 2>/dev/null) &
watchdog=$!
wait "${PIDS[@]}" 2>/dev/null || true
kill "$watchdog" 2>/dev/null || true
exit "$status"
