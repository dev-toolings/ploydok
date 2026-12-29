#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export fixture
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
export PATH="$fixture:$PATH"
export image=ghcr.io/dev-toolings/ploydok-adminer
# The final newline is part of the digest.
printf '{"schemaVersion":2,"manifests":[{"size":42}]}\n' >"$fixture/tested"
printf '{"schemaVersion":2,"manifests":[{"size":11}]}\n' >"$fixture/old"
hash="$(sha256sum <"$fixture/tested")"
export candidate="$image@sha256:${hash%% *}"

cat >"$fixture/sleep" <<'STUB'
#!/usr/bin/env bash
echo "$1" >>"$fixture/sleeps"
STUB
cat >"$fixture/docker" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ "$1 $2" == 'buildx imagetools' ]]
if [[ "$3" == create ]]; then
  [[ "$4" == --tag && "$6" == "$candidate" ]]
  echo "${5##*:}" >>"$fixture/writes"
  [[ "$scenario" != write-failure ]]
  exit
fi
[[ "$3 $4" == 'inspect --raw' ]]
if [[ "$5" == "$candidate" ]]; then
  if [[ "$scenario" == wrong-source ]]; then cat "$fixture/old"; else cat "$fixture/tested"; fi
  exit
fi
[[ "$5" == "$image:"* ]]
echo "${5##*:}" >>"$fixture/reads"
result="$(sed -n "$(wc -l <"$fixture/reads" | tr -d ' ')p" "$fixture/responses")"
case "$result" in
  tested|old) cat "$fixture/$result" ;;
  absent) echo "ERROR: $5: not found" >&2; exit 1 ;;
  denied) echo 'ERROR: 403 Forbidden' >&2; exit 1 ;;
  network) echo 'ERROR: DNS host not found' >&2; exit 1 ;;
  invalid) echo '{}' ;;
  *) echo 'Unexpected read' >&2; exit 1 ;;
esac
STUB
chmod +x "$fixture/sleep" "$fixture/docker"

check() {
  local scenario=$1 expected=$2 writes=$3 message=$4 responses=$5 alias_tag=${6:-} code=0
  export scenario
  : >"$fixture/reads"
  : >"$fixture/writes"
  : >"$fixture/sleeps"
  printf '%s\n' "$responses" | tr ',' '\n' >"$fixture/responses"
  bash "$root/scripts/release-images/promote.sh" "$candidate" main-52562c0 "$alias_tag" >"$fixture/log" 2>&1 || code=$?
  if [[ "$code" != "$expected" || "$(paste -sd , "$fixture/writes")" != "$writes" ]] ||
     ! grep -Fq "$message" "$fixture/log"; then
    echo "$scenario: unexpected exit $code or registry operations" >&2
    cat "$fixture/log" "$fixture/reads" "$fixture/writes" >&2
    exit 1
  fi
  echo "ok $scenario"
}

tag=main-52562c0
check immediate 0 "$tag" Verified absent,tested
check delayed 0 "$tag" Verified absent,absent,tested
[[ "$(paste -sd , "$fixture/sleeps")" == 1 ]]
check never-visible 5 "$tag" 'after 5 reads' absent,absent,absent,absent,absent,absent
[[ "$(paste -sd , "$fixture/sleeps")" == 1,2,4,8 ]]
check denied-before 3 '' 'denied access' denied
check denied-after 3 "$tag" 'denied access' absent,denied
check lookup-failure 3 '' 'lookup failed' network
check malformed 3 '' 'Invalid registry manifest' invalid
check wrong-source 3 '' 'Cannot verify tested candidate' ''
check immutable-conflict 4 '' 'immutable release tag' old
check published-conflict 5 "$tag" 'digest mismatch' absent,old
check write-failure 1 "$tag" 'Check the registry' absent
check resume 0 '' 'already published' tested,tested edge
check stale-edge 0 edge 'Verified' tested,old,old,tested edge
check missing-latest 0 "$tag,latest" 'Verified' absent,tested,absent,tested latest
check invalid-alias 2 '' 'Invalid version or mutable alias' '' another-version
