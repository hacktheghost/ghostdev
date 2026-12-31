# shellcheck shell=bash
# The nginx half of GHOSTDEV_AUTH=proxy (docs/reverse-proxy.md), for the two places that render
# a site: install/install.sh and docker/entrypoint.sh. Sourced, never run.
#
# The user name of whoever is signed in arrives in a header, with a secret in another. nginx
# passes both on only when the identity proxy itself connected (the address of the connection,
# whatever a real_ip rule made of it) and takes them away from everybody else. The server checks
# the secret and the address again (server/lib/proxy-identity.js).

# identity_blocks HEADER ADDRESSES: sets
#   IDENTITY_MAPS  for the http level
#   IDENTITY_PASS  for every place with proxy_set_header lines that leads to the server (a
#                  location with one of its own inherits none)
#   IDENTITY_NONE  the same for what must never see them: ttyd and previewed programs
# Returns 1 with a message on stderr when a value cannot be used.
identity_blocks() {
  local header="$1" entry list=() lines="" name
  [[ $header =~ ^[A-Za-z][A-Za-z0-9-]{1,63}$ ]] || { echo "not a header name: $header" >&2; return 1; }
  read -ra list <<< "${2//,/ }"
  [ "${#list[@]}" -gt 0 ] || { echo "the address of the identity proxy is missing" >&2; return 1; }
  for entry in "${list[@]}"; do
    # Written into the site, so only what an address can hold; nginx -t and the server check the rest.
    [[ $entry =~ ^[0-9A-Fa-f.:]+(/[0-9]{1,3})?$ ]] || { echo "not an address or CIDR: $entry" >&2; return 1; }
    [[ ! $entry =~ /0*[0-7]$ && ! $entry =~ :.*/0*[12]?[0-9]$ && ! $entry =~ :.*/0*3[01]$ ]] || { echo "nearly everybody: $entry" >&2; return 1; }
    lines+="    $entry 1;"$'\n'
  done
  name="${header,,}"; name="${name//-/_}"
  # shellcheck disable=SC2016,SC2034  # literal nginx variables; used by whoever sources this
  IDENTITY_MAPS=$'\n# Sign-in by a reverse proxy (GHOSTDEV_AUTH=proxy): the user name and the secret that proves it\n# count only from the identity proxy. From any other address they are taken away.\ngeo $realip_remote_addr $ghostdev_from_proxy {\n    default 0;\n'"$lines"$'}\n# Nor on an address written so that two proxies may read it differently, or below what the\n# identity proxy may be told to leave open (docs/reverse-proxy.md): nobody is signed in there.\nmap $request_uri $ghostdev_plain_path {\n    default 1;\n    "~*^[^?]*(//|%2e|%2f|%5c|\\\\\\\\|/\\.\\.?(/|\\?|$))" 0;\n    "~*^/api/(peer|artifacts/page)/" 0;\n}\nmap $ghostdev_from_proxy$ghostdev_plain_path $ghostdev_person {\n    default "";\n    11      $http_'"$name"$';\n}\nmap $ghostdev_from_proxy$ghostdev_plain_path $ghostdev_proof {\n    default "";\n    11      $http_x_ghostdev_proxy_secret;\n}'
  # shellcheck disable=SC2016,SC2034
  IDENTITY_PASS=$'\n        proxy_set_header '"$header"$' $ghostdev_person;\n        proxy_set_header X-Ghostdev-Proxy-Secret $ghostdev_proof;'
  # shellcheck disable=SC2034
  IDENTITY_NONE=$'\n        proxy_set_header '"$header"$' "";\n        proxy_set_header X-Ghostdev-Proxy-Secret "";'
}
