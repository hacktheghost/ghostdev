#!/usr/bin/env bash
# ghostdev native installer and upgrader (no Docker): ttyd + nginx + the stats backend as
# systemd services. Run as root; safe to run again to upgrade.
#
#   sudo ./install/install.sh [options]
#
#   --user USER           user that owns the terminal sessions  (default: $SUDO_USER or "ghost")
#   --port PORT           nginx listen port                     (default: 7680)
#   --bind ADDR           nginx listen address                  (default: 127.0.0.1)
#   --label LABEL         node label shown in the top bar       (default: hostname)
#   --basic-auth U:P      password-protect the whole app (prefer SSO in a reverse proxy)
#   --no-basic-auth       remove that protection
#   --ttyd-version VER    ttyd release to download              (default: 1.7.7)
#   --telegram-token T    optional Telegram bridge: bot token   (docs/telegram-bridge.md)
#   --telegram-chat IDS   allowlisted chat id(s), comma-separated (required with a new token)
#   --dry-run             show what would change; writes nothing
#   --uninstall           remove services and app files; keeps settings and your dotfiles
#   --force               replace a ttyd.service that ghostdev did not create
#   --root DIR            stage files under DIR; no packages, downloads or services
#   -h, --help            this text
#
# Options given once are remembered, so an upgrade is just: sudo ./install/install.sh
# Settings:   /etc/ghostdev.env, /etc/ghostdev-telegram.env (never overwritten)
# Backups:    /var/backups/ghostdev/<timestamp>/
set -euo pipefail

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
opt_user=""; opt_port=""; opt_bind=""; opt_label=""; opt_auth=""; opt_ttyd=""
opt_token=""; opt_chat=""; no_auth=0; dry=0; uninstall=0; force=0; ROOT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --user|--port|--bind|--label|--basic-auth|--ttyd-version|--telegram-token|--telegram-chat|--root)
      if [ $# -lt 2 ] || [ -z "$2" ]; then die "$1 needs a value"; fi ;;
  esac
  case "$1" in
    --user)           opt_user="$2"; shift 2 ;;
    --port)           opt_port="$2"; shift 2 ;;
    --bind)           opt_bind="$2"; shift 2 ;;
    --label)          opt_label="$2"; shift 2 ;;
    --basic-auth)     opt_auth="$2"; shift 2 ;;
    --no-basic-auth)  no_auth=1; shift ;;
    --ttyd-version)   opt_ttyd="$2"; shift 2 ;;
    --telegram-token) opt_token="$2"; shift 2 ;;
    --telegram-chat)  opt_chat="$2"; shift 2 ;;
    --root)           ROOT="${2%/}"; shift 2 ;;
    --dry-run)        dry=1; shift ;;
    --uninstall)      uninstall=1; shift ;;
    --force)          force=1; shift ;;
    -h|--help)        usage; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

[ "$dry" -eq 1 ] || [ -n "$ROOT" ] || [ "$(id -u)" -eq 0 ] || die "run as root (sudo), or use --dry-run"

ENV_FILE="$ROOT/etc/ghostdev.env"
TG_ENV_FILE="$ROOT/etc/ghostdev-telegram.env"
CONF_DIR="$ROOT/etc/ghostdev"
CONF="$CONF_DIR/install.conf"
MANIFEST="$CONF_DIR/manifest"
UNIT_DIR="$ROOT/etc/systemd/system"
BACKUP_DIR="$ROOT/var/backups/ghostdev/$(date +%Y%m%d-%H%M%S)"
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
  local tmp="$2.ghostdev-tmp"
  install -m "$3" "$1" "$tmp"
  if [ -n "${4:-}" ] && [ -z "$ROOT" ]; then chown "$4:" "$tmp"; fi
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
# written next to it as DEST.ghostdev-new.
put_config() {
  if [ ! -e "$2" ]; then
    echo "  create $2"
    write "$1" "$2" "$3" "$4"
  elif cmp -s "$1" "$2"; then
    :
  elif [ "$6" = "$5" ] || [ "$(sha "$2")" = "$(recorded_sha "$2")" ]; then
    echo "  update $2"
    backup "$2"
    write "$1" "$2" "$3" "$4"
  else
    warn "$2 has local changes, leaving it alone (new version: $2.ghostdev-new)"
    write "$1" "$2.ghostdev-new" "$3" "$4"
    return 1
  fi
  record "$2" "$(sha "$1")"
}

is_ours() { [ -f "$1" ] && grep -qi ghostdev "$1"; }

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
  drop "$ROOT/usr/local/bin/ghostdev-ttyd"
  drop "$ROOT/opt/ghostdev-stats"
  drop "$ROOT/opt/ghostdev-telegram"
  drop "$ROOT/var/www/ghostdev"
  drop "$CONF_DIR"
  if live; then
    systemctl daemon-reload
    if nginx -t -q; then systemctl reload nginx || true; fi
  fi
  info "Kept: /etc/ghostdev.env, /etc/ghostdev-telegram.env, ~/.tmux.conf, the ghostdev block"
  echo "    in ~/.bashrc, the ttyd binary, installed packages and /var/backups/ghostdev."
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
[[ $TTYD_VERSION =~ ^[0-9][0-9A-Za-z.-]*$ ]] || die "invalid --ttyd-version: $TTYD_VERSION"
[[ $opt_label != *$'\n'* ]] || die "--label must be a single line"
[ -z "$opt_auth" ] || [[ $opt_auth == ?*:?* && $opt_auth != *[[:space:]]* ]] || die "--basic-auth must be user:password without spaces"
[ -z "$opt_auth" ] || [ "$no_auth" -eq 0 ] || die "--basic-auth and --no-basic-auth are exclusive"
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

if live; then
  # The units run `env node` with this PATH; a node from nvm would not be found.
  node_major="$(PATH="$GHOSTDEV_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
  [ -n "$node_major" ] || die "node is not installed in /usr/local/bin or /usr/bin"
  [ "$node_major" -ge 18 ] || die "Node.js 18 or newer is required (found major $node_major)"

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
    curl -fsSL "$url/SHA256SUMS" -o "$STAGE/SHA256SUMS" || die "could not download $url/SHA256SUMS"
    (cd "$STAGE" && grep " $asset\$" SHA256SUMS | sha256sum -c --quiet -) || die "checksum mismatch for $asset"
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
    echo "# ghostdev settings, read by the ttyd, stats and telegram services (see .env.example)."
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

{ echo "USER=$GHOSTDEV_USER"; echo "PORT=$GHOSTDEV_PORT"; echo "BIND=$GHOSTDEV_BIND"; echo "TTYD_VERSION=$TTYD_VERSION"; } > "$STAGE/install.conf"
if [ "$dry" -eq 0 ]; then
  mkdir -p "$CONF_DIR"
  chmod 0755 "$CONF_DIR"
  write "$STAGE/install.conf" "$CONF" 0644
fi

# ── App files (root-owned: sessions can read them, not modify them) ──────────
# copy_tree SRC DEST: everything except tests, dependencies and dotfiles.
copy_tree() {
  local f
  while IFS= read -r -d '' f; do
    put "$1/$f" "$2/$f" 0644
  done < <(cd "$1" && find . \( -name test -o -name node_modules -o -name '.?*' \) -prune -o -type f -printf '%P\0' | sort -z)
  [ "$dry" -eq 1 ] || find "$2" -type d -exec chmod 0755 {} +
}

info "App files"
copy_tree "$REPO/web" "$ROOT/var/www/ghostdev"
copy_tree "$REPO/stats" "$ROOT/opt/ghostdev-stats"
put "$REPO/config/ghostdev-ttyd" "$ROOT/usr/local/bin/ghostdev-ttyd" 0755
if [ "$dry" -eq 0 ] && [ -z "$ROOT" ]; then
  # 1.x gave these to the terminal user.
  chown -R root:root /var/www/ghostdev /opt/ghostdev-stats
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
    [ -e "$bashrc" ] || { : > "$bashrc"; [ -n "$ROOT" ] || chown "$GHOSTDEV_USER:" "$bashrc"; }
    cat "$snippet" >> "$bashrc"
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
      cat "$STAGE/bashrc" > "$bashrc"    # keeps owner and mode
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

# ── nginx ────────────────────────────────────────────────────────────────────
info "nginx site"
AUTH_DIRECTIVES=""
if [ -n "$BASIC_AUTH" ]; then
  [[ $BASIC_AUTH == ?*:?* ]] || die "GHOSTDEV_BASIC_AUTH must be user:password"
  AUTH_DIRECTIVES="auth_basic \"ghostdev\"; auth_basic_user_file /etc/ghostdev/htpasswd;"
  if [ "$dry" -eq 0 ]; then
    hash="$(printf '%s' "${BASIC_AUTH#*:}" | openssl passwd -apr1 -stdin)"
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

listen_addr="$GHOSTDEV_BIND"
[[ $listen_addr != *:* ]] || listen_addr="[$listen_addr]"
# shellcheck disable=SC2016  # envsubst takes the variable names literally
GHOSTDEV_BIND="$listen_addr" GHOSTDEV_PORT="$GHOSTDEV_PORT" GHOSTDEV_STATS_PORT="$STATS_PORT" \
  GHOSTDEV_TTYD_PORT="$TTYD_PORT" GHOSTDEV_AUTH_DIRECTIVES="$AUTH_DIRECTIVES" \
  envsubst '${GHOSTDEV_BIND} ${GHOSTDEV_PORT} ${GHOSTDEV_STATS_PORT} ${GHOSTDEV_TTYD_PORT} ${GHOSTDEV_AUTH_DIRECTIVES}' \
  < "$REPO/install/nginx-ghostdev.conf.tmpl" > "$STAGE/nginx.conf"

cur=""
[ ! -e "$NGINX_SITE" ] || cur="$(sed -E 's/^([[:space:]]*listen ).*;/\1X;/' "$NGINX_SITE" | sha256sum | cut -d' ' -f1)"
had_site=0; [ ! -e "$NGINX_SITE" ] || { had_site=1; cp "$NGINX_SITE" "$STAGE/nginx.previous"; }
if ! put_config "$STAGE/nginx.conf" "$NGINX_SITE" 0644 "" "$V1_NGINX_SHA" "$cur"; then
  # shellcheck disable=SC2016  # literal nginx variable
  grep -q 'proxy_set_header Host \$http_host' "$NGINX_SITE" || [ "$GHOSTDEV_PORT" = 80 ] || [ "$GHOSTDEV_PORT" = 443 ] \
    || warn "your nginx site must send 'proxy_set_header Host \$http_host' to /tty, or the terminal will not connect"
  [ -z "$BASIC_AUTH" ] || grep -q auth_basic "$NGINX_SITE" \
    || warn "your nginx site has no auth_basic: /api/ is NOT password protected. Merge $NGINX_SITE.ghostdev-new"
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
  units=(ghostdev-stats.service ttyd.service)
  [ "$telegram" -eq 0 ] || units+=(ghostdev-telegram.service)
  systemctl daemon-reload
  systemctl enable --quiet "${units[@]}" nginx.service
  # Restart so an upgrade takes effect; tmux sessions survive a ttyd restart.
  systemctl restart "${units[@]}"
  systemctl reload-or-restart nginx.service
  sleep 2
  for unit in "${units[@]}"; do
    systemctl is-active --quiet "$unit" || warn "$unit is not running: journalctl -u $unit"
  done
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
MSG
[ ! -d "$BACKUP_DIR" ] || echo "  Replaced files:  $BACKUP_DIR"
cat <<MSG

SECURITY: this is a remote shell. It listens on $GHOSTDEV_BIND.
  Do not expose it to the internet without authentication: put a reverse proxy with SSO in
  front. See docs/SECURITY.md and docs/reverse-proxy.md.
MSG
