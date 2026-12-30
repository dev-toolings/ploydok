#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# The package replacement itself needs a real host: run it on a
# disposable machine with systemd.
set -Eeuo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
helper="$root/installer/docker-engine"
tested="$(sed -n 's/^engine=//p' "$helper")"

# Only the fixed action is granted, on a path that only root can write.
mkdir -p "$tmp/host/etc/sudoers.d"
bash "$helper" setup "--root=$tmp/host"
rule="$tmp/host/etc/sudoers.d/ploydok-docker"
[[ "$(<"$rule")" == '%docker ALL=(root) NOPASSWD: /usr/local/lib/ploydok/docker-engine apply' ]]
[[ "$(stat -c %a "$rule")" == 440 ]]
[[ "$(stat -c %a "$tmp/host/usr/local/lib/ploydok/docker-engine")" == 755 ]]
[[ -x "$tmp/host/usr/local/bin/ploydok" ]]
# A host without sudo still gets the command.
bash "$helper" setup "--root=$tmp/plain"
[[ -x "$tmp/plain/usr/local/bin/ploydok" && ! -e "$tmp/plain/etc" ]]

# The helper fixes PATH, so the fakes are functions.
run() {
  VERSION="$1" bash -c '
    docker() {
      case "$1" in
        version) [[ -n "$VERSION" ]] && echo "$VERSION" ;;
        ps) printf "a\nb\n" ;;
        inspect) printf "\n/job\n" ;;
      esac
    }
    sudo() { echo "ELEVATED $*"; }
    exec() { "$@"; }
    export -f docker sudo exec
    helper="$1"; shift
    source "$helper" "$@"' _ "$helper" "${@:2}" 2>&1
}
[[ "$(run "$tested" status)" == *'is up to date'* ]]
[[ "$(run 99.0.0 upgrade --yes)" == *'is up to date'* ]]
out="$(run 29.1.3 status)"
[[ "$out" == *"Docker 29.1.3 installed, $tested available"* && "$out" == *'2 running containers'* && "$out" == *'  job'* ]]
if (( EUID != 0 )); then
  [[ "$(run 29.1.3 upgrade --yes)" == *'ELEVATED /usr/local/lib/ploydok/docker-engine apply' ]]
  # Without a terminal, nothing is confirmed silently.
  if out="$(run 29.1.3 upgrade </dev/null)" && [[ "$out" == *ELEVATED* ]]; then exit 1; fi
fi
for args in 'upgrade --force' 'apply --now' 'shell' ''; do
  # shellcheck disable=SC2086
  if run 29.1.3 $args >"$tmp/out"; then echo "accepted: $args" >&2; exit 1; fi
  if grep -q ELEVATED "$tmp/out"; then exit 1; fi
done
echo 'Docker upgrade command OK'
