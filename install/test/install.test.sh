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
# SEC-21: the API never answers with a page, so nothing it sends may run script; /tty keeps ttyd's inline page.
api_csp() { grep -qE "^ +~\^/api\(/\|\\\$\) +\"default-src 'none'; [^\"]*frame-ancestors 'self'; sandbox\";\$" "$1" && ! grep -E '^ +~\^/api' "$1" | grep -qE "script-src|unsafe-eval|allow-same-origin"; }
tty_csp() { grep -qE "^ +~\^/tty\(/\|\\\$\) +\"frame-ancestors 'self'\";\$" "$1"; }
check "the API gets a policy that runs nothing" api_csp "$site"
# The first expression that matches wins, so the page of a plugin and the pages agents publish come before the rest of the API.
page_csp() { [ "$(grep -oE '^ +~\^/api[^ ]*' "$1" | tr -d ' ' | tr '\n' ' ')" = '~^/api/plugins/page$ ~^/api/artifacts/page/ ~^/api(/|$) ' ] && grep -qE "^ +~\^/api/plugins/page\\\$ +\"frame-ancestors 'self'; sandbox allow-scripts\";\$" "$1"; }
check "the page of a plugin runs in a sandbox" page_csp "$site"
check "the terminal page keeps only the framing rule" tty_csp "$site"
same_csp() { diff <(sed -n '/^map \$uri \$ghostdev_csp/,/^}/p' "$repo/install/nginx-ghostdev.conf.tmpl") <(sed -n '/^map \$uri \$ghostdev_csp/,/^}/p' "$repo/docker/nginx.conf.tmpl"); }
check "the Docker template has the same policies" same_csp
# A location with a proxy_set_header of its own inherits none: without X-Forwarded-For a request
# from outside would look local to the server, and without Host no websocket is accepted.
says_who_asks() { awk '/^ +location /{name=$0; own=who=host=0} /proxy_set_header/{own=1} /proxy_set_header X-Forwarded-For/{who=1} /proxy_set_header Host/{host=1}
  /^    }/{if (own && !(who && host)) {print name; bad=1} own=0} END{exit bad}' "$1"; }
check "every location says who asks" says_who_asks "$site"
check "and in the Docker template" says_who_asks "$repo/docker/nginx.conf.tmpl"
peer_door() { sed -n '/location ^~ \/api\/peer\/ {/,/^    }/p' "$1" > "$tmp/peer" && grep -qx ' *auth_basic off;' "$tmp/peer" && grep -qE 'proxy_pass http://127\.0\.0\.1:[^/]+/peer/;' "$tmp/peer"; }
check "other machines reach /peer/ and nothing else" peer_door "$site"
check "and in the Docker template" peer_door "$repo/docker/nginx.conf.tmpl"
check "one server block without previews" servers 1
check "without previews the app frames only itself" grep -qF "frame-src 'self'; object-src" "$site"
check "the app origin proxies no preview" absent api/preview "$site"
check "CLI installed" test -x "$root/usr/local/bin/ghostdev"
check "plugin catalog installed" diff -r "$repo/plugins" "$root/usr/local/share/ghostdev/plugins"
check "changelog installed" cmp -s "$repo/CHANGELOG.md" "$root/usr/local/share/ghostdev/CHANGELOG.md"
check "publisher and notices installed" cmp -s "$repo/server/data/NOTICES.txt" "$root/opt/ghostdev-server/data/NOTICES.txt"
check "skill installed" cmp -s "$repo/agent-skill/ghostdev/SKILL.md" "$root/usr/local/share/ghostdev/skill/SKILL.md"
check "re-run remembers --allow and changes nothing" unchanged
units="$root/etc/systemd/system"
spared() { for u in ghostdev-stats ttyd; do sed -n '/^\[Service\]/,/^\[Install\]/p' "$units/$u.service" | grep -qx 'OOMScoreAdjust=-900' || return 1; done; }
check "the server and the terminals are the last the kernel ends" spared
check "and nginx, with one line added to its own unit" grep -qx 'OOMScoreAdjust=-500' "$units/nginx.service.d/ghostdev.conf"
check "the units are still only told to stop their own process" test "$(grep -lx 'KillMode=process' "$units"/ghostdev-stats.service "$units"/ttyd.service | wc -l)" = 2
check "--agent-limits is an option, and stages nothing" install_ --agent-limits
check "and is not remembered as a change" unchanged
check "--allow survives" grep -qx 'ALLOW=192.0.2.10' "$conf"

# The built-in sign-in: off, the site is byte for byte what the template gives without it; on,
# nginx asks the server before anything under /tty (the terminal is ttyd's, not the server's).
cp "$site" "$tmp/site.off"
check "without the sign-in nginx asks the server nothing" absent auth_request "$site"
check "--auth takes password, proxy or off only" refused --auth basic
check "sign-in on" install_ --auth password
check "the mode is written for the server" grep -qx 'GHOSTDEV_AUTH="password"' "$envf"
tty_asks() { grep -A1 -F 'location ^~ /tty {' "$site" | grep -qx ' *auth_request /_ghostdev_auth;'; }
check "the terminal asks the server first" tty_asks
auth_location() { sed -n '/location = \/_ghostdev_auth {/,/}/p' "$site" > "$tmp/authloc" && grep -qx ' *internal;' "$tmp/authloc" \
  && grep -qE '^ +proxy_pass http://127\.0\.0\.1:[0-9]+/auth/check;$' "$tmp/authloc" && grep -qF 'proxy_set_header Upgrade "";' "$tmp/authloc" \
  && grep -qF 'proxy_set_header X-Original-URI $request_uri;' "$tmp/authloc"; }
check "the question goes to the server's /auth/check, from inside only" auth_location
check "nothing else asks: the API answers for itself" test "$(grep -c 'auth_request' "$site")" = 1
check "the installer says how to set the password" grep -q 'ghostdev auth set-password' "$tmp/out"
check "re-run remembers the sign-in and changes nothing" unchanged
check "sign-in off again" install_ --auth off
check "the site is what it was before" cmp -s "$site" "$tmp/site.off"

# Sign-in by the identity proxy in front: its headers count from its address only, and no other
# client's reach the server, ttyd or a previewed program.
check "proxy sign-in needs the owner's name" refused --auth proxy --sso-proxy 192.0.2.20
check "and the address of the proxy" refused --auth proxy --sso-owner ada
check "an address that is nearly everybody is refused" refused --auth proxy --sso-owner ada --sso-proxy 0.0.0.0/0
check "a header name with a directive in it is refused" refused --auth proxy --sso-owner ada --sso-proxy 192.0.2.20 --sso-header 'X;return'
check "an address with a directive in it is refused" refused --auth proxy --sso-owner ada --sso-proxy '192.0.2.20 1;} evil {'
check "a sign-out address with a quote in it is refused" refused --auth proxy --sso-owner ada --sso-proxy 192.0.2.20 --sso-logout-url '/x"y'
check "the --sso options without the mode are refused" refused --auth password --sso-owner ada
check "nothing of a refused run was written" absent GHOSTDEV_AUTH_PROXY "$envf"
check "nor in the site" cmp -s "$site" "$tmp/site.off"
check "proxy sign-in on" install_ --auth proxy --sso-owner ada --sso-proxy 192.0.2.20,2001:db8::20 --sso-logout-url /outpost.goauthentik.io/sign_out
sso_env() { grep -qx 'GHOSTDEV_AUTH="proxy"' "$envf" && grep -qx 'GHOSTDEV_AUTH_PROXY_OWNER="ada"' "$envf" && grep -qx 'GHOSTDEV_TRUSTED_PROXIES="192.0.2.20,2001:db8::20"' "$envf" \
  && grep -qx 'GHOSTDEV_AUTH_PROXY_HEADER="X-authentik-username"' "$envf" && grep -qE '^GHOSTDEV_AUTH_PROXY_SECRET="[0-9a-f]{64}"$' "$envf"; }
check "the settings are written for the server, with a secret made here" sso_env
secret="$(sed -n 's/^GHOSTDEV_AUTH_PROXY_SECRET="\(.*\)"$/\1/p' "$envf")"
check "the secret is in the settings only: not in the site, nor on the screen" bash -c '! grep -qF "$1" "$2" "$3"' _ "$secret" "$site" "$tmp/out"
sso_geo() { sed -n '/^geo \$realip_remote_addr \$ghostdev_from_proxy {/,/^}/p' "$site" | tr -s ' \n' ' ' | grep -qF '{ default 0; 192.0.2.20 1; 2001:db8::20 1; }'; }
check "the headers count from the proxy's addresses only" sso_geo
# Every place that proxies says what becomes of both headers (a location with a line of its own inherits none).
says_who() { awk '
  /^server \{/ { inside = 1 }
  /^ *location / { name = $0; own = proxied = person = proof = 0; open = 1 }
  open && /proxy_pass/ { proxied = 1 }
  open && /proxy_set_header/ { own = 1 }
  open && /proxy_set_header X-authentik-username (\$ghostdev_person|"");/ { person = 1 }
  open && /proxy_set_header X-Ghostdev-Proxy-Secret (\$ghostdev_proof|"");/ { proof = 1 }
  inside && !open && /proxy_set_header X-authentik-username \$ghostdev_person;/ { server_person = 1 }
  inside && !open && /proxy_set_header X-Ghostdev-Proxy-Secret \$ghostdev_proof;/ { server_proof = 1 }
  open && /^    }/ { open = 0; if (proxied) { n++; if (own && !(person && proof)) { print "forgets: " name; bad = 1 } } }
  END { exit (bad || !n || !server_person || !server_proof) }' "$1"; }
check "no location passes on a header a client made up" says_who "$site"
tty_blind() { sed -n '/location ^~ \/tty {/,/^    }/p' "$site" > "$tmp/ttyloc" && grep -qF 'auth_request /_ghostdev_auth;' "$tmp/ttyloc" && grep -qF 'proxy_set_header X-authentik-username "";' "$tmp/ttyloc" && grep -qF 'proxy_set_header X-Ghostdev-Proxy-Secret "";' "$tmp/ttyloc"; }
check "the terminal asks the server, and never sees them" tty_blind
if nginx="$(command -v nginx || ls /usr/sbin/nginx 2>/dev/null)"; then
  mkdir -p "$tmp/ng"; printf 'error_log stderr;\npid %s/pid;\nevents {}\nhttp {\n  access_log off;\n  include %s;\n}\n' "$tmp/ng" "$site" > "$tmp/ng/nginx.conf"
  # -t opens what it would listen on: a socket of its own instead of a port somebody may have.
  sed -E "s|^( *listen +)[^ ;]*:8080|\1unix:$tmp/ng/sock|" "$site" > "$tmp/ng/site.conf"; sed -i "s|$site|$tmp/ng/site.conf|" "$tmp/ng/nginx.conf"
  check "a real nginx takes the site" "$nginx" -t -e "$tmp/ng/error.log" -p "$tmp/ng" -c "$tmp/ng/nginx.conf"
fi
check "the installer says what the proxy has to send, and until when nobody gets in" grep -q 'Until it does, nobody gets in' "$tmp/out"
check "re-run remembers it, keeps the secret and changes nothing" unchanged
check "the secret is the same" grep -qF "$secret" "$envf"
cp "$site" "$tmp/site.sso"
sed -i '/ghostdev_proof;$/d' "$site"; echo '# mine' >> "$site"
check "an edited site that lets clients name themselves stops the installer" bash -c '! "$@" 2> "$0" && grep -q "which --auth proxy needs" "$0"' "$tmp/err" "$repo/install/install.sh" --root "$root" --user "$user"
cp "$tmp/site.sso" "$site"; rm -f "$site.ghostdev-new"
check "another header and people who may just come in" install_ --sso-header Remote-User --sso-new-users viewer
check "are written" bash -c 'grep -qx "GHOSTDEV_AUTH_PROXY_NEW_USERS=\"viewer\"" "$1" && grep -qF "proxy_set_header Remote-User \$ghostdev_person;" "$2" && grep -qF "\$http_remote_user" "$2" && ! grep -q authentik "$2"' _ "$envf" "$site"
check "proxy sign-in off again" install_ --auth off
check "the site is what it was without it" cmp -s "$site" "$tmp/site.off"
# The image renders the same lines from the same file.
sso_docker() { local t="$repo/docker/nginx.conf.tmpl"; grep -qF 'proxy-identity.sh' "$repo/Dockerfile" && grep -qF 'proxy-identity.sh' "$repo/docker/entrypoint.sh" \
  && [ "$(grep -c 'IDENTITY_PASS}' "$t")" = "$(grep -c 'IDENTITY_PASS}' "$repo/install/nginx-ghostdev.conf.tmpl")" ] && [ "$(grep -c 'IDENTITY_NONE}' "$t")" = "$(grep -c 'IDENTITY_NONE}' "$repo/install/nginx-ghostdev.conf.tmpl")" ] \
  && grep -qF '${IDENTITY_MAPS}' "$t" && grep -qF 'IDENTITY_NONE}' "$repo/docker/nginx-preview.conf.tmpl"; }
check "in the Docker image too" sso_docker
shared_tty() { # to the line that is only "}": a template has ${...} in it
  local site; site="$(sed -n '/location = \/api\/shared\/tty {/,/^ *}$/p' "$1")"
  [[ "$site" == *'proxy_set_header Upgrade $http_upgrade;'* && "$site" == *'/shared/tty;'* ]]
}
check "the terminals of shared projects reach the server, not ttyd" shared_tty "$site"
check "in the Docker image too" shared_tty "$repo/docker/nginx.conf.tmpl"
docker_placeholders() { grep -qF 'location ^~ /tty {${TTY_AUTH}' "$repo/docker/nginx.conf.tmpl" && grep -qF '}${AUTH_LOCATION}' "$repo/docker/nginx.conf.tmpl" \
  && grep -qF 'auth_request /_ghostdev_auth;' "$repo/docker/entrypoint.sh" && grep -qF '/auth/check;' "$repo/docker/entrypoint.sh"; }
check "the Docker image wires the same question" docker_placeholders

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
check "the app may frame the preview origin, for the preview panel" grep -qF "frame-src 'self' https://p.example; object-src" "$site"
check "origin written" grep -qx 'GHOSTDEV_PREVIEW_ORIGIN="https://p.example"' "$envf"
check "public origin written" grep -qx 'GHOSTDEV_PUBLIC_ORIGIN="https://dev.example"' "$envf"
check "other settings kept" grep -qx 'MINE="kept"' "$envf"
check "re-run remembers previews and changes nothing" unchanged
check "still two server blocks" servers 2
check "--no-preview" install_ --no-preview
check "preview block gone" servers 1
check "the app frames only itself again" grep -qF "frame-src 'self'; object-src" "$site"
check "preview keys gone" absent PREVIEW_ "$envf"
check "allowlist kept" grep -q 'allow 192.0.2.10; deny all;' "$site"
check "--no-allow" install_ --no-allow
check "allowlist gone" absent 'deny all' "$site"
check "an allow list with directives is refused" refused --allow '192.0.2.1;return'
check "default state dir writes no GHOSTDEV_TMUX_SOCKET" absent 'GHOSTDEV_TMUX_SOCKET=' "$envf"

# Existing installs with a non-default GHOSTDEV_STATE_DIR keep the default tmux server on upgrade.
echo 'GHOSTDEV_STATE_DIR="/var/lib/ghostdev-custom"' >> "$envf"
check "upgrade with custom GHOSTDEV_STATE_DIR succeeds" install_
check "custom GHOSTDEV_STATE_DIR pins GHOSTDEV_TMUX_SOCKET=default" grep -qx 'GHOSTDEV_TMUX_SOCKET="default"' "$envf"
check "re-run with custom GHOSTDEV_STATE_DIR changes nothing" unchanged
sed -i 's/^GHOSTDEV_TMUX_SOCKET=.*/GHOSTDEV_TMUX_SOCKET="my-sock"/' "$envf"
check "explicit GHOSTDEV_TMUX_SOCKET is preserved" unchanged
check "explicit GHOSTDEV_TMUX_SOCKET value kept" grep -qx 'GHOSTDEV_TMUX_SOCKET="my-sock"' "$envf"
sed -i '/^GHOSTDEV_STATE_DIR=/d; /^GHOSTDEV_TMUX_SOCKET=/d' "$envf"

# SEC-01: what the terminal user plants in their home is never run with root's rights. `id`
# and `runuser` are replaced to play root without being root.
# shellcheck disable=SC1090  # the block is cut out of install.sh
source <(sed -n '/^# >>> user home/,/^# <<< user home/p' "$repo/install/install.sh")
mkdir -p "$tmp/home/.local/bin"
printf '#!/bin/sh\n: > "%s/planted-ran"\necho 99\n' "$tmp" > "$tmp/home/.local/bin/node"
chmod +x "$tmp/home/.local/bin/node"
probe() ( # ME UID USER: node_major as seen by user ME, with the home above belonging to USER
  me="$1" uid="$2"
  id() { case "$1" in -u) echo "$uid" ;; -un) echo "$me" ;; esac; }
  runuser() { shift 3; echo "as-user $*" >> "$tmp/dropped"; "$@"; }
  GHOSTDEV_USER="$3" GHOSTDEV_HOME="$tmp/home"
  rm -f "$tmp/planted-ran" "$tmp/dropped"
  node_major
)
as_root_drops() { [ "$(probe root 0 ghost)" = 99 ] && grep -q "^as-user env PATH=$tmp/home/.local/bin:" "$tmp/dropped"; }
check "root runs the user's own node only as that user" as_root_drops
other_user_skips() { [ "$(probe alice 1001 ghost)" != 99 ] && [ ! -e "$tmp/planted-ran" ] && [ ! -e "$tmp/dropped" ]; }
check "another user never runs a node from that home" other_user_skips
owner_uses_it() { [ "$(probe ghost 1000 ghost)" = 99 ] && [ ! -e "$tmp/dropped" ]; }
check "the user's own node still counts for the user" owner_uses_it
root_as_root() { [ "$(probe root 0 root)" = 99 ] && [ ! -e "$tmp/dropped" ]; }
check "root installing for root needs no change of user" root_as_root
no_direct_probe() { ! grep -nE '^[^#]*GHOSTDEV_HOME/\.local/bin[^ ]* node ' "$repo/install/install.sh"; }
check "install.sh has no node probe outside node_major" no_direct_probe

# SEC-02: root writes nothing into the user's home itself, so a link planted there is only
# ever followed with the user's rights. Here "the user" (the runuser stand-in) may be denied.
# shellcheck disable=SC1090
source <(sed -n '/^write() {/,/^}/p' "$repo/install/install.sh")
warn() { echo "warning: $*" >&2; }
die() { echo "error: $*" >&2; exit 1; }
as_root() ( # ALLOWED COMMAND...: run a function of install.sh as root for the user "ghost"
  allowed="$1"; shift
  id() { case "$1" in -u) echo 0 ;; -un) echo root ;; esac; }
  runuser() { shift 3; echo "as-user" >> "$tmp/dropped"; [ "$allowed" = yes ] && "$@"; }
  chown() { echo "chown $*" >> "$tmp/chowned"; }
  GHOSTDEV_USER=ghost GHOSTDEV_HOME="$tmp/home" ROOT="" dry=0
  rm -f "$tmp/dropped" "$tmp/chowned"
  "$@"
)
mkdir -p "$tmp/outside"
ln -s "$tmp/outside/preload" "$tmp/home/.bashrc"   # dangling: the target does not exist yet
echo block > "$tmp/block"
dangling_refused() {
  ! as_root no home_write "$tmp/home/.bashrc" append < "$tmp/block" && [ ! -e "$tmp/outside/preload" ] && [ -s "$tmp/dropped" ]
}
check "root does not create the target of a dangling ~/.bashrc link" dangling_refused
echo root-owned > "$tmp/outside/passwd"
ln -sf "$tmp/outside/passwd" "$tmp/home/.bashrc"
link_refused() {
  ! as_root no home_write "$tmp/home/.bashrc" append < "$tmp/block" && ! as_root no home_write "$tmp/home/.bashrc" rewrite < "$tmp/block" \
    && [ "$(cat "$tmp/outside/passwd")" = root-owned ]
}
check "root does not write through a ~/.bashrc link" link_refused
rm "$tmp/home/.bashrc"
appended() { as_root yes home_write "$tmp/home/.bashrc" append < "$tmp/block" && [ "$(cat "$tmp/home/.bashrc")" = block ] && [ -s "$tmp/dropped" ]; }
check "the block is appended by the user" appended
owned_write() {
  as_root yes write "$tmp/block" "$tmp/home/.tmux.conf" 0640 ghost && [ "$(cat "$tmp/home/.tmux.conf")" = block ] \
    && [ "$(stat -c %a "$tmp/home/.tmux.conf")" = 640 ] && [ -s "$tmp/dropped" ] && [ ! -e "$tmp/chowned" ] && [ ! -e "$tmp/home/.tmux.conf.ghostdev-tmp" ]
}
check "a file with an owner is written by that owner, with no chown by root" owned_write
ln -sf "$tmp/outside/passwd" "$tmp/home/.tmux.conf"
link_replaced() { as_root yes write "$tmp/block" "$tmp/home/.tmux.conf" 0644 ghost && [ ! -L "$tmp/home/.tmux.conf" ] && [ "$(cat "$tmp/outside/passwd")" = root-owned ]; }
check "a planted ~/.tmux.conf link is replaced, not followed" link_replaced
no_root_writes() { ! grep -nE '^[^#]*(chown "\$GHOSTDEV_USER:"|: > "\$bashrc")' "$repo/install/install.sh"; }
check "install.sh has no root chown or create left in the home" no_root_writes

# SEC-19: the basic auth password is stored as SHA-512 crypt, not as apr1 (MD5).
htpasswd="$root/etc/ghostdev/htpasswd"
check "basic auth on" install_ --basic-auth 'ada:correct-horse'
strong_hash() { # the line is user:$6$salt$hash, and that hash is the password's
  local line salt
  line="$(cat "$htpasswd")"
  [[ $line =~ ^ada:\$6\$([^$]+)\$[./0-9A-Za-z]{86}$ ]] || return 1
  salt="${BASH_REMATCH[1]}"
  [ "ada:$(printf '%s' 'correct-horse' | openssl passwd -6 -salt "$salt" -stdin)" = "$line" ] \
    && [ "ada:$(printf '%s' 'wrong' | openssl passwd -6 -salt "$salt" -stdin)" != "$line" ]
}
check "the password is hashed with SHA-512 crypt" strong_hash
check "the site asks for it" grep -q 'auth_basic "ghostdev"; auth_basic_user_file /etc/ghostdev/htpasswd;' "$site"
no_md5() { ! grep -nE '^[^#]*passwd -(apr1|1) ' "$repo/install/install.sh" "$repo/docker/entrypoint.sh" && grep -q 'openssl passwd -6 -stdin' "$repo/docker/entrypoint.sh"; }
check "neither the installer nor the image hashes with MD5" no_md5
check "--no-basic-auth" install_ --no-basic-auth
check "the password file is gone" test ! -e "$htpasswd"

# SEC-20: the password and the bot token can be given without an argument that shows them in
# the process list: from a file, or from a variable of the installer's own environment.
root2="$tmp/root2"
install2() { "$repo/install/install.sh" --root "$root2" --user "$user" "$@" > "$tmp/out" 2>&1; }
auth_is() { grep -qx "GHOSTDEV_BASIC_AUTH=\"$1\"" "$root2/etc/ghostdev.env" && grep -q "^${1%%:*}:\\\$6\\\$" "$root2/etc/ghostdev/htpasswd"; }
printf 'eve:from-file\r\nsecond line\n' > "$tmp/auth"
check "basic auth from a file" install2 --basic-auth-file "$tmp/auth"
check "the first line of the file is the setting, and it is hashed" auth_is eve:from-file
check "no warning about the process list" absent 'process list' "$tmp/out"
from_env() { GHOSTDEV_INSTALL_BASIC_AUTH='bob:from-env' install2 && auth_is bob:from-env && absent 'process list' "$tmp/out"; }
check "basic auth from the environment" from_env
check "a run without either keeps it" install2
check "kept" auth_is bob:from-env
by_flag() { GHOSTDEV_INSTALL_BASIC_AUTH='bob:from-env' install2 --basic-auth 'cy:from-flag' && auth_is cy:from-flag && grep -q 'warning: --basic-auth shows the secret in the process list' "$tmp/out"; }
check "the option wins over the variable, and says where it can be seen" by_flag
: > "$tmp/empty"
check "the option and its file together are refused" refused --basic-auth a:b --basic-auth-file "$tmp/auth"
check "a file that is missing is refused" refused --basic-auth-file "$tmp/none"
check "an empty file is refused" refused --basic-auth-file "$tmp/empty"
bad_env() { ! GHOSTDEV_INSTALL_BASIC_AUTH='no-colon' "$repo/install/install.sh" --root "$root2" --user "$user"; }
check "a value from the environment is validated like the option" bad_env
printf '123456:file-token\n' > "$tmp/token"
token_is() { grep -qx "GHOSTDEV_TELEGRAM_TOKEN=\"$1\"" "$root2/etc/ghostdev-telegram.env"; }
check "the bot token from a file" install2 --telegram-token-file "$tmp/token" --telegram-chat 111
check "token written" token_is 123456:file-token
tg_env() { GHOSTDEV_INSTALL_TELEGRAM_TOKEN='123456:env-token' install2 && token_is 123456:env-token && absent 'process list' "$tmp/out"; }
check "the bot token from the environment" tg_env
check "the token option and its file together are refused" refused --telegram-token 1:x --telegram-token-file "$tmp/token"

# SEC-18: the ttyd download is checked against digests kept in the repository, not against a
# list fetched from the same release.
# shellcheck disable=SC1090  # the block is cut out of install.sh
REPO="$repo" source <(sed -n '/^# >>> ttyd digest/,/^# <<< ttyd digest/p' "$repo/install/install.sh")
REPO="$repo"
default_ttyd="$(sed -n 's/^TTYD_VERSION=.* \([0-9.]*\))"$/\1/p' "$repo/install/install.sh")"
all_pinned() { for a in ttyd.x86_64 ttyd.aarch64 ttyd.armhf ttyd.arm; do [[ $(ttyd_pin "$default_ttyd" "$a") =~ ^[0-9a-f]{64}$ ]] || return 1; done; }
check "every architecture of the default ttyd version has a pinned digest" all_pinned
check "the Docker image builds the same ttyd version" grep -qx "ARG TTYD_VERSION=$default_ttyd" "$repo/Dockerfile"
REPO="$tmp/pins"; mkdir -p "$REPO/config"
echo genuine > "$tmp/ttyd.bin"; echo replaced > "$tmp/ttyd.bad"
{ echo "# comment"; echo "9.9.9 ttyd.x86_64 $(sha256sum "$tmp/ttyd.bin" | cut -d' ' -f1)"; echo "9.9.8 ttyd.x86_64 short"; } > "$REPO/config/ttyd.sha256"
check "a download equal to its pin is accepted" ttyd_matches_pin "$tmp/ttyd.bin" 9.9.9 ttyd.x86_64
replaced_refused() { ! ttyd_matches_pin "$tmp/ttyd.bad" 9.9.9 ttyd.x86_64 && ! ttyd_matches_pin "$tmp/ttyd.bin" 9.9.8 ttyd.x86_64; }
check "a replaced binary, or a pin that is no digest, is refused" replaced_refused
unpinned() { [ -z "$(ttyd_pin 9.9.9 ttyd.aarch64)" ] && [ -z "$(ttyd_pin 1.0.0 ttyd.x86_64)" ] && ! ttyd_matches_pin "$tmp/ttyd.bin" 1.0.0 ttyd.x86_64; }
check "another version or architecture has no pin" unpinned
pin_decides() { # the pinned path of install.sh and of the Dockerfile never reads the release's list
  sed -n '/ttyd_pin "\$TTYD_VERSION" "\$asset")" \]; then/,/^    else/p' "$repo/install/install.sh" | grep -q 'ttyd_matches_pin' \
    && ! sed -n '/ttyd_pin "\$TTYD_VERSION" "\$asset")" \]; then/,/^    else/p' "$repo/install/install.sh" | grep -q SHA256SUMS \
    && grep -qF 'echo "$pin  $asset" | sha256sum -c -' "$repo/Dockerfile" && grep -qx 'COPY config/ttyd.sha256 /tmp/ttyd.sha256' "$repo/Dockerfile"
}
check "a pinned version is checked against the pin alone, natively and in the image" pin_decides
REPO="$repo"

# Root reading another user's tmux (GHOSTDEV_TMUX_USER in /etc/ghostdev.env): that user's
# ~/.ghostdev is a default state directory too, and it is their sessions that are checked.
# `getent` and `runuser` are replaced; nothing here needs root or runs tmux.
(
  # shellcheck disable=SC1090  # the block is cut out of install.sh
  source <(sed -n '/^# >>> tmux owner/,/^# <<< tmux owner/p; /^# >>> session check/,/^# <<< session check/p' "$repo/install/install.sh")
  getent() { case "$2" in alice) echo "alice:x:1000:1000::/home/alice:/bin/sh" ;; odd) echo "odd:x:1001:1001::relative home:/bin/sh" ;; *) return 2 ;; esac; }
  runuser() { echo "as:$2"; }
  ROOT="" GHOSTDEV_USER=root GHOSTDEV_HOME=/root
  tmux_owner alice
  [ "$TMUX_OWNER $TMUX_OWNER_HOME" = "alice /home/alice" ] || exit 1
  default_state_dir /home/alice/.ghostdev || exit 2
  default_state_dir /root/.ghostdev || exit 3
  ! default_state_dir /var/lib/ghostdev || exit 4
  [ "$(tmux_sessions)" = "as:alice" ] || exit 5
  for name in "" root nobody-here odd '$(id)'; do
    tmux_owner "$name"
    [ "$TMUX_OWNER $TMUX_OWNER_HOME" = "root /root" ] || exit 6
  done
  ! default_state_dir /home/alice/.ghostdev || exit 7
  # A service that does not run as root never reads somebody else's tmux.
  GHOSTDEV_USER=bob GHOSTDEV_HOME=/home/bob
  tmux_owner alice
  [ "$TMUX_OWNER $TMUX_OWNER_HOME" = "bob /home/bob" ] || exit 8
  default_state_dir /home/bob/.ghostdev && ! default_state_dir /home/alice/.ghostdev || exit 9
)
check "root for another user: their home decides the default state directory and whose sessions are checked" [ "$?" -eq 0 ]

# The session check the installer runs around the service restart.
export TMUX_TMPDIR="$tmp/tmux"
unset TMUX TMUX_PANE
mkdir -p "$TMUX_TMPDIR"
info() { echo "==> $*"; }
export GHOSTDEV_USER="$user"   # read by the sourced functions
# shellcheck disable=SC1090  # the block is cut out of install.sh
source <(sed -n '/^# >>> session check/,/^# <<< session check/p' "$repo/install/install.sh")
check "no tmux server: nothing to report" check_sessions "$(tmux_sessions)"
# SEC-16: a site the user edited is kept; when it lacks X-Forwarded-For the installer says so.
cp "$site" "$tmp/site.good"
sed -i '/X-Forwarded-For/d' "$site"
warned() { install_ && grep -q "does not send 'proxy_set_header X-Forwarded-For'" "$tmp/out" && [ -e "$site.ghostdev-new" ] && ! grep -q X-Forwarded-For "$site"; }
check "an edited site without X-Forwarded-For is kept, with a warning" warned
echo '# mine' >> "$tmp/site.good"; cp "$tmp/site.good" "$site"
quiet() { install_ && ! grep -q "X-Forwarded-For" "$tmp/out"; }
check "an edited site that sends it gets no such warning" quiet
install_ --force; rm -f "$site.ghostdev-new"

# Both end on their own: "doomed" first, "kept" a few seconds later.
tmux -f /dev/null new-session -d -s kept 'sleep 8'
tmux new-session -d -s doomed 'sleep 2'
before="$(tmux_sessions)"
check "all sessions present: quiet success" check_sessions "$before"
warn() { echo "warning: $*" >&2; }
check "protecting a running tmux never fails the installer" protect_tmux
sleep 3
lost() { ! check_sessions "$before" 2> "$tmp/warn" && grep -q '  - doomed' "$tmp/warn" && absent '  - kept' "$tmp/warn"; }
check "a session that vanished is reported, and only that one" lost
sleep 6

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
