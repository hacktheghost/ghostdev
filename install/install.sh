#!/usr/bin/env bash
# ghostdev native installer and upgrader (no Docker): ttyd + nginx + the ghostdev server as
# systemd services. Run as root; safe to run again to upgrade.
#
#   sudo ./install/install.sh [options]
#
#   --user USER           user that owns the terminal sessions  (default: $SUDO_USER or "ghost")
#   --port PORT           nginx listen port                     (default: 7680)
#   --bind ADDR           nginx listen address                  (default: 127.0.0.1)
#   --label LABEL         node label shown in the top bar       (default: hostname)
#   --allow LIST          only these client addresses or CIDRs may connect, comma-separated
#                         (localhost always may); use it when --bind is not localhost and an
#                         authenticating reverse proxy on another host is the only client
#   --no-allow            remove that restriction
#   --preview-port PORT   nginx port for previews of dev servers (needs --preview-origin)
#   --preview-origin URL  address browsers use to reach that port; must differ from the app's
#   --no-preview          turn previews off
#   --public-origin URL   address browsers use to reach the app (GHOSTDEV_PUBLIC_ORIGIN)
#   --basic-auth U:P      password-protect the whole app (prefer SSO in a reverse proxy)
#   --basic-auth-file F   the same, with user:password read from the first line of file F
#   --no-basic-auth       remove that protection
#   --auth MODE           how people sign in (GHOSTDEV_AUTH): off; password, the server's own (set
#                         it afterwards, as the terminal user: ghostdev auth set-password); or
#                         proxy, by the identity proxy in front (docs/reverse-proxy.md), with:
#   --sso-owner NAME      your user name at the identity proxy, exactly as it sends it
#   --sso-proxy LIST      address(es) or CIDRs that proxy connects from, comma-separated; the
#                         headers count from nowhere else
#   --sso-header NAME     header with the user name             (default: X-authentik-username)
#   --sso-new-users HOW   people you have not added: refuse, or viewer (who sees nothing until
#                         you share a project)                  (default: refuse)
#   --sso-logout-url URL  where "Sign out" leads, for example /outpost.goauthentik.io/sign_out
#   --ttyd-version VER    ttyd release to download              (default: 1.7.7, the one whose
#                         digests are pinned in config/ttyd.sha256)
#   --agent-limits        a memory limit and a share of the processor for every agent session:
#                         keeps the user's systemd manager running (loginctl enable-linger),
#                         which is what sets them, without root (docs/machine-guard.md)
#   --telegram-token T    optional Telegram bridge: bot token   (docs/telegram-bridge.md)
#   --telegram-token-file F  the same, with the token read from the first line of file F
#   --telegram-chat IDS   allowlisted chat id(s), comma-separated (required with a new token)
#   --dry-run             show what would change; writes nothing
#   --uninstall           remove services and app files; keeps settings and your dotfiles
#   --force               replace a ttyd.service that ghostdev did not create, and an nginx
#                         site with local changes (both are backed up)
#   --root DIR            stage files under DIR; no packages, downloads or services
#   -h, --help            this text
#
# Options given once are remembered, so an upgrade is just: sudo ./install/install.sh
# Secrets:    a value given as an argument can be read from the process list while the installer
#             runs, and stays in the shell history and the sudo log. Use the -file options, or
#             the variables GHOSTDEV_INSTALL_BASIC_AUTH and GHOSTDEV_INSTALL_TELEGRAM_TOKEN
#             (through sudo: sudo --preserve-env=GHOSTDEV_INSTALL_BASIC_AUTH ./install/install.sh).
# Settings:   /etc/ghostdev.env, /etc/ghostdev-telegram.env (never overwritten)
# Backups:    /var/backups/ghostdev/<timestamp>/
# State:      GHOSTDEV_STATE_DIR (default ~/.ghostdev of the terminal user)
# Requires:   Node.js 20+, tmux, git, bash, curl, nginx (installed when missing)
set -euo pipefail
# Installed files must stay readable by the services, whatever the caller's umask is.
umask 022

REPO="$(cd "$(dirname "$0")/.." && pwd)"

# SHA-256 of the files shipped by ghostdev 1.x, so an upgrade can tell "never edited" from
# "edited by the user". The nginx one is taken with the listen address blanked.
V1_TMUX_SHA=882a1c91998dce9e92cc3beab13ebf7e61da3ea77bb9b06ac977b148614e6074
V1_BASHRC_SHA=ee64987685774de5b0b4fd86322b7f96d64ff803ee1f6166f3c96214efa58677
V1_NGINX_SHA=7d5337cfb0db14a00d2d47fb7389fb5aeb3a87f146c33152c5027d61063ab8d4

info() { echo "==> $*"; }
warn() { echo "warning: $*" >&2; }
die()  { echo "error: $*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; }

trap 'echo "error: install.sh stopped at line $LINENO: $BASH_COMMAND" >&2' ERR

# ── Arguments ────────────────────────────────────────────────────────────────
opt_user=""; opt_port=""; opt_bind=""; opt_label=""; opt_auth=""; opt_ttyd=""; opt_allow=""; no_allow=0
opt_preview_port=""; opt_preview_origin=""; opt_public_origin=""; no_preview=0
opt_auth_file=""; opt_token_file=""; opt_auth_mode=""
opt_sso_owner=""; opt_sso_proxy=""; opt_sso_header=""; opt_sso_new=""; opt_sso_logout=""
opt_token=""; opt_chat=""; no_auth=0; dry=0; uninstall=0; force=0; agent_limits=0; ROOT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --user|--port|--bind|--allow|--label|--basic-auth|--auth|--ttyd-version|--telegram-token|--telegram-chat|--root|\
    --basic-auth-file|--telegram-token-file|\
    --sso-owner|--sso-proxy|--sso-header|--sso-new-users|--sso-logout-url|\
    --preview-port|--preview-origin|--public-origin)
      if [ $# -lt 2 ] || [ -z "$2" ]; then die "$1 needs a value"; fi ;;
  esac
  case "$1" in
    --user)           opt_user="$2"; shift 2 ;;
    --port)           opt_port="$2"; shift 2 ;;
    --bind)           opt_bind="$2"; shift 2 ;;
    --allow)          opt_allow="$2"; shift 2 ;;
    --no-allow)       no_allow=1; shift ;;
    --preview-port)   opt_preview_port="$2"; shift 2 ;;
    --preview-origin) opt_preview_origin="$2"; shift 2 ;;
    --no-preview)     no_preview=1; shift ;;
    --public-origin)  opt_public_origin="$2"; shift 2 ;;
    --label)          opt_label="$2"; shift 2 ;;
    --basic-auth)     opt_auth="$2"; shift 2 ;;
    --basic-auth-file) opt_auth_file="$2"; shift 2 ;;
    --no-basic-auth)  no_auth=1; shift ;;
    --auth)           opt_auth_mode="$2"; shift 2 ;;
    --sso-owner)      opt_sso_owner="$2"; shift 2 ;;
    --sso-proxy)      opt_sso_proxy="$2"; shift 2 ;;
    --sso-header)     opt_sso_header="$2"; shift 2 ;;
    --sso-new-users)  opt_sso_new="$2"; shift 2 ;;
    --sso-logout-url) opt_sso_logout="$2"; shift 2 ;;
    --ttyd-version)   opt_ttyd="$2"; shift 2 ;;
    --telegram-token) opt_token="$2"; shift 2 ;;
    --telegram-token-file) opt_token_file="$2"; shift 2 ;;
    --telegram-chat)  opt_chat="$2"; shift 2 ;;
    --root)           ROOT="${2%/}"; shift 2 ;;
    --agent-limits)   agent_limits=1; shift ;;
    --dry-run)        dry=1; shift ;;
    --uninstall)      uninstall=1; shift ;;
    --force)          force=1; shift ;;
    -h|--help)        usage; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

# A secret comes from its option, else from its file, else from its variable; the last two keep
# it out of the process list. secret_from OPTION VALUE FILE VARIABLE sets $secret.
secret_from() {
  secret="$2"
  [ -z "$2" ] || [ -z "$3" ] || die "$1 and $1-file are exclusive"
  if [ -n "$2" ]; then
    warn "$1 shows the secret in the process list and the shell history; $1-file or \$$4 do not"
  elif [ -n "$3" ]; then
    [ -r "$3" ] && [ ! -d "$3" ] || die "$1-file: cannot read $3"
    IFS= read -r secret < "$3" || [ -n "$secret" ] || die "$1-file: $3 is empty"
    secret="${secret%$'\r'}"
    [ -n "$secret" ] || die "$1-file: the first line of $3 is empty"
  else
    secret="${!4:-}"
  fi
}
secret_from --basic-auth "$opt_auth" "$opt_auth_file" GHOSTDEV_INSTALL_BASIC_AUTH; opt_auth="$secret"
secret_from --telegram-token "$opt_token" "$opt_token_file" GHOSTDEV_INSTALL_TELEGRAM_TOKEN; opt_token="$secret"
unset secret GHOSTDEV_INSTALL_BASIC_AUTH GHOSTDEV_INSTALL_TELEGRAM_TOKEN

[ "$dry" -eq 1 ] || [ -n "$ROOT" ] || [ "$(id -u)" -eq 0 ] || die "run as root (sudo), or use --dry-run"

ENV_FILE="$ROOT/etc/ghostdev.env"
TG_ENV_FILE="$ROOT/etc/ghostdev-telegram.env"
CONF_DIR="$ROOT/etc/ghostdev"
CONF="$CONF_DIR/install.conf"
MANIFEST="$CONF_DIR/manifest"
UNIT_DIR="$ROOT/etc/systemd/system"
BACKUP_DIR="$ROOT/var/backups/ghostdev/$(date +%Y%m%d-%H%M%S)"
n=1
while [ -e "$BACKUP_DIR" ]; do n=$((n + 1)); BACKUP_DIR="${BACKUP_DIR%.*}.$n"; done
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# Services and packages are only touched on a real, live install.
live() { [ "$dry" -eq 0 ] && [ -z "$ROOT" ]; }

# Read KEY from a KEY=value file without executing it.
kv_get() {
  [ -r "$2" ] || return 0
  sed -n "s/^$1=//p" "$2" | tail -n 1 | sed 's/^"\(.*\)"$/\1/; s/\\\(["\\]\)/\1/g'
}
# Quote a value the way systemd's EnvironmentFile expects.
env_line() { local v="${2//\\/\\\\}"; printf '%s="%s"\n' "$1" "${v//\"/\\\"}"; }

sha() { sha256sum "$1" | cut -d' ' -f1; }
recorded_sha() { [ ! -r "$MANIFEST" ] || awk -v f="$1" '$2 == f {print $1}' "$MANIFEST" | tail -n 1; }
forget() { # path
  [ "$dry" -eq 0 ] && [ -e "$MANIFEST" ] || return 0
  awk -v f="$1" '$2 != f' "$MANIFEST" > "$STAGE/manifest"
  cat "$STAGE/manifest" > "$MANIFEST"
}
# Paths ghostdev has installed below a directory.
recorded_under() {
  [ ! -r "$MANIFEST" ] || awk -v d="$1/" 'index($2, d) == 1 {print $2}' "$MANIFEST"
}
record() { # path sha
  [ "$dry" -eq 0 ] || return 0
  mkdir -p "$CONF_DIR"
  touch "$MANIFEST"
  awk -v f="$1" '$2 != f' "$MANIFEST" > "$STAGE/manifest"
  printf '%s  %s\n' "$2" "$1" >> "$STAGE/manifest"
  cat "$STAGE/manifest" > "$MANIFEST"
}

backup() {
  [ -e "$1" ] || return 0
  [ "$dry" -eq 0 ] || return 0
  local dest="$BACKUP_DIR${1#"$ROOT"}"
  (umask 077; mkdir -p "$(dirname "$dest")")
  cp -a "$1" "$dest"
}

# write SRC DEST MODE [OWNER]: atomic replace.
write() {
  [ "$dry" -eq 0 ] || return 0
  mkdir -p "$(dirname "$2")"
  # A file with an owner lives in that owner's home: see home_write.
  if [ -n "${4:-}" ] && [ -z "$ROOT" ]; then home_write "$2" "$3" < "$1"; return; fi
  local tmp="$2.ghostdev-tmp"
  install -m "$3" "$1" "$tmp"
  mv -f "$tmp" "$2"
}

# put SRC DEST MODE: a file that belongs to ghostdev. Replaced when it differs.
put() {
  if [ -e "$2" ] && cmp -s "$1" "$2"; then
    [ "$dry" -eq 1 ] || chmod "$3" "$2"
  else
    if [ -e "$2" ]; then echo "  update $2"; backup "$2"; else echo "  create $2"; fi
    write "$1" "$2" "$3"
  fi
  record "$2" "$(sha "$1")"
}

# put_config SRC DEST MODE OWNER STOCK_SHA CURRENT_SHA: a file the user may edit. Replaced
# only while it is still exactly what ghostdev installed; otherwise the new version is
# written next to it as DEST.ghostdev-new. A 7th argument of 1 replaces it anyway.
put_config() {
  if [ ! -e "$2" ]; then
    echo "  create $2"
    write "$1" "$2" "$3" "$4"
  elif cmp -s "$1" "$2"; then
    :
  elif [ "$6" = "$5" ] || [ "$(sha "$2")" = "$(recorded_sha "$2")" ] || [ "${7:-0}" -eq 1 ]; then
    echo "  update $2"
    backup "$2"
    write "$1" "$2" "$3" "$4"
  else
    warn "$2 has local changes, leaving it alone (new version: $2.ghostdev-new)"
    write "$1" "$2.ghostdev-new" "$3" "$4"
    return 1
  fi
  [ "$dry" -eq 1 ] || rm -f -- "$2.ghostdev-new"
  record "$2" "$(sha "$1")"
}

is_ours() { [ -f "$1" ] && grep -qi ghostdev "$1"; }

# Print the origin of an http(s) URL with nothing after the host, normalized; fail otherwise.
norm_origin() {
  local o="${1%/}" scheme host port
  o="${o,,}"
  [[ $o =~ ^(https?)://(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:([0-9]{1,5}))?$ ]] || return 1
  scheme="${BASH_REMATCH[1]}" host="${BASH_REMATCH[2]}" port="${BASH_REMATCH[4]}"
  if [ -n "$port" ]; then
    port=$((10#$port))
    [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || return 1
    case "$scheme:$port" in http:80|https:443) port="" ;; esac
  fi
  printf '%s://%s%s\n' "$scheme" "$host" "${port:+:$port}"
}
# Whether something on this machine accepts connections on a port.
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# >>> user home (install/test sources this block)
# The terminal user, and every agent that runs as them, can rewrite their home at any time,
# also while this script runs. Nothing found there is run or followed with more rights than
# theirs: as_user runs a command as that user whenever this script has more.
as_user() {
  if [ "$(id -u)" -eq 0 ] && [ "$GHOSTDEV_USER" != root ]; then
    runuser -u "$GHOSTDEV_USER" -- "$@"
  else
    "$@"
  fi
}
# Major version of the node the units will find: they run `env node` with this PATH. A node
# in the user's home is only tried with the user's own rights.
node_major() {
  local path="/usr/local/bin:/usr/bin:/bin"
  if [ "$(id -u)" -eq 0 ] || [ "$(id -un)" = "$GHOSTDEV_USER" ]; then path="$GHOSTDEV_HOME/.local/bin:$path"; fi
  as_user env PATH="$path" node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true
}
# home_write DEST HOW: put stdin into a file in the user's home, written by the user, so that
# root creates, follows and hands over nothing through a link planted there. HOW is "append",
# "rewrite" (in place: an existing file keeps its mode) or the mode of a file that replaces
# whatever is there. Not for --root, where DEST is in a staging directory.
home_write() {
  # shellcheck disable=SC2016  # "$1" and "$2" are expanded by the inner sh
  case "$2" in
    append)  as_user sh -c 'cat >> "$1"' _ "$1" ;;
    rewrite) as_user sh -c 'cat > "$1"' _ "$1" ;;
    *) as_user sh -c 'tmp="$1.ghostdev-tmp"; rm -f -- "$tmp" && (umask 077; cat > "$tmp") && chmod "$2" "$tmp" && mv -f -- "$tmp" "$1"' _ "$1" "$2" ;;
  esac || die "cannot write $1 as $GHOSTDEV_USER"
}
# <<< user home

# >>> tmux owner (install/test sources this block)
# tmux_owner TMUX_USER: sets TMUX_OWNER and TMUX_OWNER_HOME, the user whose tmux server the
# service talks to. That is the service user, unless the service runs as root and
# GHOSTDEV_TMUX_USER names somebody else: the server then runs tmux as that user.
tmux_owner() {
  local home
  TMUX_OWNER="$GHOSTDEV_USER" TMUX_OWNER_HOME="$GHOSTDEV_HOME"
  [ "$GHOSTDEV_USER" = root ] && [[ ${1:-} =~ ^[A-Za-z_][A-Za-z0-9_.-]*\$?$ ]] && [ "$1" != root ] || return 0
  home="$(getent passwd "$1" 2>/dev/null | cut -d: -f6 || true)"
  [[ $home == /* && $home != *[[:space:]]* ]] || return 0
  TMUX_OWNER="$1" TMUX_OWNER_HOME="$home"
}
# default_state_dir DIR: is DIR the ~/.ghostdev of the tmux owner or of the service user? Those
# keep the default tmux server; the server gives any other state directory a gd-<hash> socket.
default_state_dir() {
  local dir home
  dir="$(readlink -m "${ROOT:-}$1" 2>/dev/null || printf '%s' "$1")"
  for home in "$TMUX_OWNER_HOME" "$GHOSTDEV_HOME"; do
    [ "$dir" != "$(readlink -m "${ROOT:-}$home/.ghostdev" 2>/dev/null || printf '%s' "$home/.ghostdev")" ] || return 0
  done
  return 1
}
# <<< tmux owner

# >>> session check (install/test sources this block)
# Names of the tmux owner's sessions, one per line.
tmux_sessions() {
  local args=() sock="${TMUX_SOCKET:-}" owner="${TMUX_OWNER:-$GHOSTDEV_USER}"
  if [ -n "$sock" ] && [ "$sock" != default ]; then
    case "$sock" in */*) args=(-S "$sock") ;; *) args=(-L "$sock") ;; esac
  fi
  { if [ "$(id -un)" = "$owner" ]; then
      env -u TMUX tmux "${args[@]}" list-sessions -F '#{session_name}'
    else
      runuser -u "$owner" -- env -u TMUX tmux "${args[@]}" list-sessions -F '#{session_name}'
    fi 2>/dev/null || true; } | sort
}
# protect_tmux: a tmux server that was already running keeps the score it was started with, and
# every session dies with it. New ones get theirs from the units. Changes nothing else.
protect_tmux() {
  local args=() sock="${TMUX_SOCKET:-}" owner="${TMUX_OWNER:-$GHOSTDEV_USER}" pid
  if [ -n "$sock" ] && [ "$sock" != default ]; then
    case "$sock" in */*) args=(-S "$sock") ;; *) args=(-L "$sock") ;; esac
  fi
  if [ "$(id -un)" = "$owner" ]; then pid="$(env -u TMUX tmux "${args[@]}" display-message -p '#{pid}' 2>/dev/null || true)"
  else pid="$(runuser -u "$owner" -- env -u TMUX tmux "${args[@]}" display-message -p '#{pid}' 2>/dev/null || true)"; fi
  # The number comes from the user: only a tmux of theirs.
  [[ $pid =~ ^[0-9]+$ ]] && [ "$(stat -c %U "/proc/$pid" 2>/dev/null)" = "$owner" ] && [[ "$(cat "/proc/$pid/comm" 2>/dev/null)" == tmux* ]] || return 0
  [ "$(cat "/proc/$pid/oom_score_adj")" -le -900 ] || { echo -900 > "/proc/$pid/oom_score_adj"; } 2>/dev/null \
    || warn "the running tmux server cannot be protected from the kernel's OOM killer here"
}
# check_sessions BEFORE: warn loudly about sessions in BEFORE that no longer exist.
check_sessions() {
  local before lost
  before="$(printf '%s\n' "$1" | sed '/^$/d')"
  [ -n "$before" ] || return 0
  lost="$(comm -23 <(printf '%s\n' "$before") <(tmux_sessions))"
  if [ -z "$lost" ]; then
    info "All $(printf '%s\n' "$before" | wc -l) tmux sessions that were running are still running"
    return 0
  fi
  {
    echo "################################################################"
    echo "WARNING: tmux sessions that were running before are GONE:"
    printf '%s\n' "$lost" | sed 's/^/  - /'
    echo "Check 'journalctl -u ghostdev-stats -u ttyd' and the KillMode of both units."
    echo "################################################################"
  } >&2
  return 1
}
# <<< session check

# nginx: Debian layout (sites-available + symlink) or conf.d.
if [ -d "$ROOT/etc/nginx/sites-enabled" ] || { [ -n "$ROOT" ] || command -v apt-get >/dev/null; }; then
  NGINX_SITE="$ROOT/etc/nginx/sites-available/ghostdev.conf"
  NGINX_LINK="$ROOT/etc/nginx/sites-enabled/ghostdev.conf"
else
  NGINX_SITE="$ROOT/etc/nginx/conf.d/ghostdev.conf"
  NGINX_LINK=""
fi

# ── Uninstall ────────────────────────────────────────────────────────────────
if [ "$uninstall" -eq 1 ]; then
  drop() {
    [ -e "$1" ] || [ -L "$1" ] || return 0
    echo "  remove $1"
    [ "$dry" -eq 1 ] || rm -rf -- "$1"
  }
  info "Removing ghostdev"
  for unit in ghostdev-telegram ttyd ghostdev-stats; do
    file="$UNIT_DIR/$unit.service"
    [ -e "$file" ] || continue
    is_ours "$file" || { warn "$file was not created by ghostdev, keeping it"; continue; }
    if live; then systemctl disable --now "$unit.service" || warn "could not stop $unit"; fi
    drop "$file"
  done
  if [ -n "$NGINX_LINK" ]; then drop "$NGINX_LINK"; fi
  backup "$NGINX_SITE"
  drop "$NGINX_SITE"
  drop "$NGINX_SITE.ghostdev-new"
  while IFS= read -r file; do
    drop "$file"
  done < <(recorded_under "$ROOT/usr/local/bin")
  drop "$UNIT_DIR/nginx.service.d/ghostdev.conf"
  [ "$dry" -eq 1 ] || rmdir "$UNIT_DIR/nginx.service.d" 2>/dev/null || true
  drop "$ROOT/usr/local/bin/ghostdev-ttyd"
  drop "$ROOT/opt/ghostdev-server"
  drop "$ROOT/usr/local/share/ghostdev"
  drop "$ROOT/opt/ghostdev-stats"
  drop "$ROOT/opt/ghostdev-telegram"
  drop "$ROOT/var/www/ghostdev"
  drop "$CONF_DIR"
  if live; then
    systemctl daemon-reload
    if nginx -t -q; then systemctl reload nginx || true; fi
  fi
  info "Kept: /etc/ghostdev.env, /etc/ghostdev-telegram.env, ~/.tmux.conf, the ghostdev block"
  echo "    in ~/.bashrc, the state directory (~/.ghostdev), the ttyd binary, installed packages"
  echo "    and /var/backups/ghostdev."
  exit 0
fi

# ── Settings: flag, then saved value, then a ghostdev 1.x install, then default ──
v1_stats="$UNIT_DIR/ghostdev-stats.service"
v1_ttyd="$UNIT_DIR/ttyd.service"
legacy_user=""; legacy_bind=""; legacy_port=""
if [ ! -e "$CONF" ]; then
  [ ! -r "$v1_stats" ] || legacy_user="$(sed -n 's/^User=//p' "$v1_stats" | head -n 1)"
  if [ -r "$NGINX_SITE" ]; then
    listen="$(sed -n 's/^[[:space:]]*listen[[:space:]]\+\([^; ]*\).*;.*/\1/p' "$NGINX_SITE" | head -n 1)"
    case "$listen" in
      *:*) legacy_port="${listen##*:}"; legacy_bind="${listen%:*}" ;;
    esac
  fi
fi

pick() { local v; for v in "$@"; do [ -z "$v" ] || { printf '%s' "$v"; return; }; done; }
GHOSTDEV_USER="$(pick "$opt_user" "$(kv_get USER "$CONF")" "$legacy_user" "${SUDO_USER:-}" ghost)"
GHOSTDEV_PORT="$(pick "$opt_port" "$(kv_get PORT "$CONF")" "$legacy_port" 7680)"
GHOSTDEV_BIND="$(pick "$opt_bind" "$(kv_get BIND "$CONF")" "$legacy_bind" 127.0.0.1)"
TTYD_VERSION="$(pick "$opt_ttyd" "$(kv_get TTYD_VERSION "$CONF")" 1.7.7)"
[ "${GHOSTDEV_BIND#\[}" = "$GHOSTDEV_BIND" ] || { GHOSTDEV_BIND="${GHOSTDEV_BIND#\[}"; GHOSTDEV_BIND="${GHOSTDEV_BIND%\]}"; }

if ! [[ $GHOSTDEV_PORT =~ ^[0-9]+$ ]] || [ "$GHOSTDEV_PORT" -lt 1 ] || [ "$GHOSTDEV_PORT" -gt 65535 ]; then
  die "invalid --port: $GHOSTDEV_PORT"
fi
[[ $GHOSTDEV_BIND =~ ^[0-9A-Fa-f.:]+$ ]] || die "--bind must be an IP address: $GHOSTDEV_BIND"
GHOSTDEV_ALLOW="$(pick "$opt_allow" "$(kv_get ALLOW "$CONF")")"
[ "$no_allow" -eq 0 ] || GHOSTDEV_ALLOW=""
[ -z "$opt_allow" ] || [ "$no_allow" -eq 0 ] || die "--allow and --no-allow are exclusive"
[ -z "$GHOSTDEV_ALLOW" ] || [[ $GHOSTDEV_ALLOW =~ ^[0-9A-Fa-f.:/]+(,[0-9A-Fa-f.:/]+)*$ ]] \
  || die "--allow takes addresses or CIDRs separated by commas: $GHOSTDEV_ALLOW"
PREVIEW_PORT="$(pick "$opt_preview_port" "$(kv_get PREVIEW_PORT "$CONF")")"
PREVIEW_ORIGIN="$(pick "$opt_preview_origin" "$(kv_get PREVIEW_ORIGIN "$CONF")")"
PUBLIC_ORIGIN="$(pick "$opt_public_origin" "$(kv_get PUBLIC_ORIGIN "$CONF")")"
if [ "$no_preview" -eq 1 ]; then
  [ -z "$opt_preview_port$opt_preview_origin" ] || die "--no-preview and --preview-port/--preview-origin are exclusive"
  PREVIEW_PORT=""; PREVIEW_ORIGIN=""
fi
if [ -n "$PUBLIC_ORIGIN" ]; then
  PUBLIC_ORIGIN="$(norm_origin "$PUBLIC_ORIGIN")" || die "--public-origin must be an origin such as https://dev.example.com"
fi
if [ -n "$PREVIEW_PORT$PREVIEW_ORIGIN" ]; then
  if [ -z "$PREVIEW_PORT" ] || [ -z "$PREVIEW_ORIGIN" ]; then die "--preview-port and --preview-origin go together"; fi
  if ! [[ $PREVIEW_PORT =~ ^[0-9]{1,5}$ ]] || [ "$PREVIEW_PORT" -lt 1 ] || [ "$PREVIEW_PORT" -gt 65535 ]; then
    die "invalid --preview-port: $PREVIEW_PORT"
  fi
  [ "$PREVIEW_PORT" -ne "$GHOSTDEV_PORT" ] || die "--preview-port must differ from --port"
  PREVIEW_ORIGIN="$(norm_origin "$PREVIEW_ORIGIN")" || die "--preview-origin must be an origin such as https://preview.example.com or http://host:7690"
fi
[[ $TTYD_VERSION =~ ^[0-9][0-9A-Za-z.-]*$ ]] || die "invalid --ttyd-version: $TTYD_VERSION"
[[ $opt_label != *$'\n'* ]] || die "--label must be a single line"
[ -z "$opt_auth" ] || [[ $opt_auth == ?*:?* && $opt_auth != *[[:space:]]* ]] || die "--basic-auth must be user:password without spaces"
[ -z "$opt_auth" ] || [ "$no_auth" -eq 0 ] || die "--basic-auth and --no-basic-auth are exclusive"
[[ $opt_auth_mode =~ ^(|password|proxy|off)$ ]] || die "--auth must be password, proxy or off"
[[ $opt_sso_new =~ ^(|refuse|viewer)$ ]] || die "--sso-new-users must be refuse or viewer"
[ -z "$opt_sso_header" ] || [[ $opt_sso_header =~ ^[A-Za-z][A-Za-z0-9-]{1,63}$ ]] || die "--sso-header must be the name of a header"
[ -z "$opt_sso_owner" ] || [[ $opt_sso_owner =~ ^[A-Za-z0-9._@-]{1,64}$ ]] || die "--sso-owner takes letters, digits and . _ @ -"
[[ $opt_sso_logout != *[[:space:]\"\'\\\<\>]* ]] || die "--sso-logout-url must be an address without spaces or quotes"
[ -z "$opt_token" ] || [ -n "$opt_chat" ] || [ -n "$(kv_get GHOSTDEV_TELEGRAM_CHAT_IDS "$TG_ENV_FILE")" ] \
  || die "--telegram-token requires --telegram-chat (see docs/telegram-bridge.md)"

ent="$(getent passwd "$GHOSTDEV_USER" || true)"
[ -n "$ent" ] || die "user '$GHOSTDEV_USER' does not exist; create it or pass --user"
GHOSTDEV_HOME="$(printf '%s' "$ent" | cut -d: -f6)"
[[ $GHOSTDEV_HOME == /* && $GHOSTDEV_HOME != *[[:space:]]* ]] || die "unusable home directory for $GHOSTDEV_USER: '$GHOSTDEV_HOME'"

[ ! -e "$v1_ttyd" ] || is_ours "$v1_ttyd" || [ "$force" -eq 1 ] \
  || die "$v1_ttyd exists and was not created by ghostdev; use --force to replace it (it is backed up)"

telegram=0
if [ -n "$opt_token$opt_chat" ] || [ -e "$TG_ENV_FILE" ] || [ -e "$UNIT_DIR/ghostdev-telegram.service" ]; then
  telegram=1
fi

# ── Packages and ttyd ────────────────────────────────────────────────────────
missing=()
need() { command -v "$1" >/dev/null 2>&1 || missing+=("$2"); }
if command -v apt-get >/dev/null; then pm=apt; gettext="gettext-base"
elif command -v dnf >/dev/null; then pm=dnf; gettext=gettext
elif command -v pacman >/dev/null; then pm=pacman; gettext=gettext
else pm=""; gettext=gettext
fi
# Debian keeps nginx in /usr/sbin, which a non-root --dry-run may not have on PATH.
PATH="$PATH:/usr/sbin:/sbin"
need nginx nginx
need tmux tmux
need git git
need bash bash
need curl curl
need envsubst "$gettext"
need openssl openssl
need node nodejs

if [ "${#missing[@]}" -gt 0 ]; then
  if ! live; then
    info "Would install packages: ${missing[*]}"
  else
    info "Installing packages: ${missing[*]}"
    case "$pm" in
      apt) export DEBIAN_FRONTEND=noninteractive
           apt-get update -qq
           apt-get install -y --no-install-recommends ca-certificates "${missing[@]}" ;;
      dnf) dnf install -y ca-certificates "${missing[@]}" ;;
      pacman) pacman -Sy --noconfirm --needed ca-certificates "${missing[@]}" ;;
      *) die "no supported package manager (apt/dnf/pacman); install manually: ${missing[*]}" ;;
    esac
  fi
fi
command -v envsubst >/dev/null || die "envsubst is required ($gettext)"

# The units run `env node` with this PATH; a node from nvm would not be found.
node_major="$(node_major)"
if live; then
  [ -n "$node_major" ] || die "node is not installed in /usr/local/bin or /usr/bin"
  [ "$node_major" -ge 20 ] || die "Node.js 20 or newer is required (found major $node_major)"
elif [ -n "$node_major" ] && [ "$node_major" -lt 20 ]; then
  warn "Node.js 20 or newer is required (found major $node_major)"
fi

# >>> ttyd digest
# The digest pinned in the repository for a ttyd release binary, or nothing.
ttyd_pin() { # VERSION ASSET
  awk -v v="$1" -v a="$2" '$1 == v && $2 == a {print $3}' "$REPO/config/ttyd.sha256" | head -n 1
}
ttyd_matches_pin() { # FILE VERSION ASSET
  local pin; pin="$(ttyd_pin "$2" "$3")"
  [[ $pin =~ ^[0-9a-f]{64}$ ]] && [ "$(sha256sum "$1" | cut -d' ' -f1)" = "$pin" ]
}
# <<< ttyd digest

if live; then
  if [ "$(/usr/local/bin/ttyd --version 2>/dev/null | sed -n 's/^ttyd version \([0-9.]*\).*/\1/p')" = "$TTYD_VERSION" ]; then
    info "ttyd $TTYD_VERSION already installed"
  else
    info "Installing ttyd $TTYD_VERSION"
    case "$(uname -m)" in
      x86_64|amd64) asset=ttyd.x86_64 ;;
      aarch64|arm64) asset=ttyd.aarch64 ;;
      armv7l|armhf) asset=ttyd.armhf ;;
      armv6l|arm) asset=ttyd.arm ;;
      *) die "no ttyd binary for architecture $(uname -m)" ;;
    esac
    url="https://github.com/tsl0922/ttyd/releases/download/$TTYD_VERSION"
    curl -fsSL "$url/$asset" -o "$STAGE/$asset" || die "could not download $url/$asset"
    if [ -n "$(ttyd_pin "$TTYD_VERSION" "$asset")" ]; then
      ttyd_matches_pin "$STAGE/$asset" "$TTYD_VERSION" "$asset" \
        || die "$asset $TTYD_VERSION is not the binary pinned in config/ttyd.sha256; not installed"
    else
      warn "ttyd $TTYD_VERSION has no digest in config/ttyd.sha256: checking it against the release's own SHA256SUMS, which shows a damaged download but not a replaced one"
      curl -fsSL "$url/SHA256SUMS" -o "$STAGE/SHA256SUMS" || die "could not download $url/SHA256SUMS"
      (cd "$STAGE" && grep " $asset\$" SHA256SUMS | sha256sum -c --quiet -) || die "checksum mismatch for $asset"
    fi
    backup /usr/local/bin/ttyd
    write "$STAGE/$asset" /usr/local/bin/ttyd 0755
  fi
else
  info "Would ensure ttyd $TTYD_VERSION in /usr/local/bin"
fi

# ── Settings files ───────────────────────────────────────────────────────────
# set_key FILE KEY VALUE: change one line, leave the rest of the file as the user wrote it.
set_key() {
  [ "$dry" -eq 0 ] || { echo "  set $2 in $1"; return 0; }
  { [ ! -e "$1" ] || grep -v "^$2=" "$1" || true; env_line "$2" "$3"; } > "$STAGE/env"
  write "$STAGE/env" "$1" 0600
}
del_key() {
  [ -e "$1" ] && grep -q "^$2=" "$1" || return 0
  [ "$dry" -eq 0 ] || { echo "  remove $2 from $1"; return 0; }
  grep -v "^$2=" "$1" > "$STAGE/env" || true
  write "$STAGE/env" "$1" 0600
}

info "Settings"
if [ ! -e "$ENV_FILE" ]; then
  {
    echo "# ghostdev settings, read by the ttyd, server and telegram services (see .env.example)."
    echo "# The installer never overwrites this file. Apply changes by running it again."
    # ghostdev 1.x kept settings inline in the units: carry them over.
    if [ -r "$v1_stats" ]; then
      sed -n 's/^Environment=\(GHOSTDEV_[A-Z_]*\)=\(.*\)$/\1 \2/p' "$v1_stats" | while read -r k v; do
        [ "$k" = GHOSTDEV_STATS_BIND ] || env_line "$k" "$v"
      done
    fi
    if [ -r "$v1_ttyd" ]; then
      old_auth="$(sed -n 's/^ExecStart=.*ttyd .* -c \([^ ]*\) -t .*/\1/p' "$v1_ttyd")"
      [ -z "$old_auth" ] || env_line GHOSTDEV_BASIC_AUTH "$old_auth"
    fi
  } > "$STAGE/env.new"
  grep -q '^GHOSTDEV_NODE_LABEL=' "$STAGE/env.new" || env_line GHOSTDEV_NODE_LABEL "$(hostname)" >> "$STAGE/env.new"
  grep -q '^GHOSTDEV_STATS_PORT=' "$STAGE/env.new" || env_line GHOSTDEV_STATS_PORT 9090 >> "$STAGE/env.new"
  echo "  create $ENV_FILE"
  write "$STAGE/env.new" "$ENV_FILE" 0600
else
  [ "$dry" -eq 1 ] || chmod 0600 "$ENV_FILE"
fi
[ -z "$opt_label" ] || set_key "$ENV_FILE" GHOSTDEV_NODE_LABEL "$opt_label"
[ -z "$opt_auth" ] || set_key "$ENV_FILE" GHOSTDEV_BASIC_AUTH "$opt_auth"
[ "$no_auth" -eq 0 ] || del_key "$ENV_FILE" GHOSTDEV_BASIC_AUTH
# Effective values. During a dry run the file may not reflect the flags yet.
env_val() { kv_get "$1" "$([ -e "$ENV_FILE" ] && echo "$ENV_FILE" || echo "$STAGE/env.new")"; }
STATS_PORT="$(pick "$(env_val GHOSTDEV_STATS_PORT)" 9090)"
TTYD_PORT="$(pick "$(env_val GHOSTDEV_TTYD_PORT)" 7681)"
[[ $STATS_PORT =~ ^[0-9]+$ && $TTYD_PORT =~ ^[0-9]+$ ]] || die "GHOSTDEV_STATS_PORT and GHOSTDEV_TTYD_PORT must be numbers"
BASIC_AUTH="$(env_val GHOSTDEV_BASIC_AUTH)"
[ -z "$opt_auth" ] || BASIC_AUTH="$opt_auth"
[ "$no_auth" -eq 0 ] || BASIC_AUTH=""
# The server's own sign-in (server/lib/auth.js). The server refuses any other value too.
AUTH_MODE="$(pick "$opt_auth_mode" "$(env_val GHOSTDEV_AUTH)" off)"
AUTH_MODE="${AUTH_MODE,,}"
[[ $AUTH_MODE =~ ^(password|proxy|off)$ ]] || die "GHOSTDEV_AUTH must be password, proxy or off, not: $AUTH_MODE"
# Sign-in by the identity proxy in front: checked whole before anything of it is written.
IDENTITY_MAPS="" IDENTITY_PASS="" IDENTITY_NONE=""
if [ "$AUTH_MODE" = proxy ]; then
  SSO_OWNER="$(pick "$opt_sso_owner" "$(env_val GHOSTDEV_AUTH_PROXY_OWNER)")"
  SSO_PROXY="$(pick "$opt_sso_proxy" "$(env_val GHOSTDEV_TRUSTED_PROXIES)")"
  SSO_HEADER="$(pick "$opt_sso_header" "$(env_val GHOSTDEV_AUTH_PROXY_HEADER)" X-authentik-username)"
  SSO_SECRET="$(env_val GHOSTDEV_AUTH_PROXY_SECRET)"
  [ -n "$SSO_OWNER" ] || die "--auth proxy needs --sso-owner: your user name at the identity proxy"
  [ -n "$SSO_PROXY" ] || die "--auth proxy needs --sso-proxy: the address the identity proxy connects from"
  # shellcheck source=config/proxy-identity.sh
  . "$REPO/config/proxy-identity.sh"
  identity_blocks "$SSO_HEADER" "$SSO_PROXY" || die "GHOSTDEV_AUTH=proxy: --sso-header or --sso-proxy cannot be used"
  [ -n "$SSO_SECRET" ] || SSO_SECRET="$(openssl rand -hex 32)"
  [[ $SSO_SECRET =~ ^[A-Za-z0-9_-]{32,256}$ ]] || die "GHOSTDEV_AUTH_PROXY_SECRET must be 32 or more letters, digits, - and _ (openssl rand -hex 32)"
elif [ -n "$opt_sso_owner$opt_sso_proxy$opt_sso_header$opt_sso_new$opt_sso_logout" ]; then
  die "the --sso options go with --auth proxy"
fi

# ── Previews ─────────────────────────────────────────────────────────────────
# GHOSTDEV_PREVIEW_PORT is the server's internal listener; nginx publishes PREVIEW_PORT.
# env_set KEY VALUE: change one key of the settings file, only when it differs.
env_set() {
  [ "$(env_val "$1")" != "$2" ] || return 0
  [ "$dry" -eq 1 ] || { echo "  set $1 in $ENV_FILE"; [ -e "$BACKUP_DIR${ENV_FILE#"$ROOT"}" ] || backup "$ENV_FILE"; }
  set_key "$ENV_FILE" "$1" "$2"
}
[ -z "$opt_auth_mode" ] || env_set GHOSTDEV_AUTH "$opt_auth_mode"
if [ "$AUTH_MODE" = proxy ]; then
  env_set GHOSTDEV_AUTH_PROXY_OWNER "$SSO_OWNER"
  env_set GHOSTDEV_TRUSTED_PROXIES "$SSO_PROXY"
  env_set GHOSTDEV_AUTH_PROXY_HEADER "$SSO_HEADER"
  env_set GHOSTDEV_AUTH_PROXY_SECRET "$SSO_SECRET"
  [ -z "$opt_sso_new" ] || env_set GHOSTDEV_AUTH_PROXY_NEW_USERS "$opt_sso_new"
  [ -z "$opt_sso_logout" ] || env_set GHOSTDEV_AUTH_PROXY_LOGOUT_URL "$opt_sso_logout"
fi
PREVIEW_INTERNAL=""
if [ -n "$PREVIEW_PORT" ]; then
  # The preview origin must not be the app's: a previewed program could then drive terminals.
  app_origins=("http://127.0.0.1:$GHOSTDEV_PORT" "http://localhost:$GHOSTDEV_PORT" "http://[::1]:$GHOSTDEV_PORT")
  case "$GHOSTDEV_BIND" in
    0.0.0.0|::) for addr in $(hostname) $(hostname -I 2>/dev/null || true); do
                  [[ $addr != *:* ]] || addr="[$addr]"
                  app_origins+=("http://$addr:$GHOSTDEV_PORT")
                done ;;
    *:*) app_origins+=("http://[$GHOSTDEV_BIND]:$GHOSTDEV_PORT") ;;
    *) app_origins+=("http://$GHOSTDEV_BIND:$GHOSTDEV_PORT") ;;
  esac
  public="$(pick "$PUBLIC_ORIGIN" "$(env_val GHOSTDEV_PUBLIC_ORIGIN)")"
  IFS=', ' read -r -a public_list <<< "$public"
  app_origins+=(${public_list[@]+"${public_list[@]}"})
  for o in "${app_origins[@]}"; do
    [ "$(norm_origin "$o" || true)" != "$PREVIEW_ORIGIN" ] \
      || die "--preview-origin $PREVIEW_ORIGIN is the origin of the app itself; previews need a different one"
  done
  [[ $PREVIEW_ORIGIN != *:"$STATS_PORT" ]] || die "--preview-origin must not use the server's port $STATS_PORT"

  taken=" $GHOSTDEV_PORT $PREVIEW_PORT $STATS_PORT $TTYD_PORT "
  PREVIEW_INTERNAL="$(env_val GHOSTDEV_PREVIEW_PORT)"
  if [ -n "$PREVIEW_INTERNAL" ]; then
    [[ $PREVIEW_INTERNAL =~ ^[0-9]+$ && $taken != *" $PREVIEW_INTERNAL "* ]] \
      || die "GHOSTDEV_PREVIEW_PORT=$PREVIEW_INTERNAL in $ENV_FILE collides with another ghostdev port"
  else
    for p in $(seq 9091 9120); do
      if [[ $taken != *" $p "* ]] && ! port_busy "$p"; then PREVIEW_INTERNAL="$p"; break; fi
    done
    [ -n "$PREVIEW_INTERNAL" ] || die "no free port for the preview proxy; set GHOSTDEV_PREVIEW_PORT in $ENV_FILE"
  fi
  env_set GHOSTDEV_PREVIEW_PORT "$PREVIEW_INTERNAL"
  env_set GHOSTDEV_PREVIEW_ORIGIN "$PREVIEW_ORIGIN"
fi
if [ "$no_preview" -eq 1 ]; then
  del_key "$ENV_FILE" GHOSTDEV_PREVIEW_PORT
  del_key "$ENV_FILE" GHOSTDEV_PREVIEW_ORIGIN
fi
if [ -n "$PUBLIC_ORIGIN" ]; then
  env_set GHOSTDEV_PUBLIC_ORIGIN "$PUBLIC_ORIGIN"
elif [ -n "$PREVIEW_PORT" ] && [ -z "$(env_val GHOSTDEV_PUBLIC_ORIGIN)" ]; then
  # Only certain when browsers connect to this nginx directly, on one known address.
  case "$GHOSTDEV_BIND" in
    0.0.0.0|::|::1|127.*) derived="" ;;
    *:*) derived="http://[$GHOSTDEV_BIND]:$GHOSTDEV_PORT" ;;
    *) derived="http://$GHOSTDEV_BIND:$GHOSTDEV_PORT" ;;
  esac
  if [ -n "$derived" ] && [ -z "$GHOSTDEV_ALLOW" ]; then
    env_set GHOSTDEV_PUBLIC_ORIGIN "$(norm_origin "$derived")"
  else
    warn "pass --public-origin URL (the address you open ghostdev at), so a preview origin equal to it is refused"
  fi
fi

{ echo "USER=$GHOSTDEV_USER"; echo "PORT=$GHOSTDEV_PORT"; echo "BIND=$GHOSTDEV_BIND"; echo "ALLOW=$GHOSTDEV_ALLOW"; echo "PREVIEW_PORT=$PREVIEW_PORT"; echo "PREVIEW_ORIGIN=$PREVIEW_ORIGIN"; echo "PUBLIC_ORIGIN=$PUBLIC_ORIGIN"; echo "TTYD_VERSION=$TTYD_VERSION"; } > "$STAGE/install.conf"
if [ "$dry" -eq 0 ]; then
  mkdir -p "$CONF_DIR"
  chmod 0755 "$CONF_DIR"
  write "$STAGE/install.conf" "$CONF" 0644
fi

# ── App files (root-owned: sessions can read them, not modify them) ──────────
# copy_tree SRC DEST: everything except tests, dependencies, dotfiles and editor leftovers.
# Executables stay executable.
copy_tree() {
  local f mode
  while IFS= read -r -d '' f; do
    mode=0644
    [ ! -x "$1/$f" ] || mode=0755
    put "$1/$f" "$2/$f" "$mode"
  done < <(cd "$1" && find . \( -name test -o -name node_modules -o -name '.?*' -o -name '*~' -o -name '*.bak' \) -prune \
             -o -type f -printf '%P\0' | sort -z)
  [ "$dry" -eq 1 ] || find "$2" -type d -exec chmod 0755 {} +
}

# prune_stale SRC DEST [NAME...]: remove (after a backup) files an earlier version installed
# under DEST that SRC no longer has. They come from the manifest, plus NAMEs for installs
# that predate it. Anything else found in DEST is yours and stays.
prune_stale() {
  local src="$1" dest="$2" f rel
  shift 2
  { recorded_under "$dest"; for rel in "$@"; do printf '%s\n' "$dest/$rel"; done; } | sort -u > "$STAGE/stale"
  while IFS= read -r f; do
    rel="${f#"$dest"/}"
    [ ! -f "$src/$rel" ] || continue
    if [ -f "$f" ]; then
      echo "  remove stale $f"
      [ "$dry" -eq 0 ] || continue
      backup "$f"
      rm -f -- "$f"
    fi
    forget "$f"
  done < "$STAGE/stale"
  [ "$dry" -eq 1 ] || [ ! -d "$dest" ] || find "$dest" -depth -type d -empty -delete
}

info "App files"
copy_tree "$REPO/web" "$ROOT/var/www/ghostdev"
copy_tree "$REPO/server" "$ROOT/opt/ghostdev-server"
put "$REPO/config/ghostdev-ttyd" "$ROOT/usr/local/bin/ghostdev-ttyd" 0755
for f in "$REPO"/bin/*; do
  if [ ! -f "$f" ] || [ ! -x "$f" ]; then continue; fi
  put "$f" "$ROOT/usr/local/bin/${f##*/}" 0755
done
# The Claude Code skill that teaches agents the ghostdev command, when the tree has one.
[ ! -d "$REPO/agent-skill/ghostdev" ] || copy_tree "$REPO/agent-skill/ghostdev" "$ROOT/usr/local/share/ghostdev/skill"
[ ! -d "$REPO/plugins" ] || copy_tree "$REPO/plugins" "$ROOT/usr/local/share/ghostdev/plugins"
# What is new, for Settings, About.
[ ! -f "$REPO/CHANGELOG.md" ] || put "$REPO/CHANGELOG.md" "$ROOT/usr/local/share/ghostdev/CHANGELOG.md" 0644
if [ "$dry" -eq 0 ] && [ -z "$ROOT" ]; then
  # 1.x gave these to the terminal user.
  chown -R root:root /var/www/ghostdev /opt/ghostdev-server
fi

# State directory: workspaces, events and hook tokens, private to the terminal user.
STATE_DIR="$(pick "$(env_val GHOSTDEV_STATE_DIR)" "$GHOSTDEV_HOME/.ghostdev")"
[[ $STATE_DIR == /* && $STATE_DIR != / ]] || die "GHOSTDEV_STATE_DIR must be an absolute path: $STATE_DIR"
# An installed service owns the user's tmux sessions even when GHOSTDEV_STATE_DIR was moved
# outside ~/.ghostdev: pin GHOSTDEV_TMUX_SOCKET=default unless one was set, so upgrading an
# existing install keeps its sessions instead of switching to a derived gd-<hash> socket.
# A service running as root for another user (GHOSTDEV_TMUX_USER) owns that user's sessions:
# their ~/.ghostdev is a default state directory as well, as in server/lib/config.js.
tmux_owner "$(env_val GHOSTDEV_TMUX_USER)"
if ! default_state_dir "$STATE_DIR" && [ -z "$(env_val GHOSTDEV_TMUX_SOCKET)" ]; then
  env_set GHOSTDEV_TMUX_SOCKET default
fi
TMUX_SOCKET="$(env_val GHOSTDEV_TMUX_SOCKET)"
state="$ROOT$STATE_DIR"
if [ -L "$state" ]; then
  warn "$state is a symlink, leaving its permissions alone (it should be private: mode 0700)"
elif [ -d "$state" ] && [ "$(stat -c %a "$state")" = 700 ]; then
  :
else
  echo "  state directory $state (mode 0700)"
  if [ "$dry" -eq 0 ]; then
    # shellcheck disable=SC2016  # "$1" is expanded by the inner sh
    if [ -n "$ROOT" ]; then
      mkdir -p "$state"
      chmod 0700 "$state"
    # As the user, so that root never follows a link planted in their home. A directory
    # outside what they can write to (/var/lib/...) is created for them instead.
    elif ! runuser -u "$GHOSTDEV_USER" -- sh -c 'umask 077; mkdir -p "$1" && chmod 700 "$1"' _ "$state" 2>/dev/null; then
      [ ! -e "$state" ] || die "$state exists and $GHOSTDEV_USER cannot make it private"
      install -d -m 0700 -o "$GHOSTDEV_USER" -g "$(id -gn "$GHOSTDEV_USER")" "$state"
    fi
  fi
fi

info "tmux config and shell settings for $GHOSTDEV_USER"
tmux_conf="$ROOT$GHOSTDEV_HOME/.tmux.conf"
cur=""; [ ! -e "$tmux_conf" ] || cur="$(sha "$tmux_conf")"
put_config "$REPO/config/tmux.conf" "$tmux_conf" 0644 "$GHOSTDEV_USER" "$V1_TMUX_SHA" "$cur" || true

bashrc="$ROOT$GHOSTDEV_HOME/.bashrc"
snippet="$REPO/config/bashrc.snippet"
if ! grep -q '^# >>> ghostdev shell tweaks >>>' "$bashrc" 2>/dev/null; then
  echo "  add the ghostdev block to $bashrc"
  if [ "$dry" -eq 0 ]; then
    backup "$bashrc"
    mkdir -p "$(dirname "$bashrc")"
    if [ -n "$ROOT" ]; then cat "$snippet" >> "$bashrc"; else home_write "$bashrc" append < "$snippet"; fi
    record "$bashrc#block" "$(sha "$snippet")"
  fi
else
  sed -n '/^# >>> ghostdev shell tweaks >>>/,/^# <<< ghostdev shell tweaks <<</p' "$bashrc" > "$STAGE/block"
  cur="$(sha "$STAGE/block")"
  if cmp -s "$STAGE/block" "$snippet"; then
    record "$bashrc#block" "$cur"
  elif grep -q '^# <<< ghostdev shell tweaks <<<' "$STAGE/block" \
       && { [ "$cur" = "$V1_BASHRC_SHA" ] || [ "$cur" = "$(recorded_sha "$bashrc#block")" ]; }; then
    echo "  update the ghostdev block in $bashrc"
    if [ "$dry" -eq 0 ]; then
      backup "$bashrc"
      awk -v new="$snippet" '
        /^# >>> ghostdev shell tweaks >>>/ { while ((getline line < new) > 0) print line; skip = 1 }
        !skip { print }
        /^# <<< ghostdev shell tweaks <<</ { skip = 0 }
      ' "$bashrc" > "$STAGE/bashrc"
      # Keeps owner and mode.
      if [ -n "$ROOT" ]; then cat "$STAGE/bashrc" > "$bashrc"; else home_write "$bashrc" rewrite < "$STAGE/bashrc"; fi
      record "$bashrc#block" "$(sha "$snippet")"
    fi
  else
    warn "the ghostdev block in $bashrc has local changes, leaving it alone (new version: $snippet)"
  fi
fi

# ── Services ─────────────────────────────────────────────────────────────────
export GHOSTDEV_USER GHOSTDEV_HOME
put_unit() { # template unit-name
  local dest="$UNIT_DIR/$2" old
  # shellcheck disable=SC2016  # envsubst takes the variable names literally
  envsubst '${GHOSTDEV_USER} ${GHOSTDEV_HOME}' < "$REPO/install/$1" > "$STAGE/$2"
  old="$(recorded_sha "$dest")"
  if [ -n "$old" ] && [ -e "$dest" ] && [ "$(sha "$dest")" != "$old" ]; then
    warn "$dest was edited; replacing it (copy in $BACKUP_DIR). Use 'systemctl edit' for overrides."
  fi
  put "$STAGE/$2" "$dest" 0644
}

info "systemd units"
put_unit ttyd.service.tmpl ttyd.service
put_unit ghostdev-stats.service.tmpl ghostdev-stats.service
# nginx is the system's own unit: only this one line is added to it, from its next restart on.
printf '%s\n' '# ghostdev: without nginx nobody reaches the terminals (docs/machine-guard.md)' '[Service]' 'OOMScoreAdjust=-500' > "$STAGE/nginx-oom.conf"
put "$STAGE/nginx-oom.conf" "$UNIT_DIR/nginx.service.d/ghostdev.conf" 0644

if [ "$telegram" -eq 1 ]; then
  info "Telegram bridge"
  if [ ! -e "$TG_ENV_FILE" ]; then
    if [ -z "$opt_token" ] || [ -z "$opt_chat" ]; then die "$TG_ENV_FILE is missing; pass --telegram-token and --telegram-chat"; fi
    echo "  create $TG_ENV_FILE"
    echo "# ghostdev Telegram bridge (see .env.example). Never overwritten by the installer." > "$STAGE/tg.env"
    env_line GHOSTDEV_TELEGRAM_TOKEN "$opt_token" >> "$STAGE/tg.env"
    env_line GHOSTDEV_TELEGRAM_CHAT_IDS "$opt_chat" >> "$STAGE/tg.env"
    write "$STAGE/tg.env" "$TG_ENV_FILE" 0600
  else
    [ -z "$opt_token" ] || set_key "$TG_ENV_FILE" GHOSTDEV_TELEGRAM_TOKEN "$opt_token"
    [ -z "$opt_chat" ] || set_key "$TG_ENV_FILE" GHOSTDEV_TELEGRAM_CHAT_IDS "$opt_chat"
  fi
  copy_tree "$REPO/telegram" "$ROOT/opt/ghostdev-telegram"
  [ "$dry" -eq 1 ] || [ -n "$ROOT" ] || chown -R root:root /opt/ghostdev-telegram
  put_unit ghostdev-telegram.service.tmpl ghostdev-telegram.service
fi

# ── Files that are no longer part of ghostdev ────────────────────────────────
info "Cleanup"
prune_stale "$REPO/web" "$ROOT/var/www/ghostdev" app.js files.js i18n.js ui.js
# 2.x and older kept the backend in stats/. $STAGE/none is empty: everything there is stale.
if [ -d "$ROOT/opt/ghostdev-stats" ]; then
  prune_stale "$STAGE/none" "$ROOT/opt/ghostdev-stats" server.js package.json
  [ ! -d "$ROOT/opt/ghostdev-stats" ] || [ "$dry" -eq 1 ] \
    || warn "$ROOT/opt/ghostdev-stats still holds files ghostdev did not install; they are kept"
fi
prune_stale "$REPO/server" "$ROOT/opt/ghostdev-server"
prune_stale "$REPO/agent-skill/ghostdev" "$ROOT/usr/local/share/ghostdev/skill"
prune_stale "$REPO/plugins" "$ROOT/usr/local/share/ghostdev/plugins"
[ "$telegram" -eq 0 ] || prune_stale "$REPO/telegram" "$ROOT/opt/ghostdev-telegram"

# ── nginx ────────────────────────────────────────────────────────────────────
info "nginx site"
AUTH_DIRECTIVES=""
if [ -n "$BASIC_AUTH" ]; then
  [[ $BASIC_AUTH == ?*:?* ]] || die "GHOSTDEV_BASIC_AUTH must be user:password"
  AUTH_DIRECTIVES="auth_basic \"ghostdev\"; auth_basic_user_file /etc/ghostdev/htpasswd;"
  if [ "$dry" -eq 0 ]; then
    # SHA-512 crypt ($6$): nginx hands it to the system's crypt(), as checked against nginx
    # 1.26 on Debian 13. Not apr1, which is 1000 rounds of MD5.
    hash="$(printf '%s' "${BASIC_AUTH#*:}" | openssl passwd -6 -stdin)"
    [[ $hash == '$6$'* ]] || die "openssl could not hash the basic auth password (openssl passwd -6)"
    printf '%s:%s\n' "${BASIC_AUTH%%:*}" "$hash" > "$STAGE/htpasswd"
    write "$STAGE/htpasswd" "$CONF_DIR/htpasswd" 0640
    if [ -z "$ROOT" ]; then
      # Readable by the nginx worker user and nobody else.
      nginx_user="$(sed -n 's/^[[:space:]]*user[[:space:]]\+\([^; ]*\).*;.*/\1/p' /etc/nginx/nginx.conf | head -n 1)"
      chgrp "$(id -gn "${nginx_user:-www-data}")" "$CONF_DIR/htpasswd"
    fi
  fi
elif [ "$dry" -eq 0 ]; then
  rm -f "$CONF_DIR/htpasswd"
fi

# The built-in sign-in covers the API by itself. The terminal is ttyd's, which nginx reaches
# without passing the server, so nginx asks the server first (auth_request). Both values stay
# empty when the sign-in is off, and the site is then exactly what it was without it.
TTY_AUTH="" AUTH_LOCATION=""
if [ "$AUTH_MODE" != off ]; then
  if command -v nginx >/dev/null 2>&1 && ! nginx -V 2>&1 | grep -q http_auth_request_module; then
    die "GHOSTDEV_AUTH=$AUTH_MODE needs an nginx built with http_auth_request_module (Debian and Ubuntu: any nginx package)"
  fi
  TTY_AUTH=$'\n        auth_request /_ghostdev_auth;'
  # shellcheck disable=SC2016  # literal nginx variables
  AUTH_LOCATION=$'\n\n    # Is this browser signed in? 204, 401 or 403 from the server; never reachable from outside.\n    location = /_ghostdev_auth {\n        internal;\n        proxy_pass http://127.0.0.1:'"$STATS_PORT"$'/auth/check;\n        proxy_pass_request_body off;\n        proxy_set_header Content-Length "";\n        proxy_set_header Upgrade "";\n        proxy_set_header X-Original-URI $request_uri;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;'"$IDENTITY_PASS"$'\n    }'
fi

# Client allowlist: nginx answers 403 to everybody else, before any proxying.
if [ -n "$GHOSTDEV_ALLOW" ]; then
  allow_directives="allow 127.0.0.1; allow ::1;"
  IFS=, read -r -a allow_list <<< "$GHOSTDEV_ALLOW"
  for addr in "${allow_list[@]}"; do allow_directives+=" allow $addr;"; done
  AUTH_DIRECTIVES="$allow_directives deny all; $AUTH_DIRECTIVES"
fi

listen_addr="$GHOSTDEV_BIND"
[[ $listen_addr != *:* ]] || listen_addr="[$listen_addr]"
# The app's page may show the preview origin in a frame (the preview panel), and nothing else.
# shellcheck disable=SC2016  # envsubst takes the variable names literally
export GHOSTDEV_IDENTITY_MAPS="$IDENTITY_MAPS" GHOSTDEV_IDENTITY_PASS="$IDENTITY_PASS" GHOSTDEV_IDENTITY_NONE="$IDENTITY_NONE"
# shellcheck disable=SC2016
GHOSTDEV_BIND="$listen_addr" GHOSTDEV_PORT="$GHOSTDEV_PORT" GHOSTDEV_STATS_PORT="$STATS_PORT" \
  GHOSTDEV_TTYD_PORT="$TTYD_PORT" GHOSTDEV_AUTH_DIRECTIVES="$AUTH_DIRECTIVES" \
  GHOSTDEV_FRAME_SRC="${PREVIEW_ORIGIN:+ $PREVIEW_ORIGIN}" \
  GHOSTDEV_TTY_AUTH="$TTY_AUTH" GHOSTDEV_AUTH_LOCATION="$AUTH_LOCATION" \
  envsubst '${GHOSTDEV_BIND} ${GHOSTDEV_PORT} ${GHOSTDEV_STATS_PORT} ${GHOSTDEV_TTYD_PORT} ${GHOSTDEV_AUTH_DIRECTIVES} ${GHOSTDEV_FRAME_SRC} ${GHOSTDEV_TTY_AUTH} ${GHOSTDEV_AUTH_LOCATION} ${GHOSTDEV_IDENTITY_MAPS} ${GHOSTDEV_IDENTITY_PASS} ${GHOSTDEV_IDENTITY_NONE}' \
  < "$REPO/install/nginx-ghostdev.conf.tmpl" > "$STAGE/nginx.conf"
if [ -n "$PREVIEW_PORT" ]; then
  # Same allowlist and password as the app.
  # shellcheck disable=SC2016  # envsubst takes the variable names literally
  GHOSTDEV_PREVIEW_LISTEN="$listen_addr:$PREVIEW_PORT" GHOSTDEV_PREVIEW_INTERNAL="$PREVIEW_INTERNAL" \
    GHOSTDEV_AUTH_DIRECTIVES="$AUTH_DIRECTIVES" \
    envsubst '${GHOSTDEV_PREVIEW_LISTEN} ${GHOSTDEV_PREVIEW_INTERNAL} ${GHOSTDEV_AUTH_DIRECTIVES} ${GHOSTDEV_IDENTITY_NONE}' \
    < "$REPO/install/nginx-preview.conf.tmpl" >> "$STAGE/nginx.conf"
fi

cur=""
[ ! -e "$NGINX_SITE" ] || cur="$(sed -E 's/^([[:space:]]*listen ).*;/\1X;/' "$NGINX_SITE" | sha256sum | cut -d' ' -f1)"
had_site=0; [ ! -e "$NGINX_SITE" ] || { had_site=1; cp "$NGINX_SITE" "$STAGE/nginx.previous"; }
if ! put_config "$STAGE/nginx.conf" "$NGINX_SITE" 0644 "" "$V1_NGINX_SHA" "$cur" "$force"; then
  warn "merge $NGINX_SITE.ghostdev-new into your site, or run again with --force to replace it"
  grep -q 'location = /api/events' "$NGINX_SITE" \
    || warn "your nginx site is older than this version: scripts may stay cached in browsers"
  [ -z "$PREVIEW_PORT" ] || grep -qF "proxy_pass http://127.0.0.1:$PREVIEW_INTERNAL;" "$NGINX_SITE" \
    || warn "your nginx site has no preview server block: nothing will answer on port $PREVIEW_PORT"
  # shellcheck disable=SC2016  # literal nginx variable
  grep -q 'proxy_set_header Host \$http_host' "$NGINX_SITE" || [ "$GHOSTDEV_PORT" = 80 ] || [ "$GHOSTDEV_PORT" = 443 ] \
    || warn "your nginx site must send 'proxy_set_header Host \$http_host' to /tty, or the terminal will not connect"
  # Without it the server cannot tell a proxied request from one made on this machine.
  grep -q 'proxy_set_header X-Forwarded-For' "$NGINX_SITE" \
    || warn "your nginx site does not send 'proxy_set_header X-Forwarded-For' to /api/: remote clients would pass for local ones. Merge $NGINX_SITE.ghostdev-new"
  [ -z "$BASIC_AUTH" ] || grep -q auth_basic "$NGINX_SITE" \
    || warn "your nginx site has no auth_basic: /api/ is NOT password protected. Merge $NGINX_SITE.ghostdev-new"
  # Here a warning is not enough: the terminal would be open, or a client could try names.
  if [ "$AUTH_MODE" = proxy ]; then
    # shellcheck disable=SC2016  # literal nginx variables
    for line in 'auth_request /_ghostdev_auth' 'proxy_set_header X-Ghostdev-Proxy-Secret $ghostdev_proof;' "proxy_set_header $SSO_HEADER \$ghostdev_person;" 'geo $realip_remote_addr $ghostdev_from_proxy {'; do
      grep -qF "$line" "$NGINX_SITE" || die "your nginx site has local changes and no '$line', which --auth proxy needs: merge $NGINX_SITE.ghostdev-new, or run again with --force. No service was restarted, but GHOSTDEV_AUTH=proxy is written: finish this before the next restart, or go back with --auth off"
    done
  fi
  [ "$AUTH_MODE" != password ] || grep -q 'auth_request /_ghostdev_auth' "$NGINX_SITE" \
    || warn "your nginx site has no auth_request under /tty: the TERMINAL is NOT behind the sign-in. Merge $NGINX_SITE.ghostdev-new"
fi
if [ -n "$NGINX_LINK" ] && [ "$dry" -eq 0 ]; then
  mkdir -p "$(dirname "$NGINX_LINK")"
  ln -sfn "${NGINX_SITE#"$ROOT"}" "$NGINX_LINK"
fi

# ── Start ────────────────────────────────────────────────────────────────────
if live; then
  info "Starting services"
  if ! nginx -t -q; then
    if [ "$had_site" -eq 1 ]; then cp "$STAGE/nginx.previous" "$NGINX_SITE"; else rm -f "$NGINX_SITE" "$NGINX_LINK"; fi
    die "nginx rejected the configuration; the previous site was restored (see 'nginx -t')"
  fi
  [ -n "$NGINX_LINK" ] || grep -q 'conf\.d' /etc/nginx/nginx.conf \
    || warn "/etc/nginx/nginx.conf does not include conf.d/*.conf; add that include to its http block"
  sessions_before="$(tmux_sessions)"
  protect_tmux
  if [ "$agent_limits" -eq 1 ]; then
    loginctl enable-linger "$TMUX_OWNER" \
      || warn "loginctl enable-linger $TMUX_OWNER failed: agents run without a limit of their own"
  fi
  units=(ghostdev-stats.service ttyd.service)
  [ "$telegram" -eq 0 ] || units+=(ghostdev-telegram.service)
  systemctl daemon-reload
  systemctl enable --quiet "${units[@]}" nginx.service
  # Restart so an upgrade takes effect. tmux sessions survive: both units only stop their
  # own process (KillMode=process), which daemon-reload has already applied.
  systemctl restart "${units[@]}"
  systemctl reload-or-restart nginx.service
  sleep 2
  for unit in "${units[@]}"; do
    systemctl is-active --quiet "$unit" || warn "$unit is not running: journalctl -u $unit"
  done
  curl -fsS -m 5 "http://127.0.0.1:$STATS_PORT/healthz" >/dev/null 2>&1 \
    || warn "the server does not answer on port $STATS_PORT: journalctl -u ghostdev-stats"
  # Older systemd turns the hardening options into NoNewPrivileges for non-root services.
  pid="$(systemctl show -p MainPID --value ghostdev-stats.service)"
  if grep -qs '^NoNewPrivs:[[:space:]]*1' "/proc/$pid/status"; then
    warn "ghostdev-stats runs with NoNewPrivileges, so sudo will fail in workspaces it starts: run 'systemctl edit ghostdev-stats' and set NoNewPrivileges, RestrictRealtime and LockPersonality to no"
  fi
  [ -z "$PREVIEW_PORT" ] || port_busy "$PREVIEW_INTERNAL" \
    || warn "the preview proxy is not listening on port $PREVIEW_INTERNAL: journalctl -u ghostdev-stats"
  # Last, so the warning is not scrolled away.
  check_sessions "$sessions_before" || sessions_lost=1
fi

if [ "$dry" -eq 1 ]; then
  info "Dry run: nothing was changed."
  exit 0
fi
cat <<MSG

ghostdev installed.
  URL (local):     http://$listen_addr:$GHOSTDEV_PORT
  Sessions run as: $GHOSTDEV_USER
  Settings:        /etc/ghostdev.env
  State:           $STATE_DIR
MSG
[ -z "$PREVIEW_PORT" ] || echo "  Previews:        $PREVIEW_ORIGIN (nginx port $PREVIEW_PORT)"
[ "$AUTH_MODE" != password ] || echo "  Sign-in:         on. Set or change the password: sudo -u $GHOSTDEV_USER ghostdev auth set-password"
if [ "$AUTH_MODE" = proxy ]; then
  echo "  Sign-in:         by the proxy at $SSO_PROXY, in the header $SSO_HEADER; the owner is $SSO_OWNER"
  echo "                   That proxy must send X-Ghostdev-Proxy-Secret with the value of"
  echo "                   GHOSTDEV_AUTH_PROXY_SECRET in /etc/ghostdev.env, and set both headers itself"
  echo "                   (docs/reverse-proxy.md). Until it does, nobody gets in"
fi
[ ! -d "$BACKUP_DIR" ] || echo "  Replaced files:  $BACKUP_DIR"
cat <<MSG

SECURITY: this is a remote shell. It listens on $GHOSTDEV_BIND.
  Do not expose it to the internet without authentication: put a reverse proxy with SSO in
  front. See docs/SECURITY.md and docs/reverse-proxy.md.
MSG
[ "${sessions_lost:-0}" -eq 0 ] || warn "tmux sessions were lost during this run (listed above)"
