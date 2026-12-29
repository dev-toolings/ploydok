#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
set -eu

probe="$(dirname "$0")/../src/http_probe_shell.sh"
clients=$(mktemp -d)
trap 'rm -rf "$clients"' EXIT

# Slim Bun images also expose the Bun binary as node. Only the name differs.
cat > "$clients/bun" <<'STUB'
#!/bin/sh
printf '%s\n' "${0##*/}" >> "$TRACE"
[ "$1" = -e ] && [ "$3" = http://127.0.0.1:8080/health ] || exit 1
[ "${0##*/}" = "$WORKING" ]
STUB
chmod +x "$clients/bun"
ln -s bun "$clients/node"

check_probe() {
  : > "$clients/calls"
  status=0
  PATH="$clients" TRACE="$clients/calls" WORKING="$1" /bin/sh "$probe" 8080 /health \
    2>"$clients/error" || status=$?
  actual=$(paste -sd, "$clients/calls")
  if [ "$status" != "$2" ] || [ "$actual" != "$3" ]; then
    printf 'Working client %s: expected %s (%s), got %s (%s)\n' "$1" "$2" "$3" "$status" "$actual" >&2
    exit 1
  fi
}

check_probe node 0 node
check_probe bun 0 node,bun
check_probe neither 1 node,bun
grep -q '^healthcheck failed:' "$clients/error"
