#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/install" "$TMP/data"
touch "$TMP/install/docker-compose.yml" "$TMP/data/.env"

digest="sha256:$(printf 'b%.0s' {1..64})"
manifest="$TMP/release-images.env"
cat >"$manifest" <<EOF
PLOYDOK_API_IMAGE=ghcr.io/dev-toolings/ploydok-api@$digest
PLOYDOK_WEB_IMAGE=ghcr.io/dev-toolings/ploydok-web@$digest
PLOYDOK_AGENT_IMAGE=ghcr.io/dev-toolings/ploydok-agent@$digest
PLOYDOK_ADMINER_IMAGE=ghcr.io/dev-toolings/ploydok-adminer@$digest
PLOYDOK_CADDY_IMAGE=ghcr.io/dev-toolings/ploydok-caddy@$digest
EOF

cat >"$TMP/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$1" == "compose" ]]; then
  service="${@: -1}"
  printf 'container-%s\n' "$service"
elif [[ "$1" == "inspect" ]]; then
  service="${@: -1}"
  if [[ "$3" == '{{.State.Running}}' ]]; then
    printf '%s\n' "${FAKE_RELEASE_RUNNING:-true}"
    exit 0
  fi
  service="${service#container-}"
  service="${service#ploydok-}"
  key="PLOYDOK_${service^^}_IMAGE"
  value="$(awk -F= -v key="$key" '$1 == key { print $2 }' "$FAKE_RELEASE_MANIFEST")"
  [[ "${FAKE_RELEASE_MISMATCH:-}" != "$service" ]] || value="${value%sha256:*}sha256:$(printf 'c%.0s' {1..64})"
  printf '%s\n' "$value"
elif [[ "$1" == "service" && "$2" == "inspect" ]]; then
  service="${@: -1}"
  service="${service#ploydok_}"
  key="PLOYDOK_${service^^}_IMAGE"
  awk -F= -v key="$key" '$1 == key { print $2 }' "$FAKE_RELEASE_MANIFEST"
else
  echo "unexpected docker invocation: $*" >&2
  exit 2
fi
EOF
chmod +x "$TMP/bin/docker"

PATH="$TMP/bin:$PATH" FAKE_RELEASE_MANIFEST="$manifest" \
  bash "$ROOT/installer/verify-release-images" "$manifest" "$TMP/install" "$TMP/data" >/dev/null

if PATH="$TMP/bin:$PATH" FAKE_RELEASE_MANIFEST="$manifest" FAKE_RELEASE_MISMATCH=caddy \
  bash "$ROOT/installer/verify-release-images" "$manifest" "$TMP/install" "$TMP/data" >/dev/null 2>&1; then
  echo "release verifier accepted a mismatched active digest" >&2
  exit 1
fi

rm "$TMP/install/docker-compose.yml"
touch "$TMP/install/docker-stack.yml"
PATH="$TMP/bin:$PATH" FAKE_RELEASE_MANIFEST="$manifest" \
  bash "$ROOT/installer/verify-release-images" "$manifest" "$TMP/install" "$TMP/data" >/dev/null

if PATH="$TMP/bin:$PATH" FAKE_RELEASE_MANIFEST="$manifest" FAKE_RELEASE_MISMATCH=caddy \
  bash "$ROOT/installer/verify-release-images" "$manifest" "$TMP/install" "$TMP/data" >/dev/null 2>&1; then
  echo "release verifier accepted a stale standalone Caddy image" >&2; exit 1
fi
if PATH="$TMP/bin:$PATH" FAKE_RELEASE_MANIFEST="$manifest" FAKE_RELEASE_RUNNING=false \
  bash "$ROOT/installer/verify-release-images" "$manifest" "$TMP/install" "$TMP/data" >/dev/null 2>&1; then
  echo "release verifier accepted a stopped standalone Caddy" >&2; exit 1
fi

workflow="$ROOT/.github/workflows/release-images.yml"
grep -q 'group: release-images-promotion' "$workflow" || {
  echo "release promotion must be serialized across SHAs and versions" >&2
  exit 1
}
# DinD exports only the runner platform. Its index must not replace the
# multi-platform Caddy index used on the next release.
integration="$ROOT/.github/workflows/ci-integration.yml"
if ! grep -Fq 'cache-to: type=gha,mode=max,scope=ci-ploydok-caddy' "$integration" ||
   grep -Eq 'cache-to:.*scope=ploydok-caddy(,|$)' "$integration"; then
  echo "DinD must write its own Caddy cache, separate from release images" >&2
  exit 1
fi
# The root has no Playwright dependency. A transient CLI installs browser
# revisions that the test suite locked in apps/web cannot launch.
if ! grep -B1 -F 'bunx --no-install playwright install --with-deps' "$workflow" | grep -Fq 'cd apps/web' ||
   grep -Fq 'bunx playwright ' "$workflow"; then
  echo "release browsers and tests must use the installed web Playwright CLI" >&2
  exit 1
fi
if grep -n '\${{ inputs\.version }}' "$workflow" | grep -q 'run:'; then
  echo "workflow input must not be interpolated directly into shell source" >&2
  exit 1
fi

# Exercise the installer's signature path without pulling real images.
source <(sed -n '/^verify_or_pull_images() {$/,/^}$/p' "$ROOT/installer/install.sh")
run() { "$@"; }
die() { echo "$1" >&2; exit "${2:-1}"; }
warn() { echo "$*" >&2; }

# Writing the history limit immediately after init can collide with Swarm's
# own first manager update. Existing managers need a write only on drift.
(
  source <(sed -n '/^ensure_swarm() {$/,/^}$/p' "$ROOT/installer/install.sh")
  log() { :; }
  hostname() { echo 192.0.2.1; }
  docker() {
    case "$*" in
      "info --format "*LocalNodeState*) echo "$node_state" ;;
      "info --format "*TaskHistoryRetentionLimit*) echo "$history_limit" ;;
      "node ls "*) echo one ;;
      "swarm init "*) echo "$*" >>"$TMP/swarm-calls"; echo join-output ;;
      "swarm update "*)
        if [[ "$history_limit" == 2 ]]; then
          echo "update out of sequence" >&2
          return 1
        fi
        echo "$*" >>"$TMP/swarm-calls" ;;
      *) return 2 ;;
    esac
  }
  RUNTIME=swarm DRY_RUN=0 node_state=inactive history_limit=2
  ensure_swarm >"$TMP/init-output"
  [[ ! -s "$TMP/init-output" ]]
  grep -q '^swarm init .*--task-history-limit 2' "$TMP/swarm-calls"
  node_state=active
  ensure_swarm
  history_limit=5
  ensure_swarm
  [[ "$(grep -cx 'swarm update --task-history-limit 2' "$TMP/swarm-calls")" == 1 ]]
)

cat >"$TMP/bin/docker" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$1" == "pull" ]]; then
  exit 0
elif [[ "$1" == "image" && "$2" == "inspect" ]]; then
  image="${@: -1}"
  printf '%s@sha256:%s\n' "${image%:*}" "$(printf 'b%.0s' {1..64})"
else
  echo "unexpected docker call: $*" >&2
  exit 2
fi
SH
cat >"$TMP/bin/cosign" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >>"$FAKE_COSIGN_LOG"
SH
chmod +x "$TMP/bin/docker" "$TMP/bin/cosign"
export FAKE_COSIGN_LOG="$TMP/cosign.log"
DRY_RUN=0
PLOYDOK_INSTALL_SKIP_COSIGN=0
VERSION=test
IMAGE_REGISTRY=ghcr.io/dev-toolings
for identity in '' '^https://github\.com/example/fork/\.github/workflows/release-images\.yml@.*$'; do
  export PLOYDOK_COSIGN_IDENTITY_REGEXP="$identity"
  : >"$FAKE_COSIGN_LOG"
  PATH="$TMP/bin:$PATH" verify_or_pull_images
  expected_identity="${identity:-^https://github\.com/dev-toolings/ploydok/\.github/workflows/release-images\.yml@.*$}"
  [[ "$(grep -Fc -- "--certificate-identity-regexp $expected_identity" "$FAKE_COSIGN_LOG")" -eq 5 ]]
  [[ "$PLOYDOK_API_IMAGE" == "ghcr.io/dev-toolings/ploydok-api@$digest" ]]
done

# Swarm can start removing a container between the cleanup inventory and rm.
# In that case the next volume removal must still happen, but a surviving
# container must fail the gate. Use only a disposable mock engine here.
mock="$TMP/cleanup"
mkdir -p "$mock/ploydok-gate"
printf 'isolated\n' >"$mock/ploydok-gate/engine"
touch "$mock/ploydok-gate/base-images" "$mock/ploydok-gate/base-networks"
for cmd in sudo sleep; do
  printf '#!/bin/sh\nexit 0\n' >"$mock/$cmd"
done
cat >"$mock/docker" <<'EOF'
#!/usr/bin/env bash
set -eu
case "$*" in
  "info --format {{.ID}}") echo isolated ;;
  "info --format {{.Swarm.LocalNodeState}}") echo inactive ;;
  "ps -aq"*)
    if [[ -f "$RUNNER_TEMP/container" ]]; then
      echo abc123
      if [[ -e "$RUNNER_TEMP/removing" && "$KEEP_CONTAINER" == no ]]; then
        rm "$RUNNER_TEMP/container"
      fi
    fi ;;
  "rm -fv abc123")
    touch "$RUNNER_TEMP/removing"
    echo "Error response from daemon: removal of container abc123 is already in progress" >&2
    exit 1 ;;
  "volume ls -q") if [[ -f "$RUNNER_TEMP/volume" ]]; then echo work; fi ;;
  "volume rm work") test ! -f "$RUNNER_TEMP/container" && rm "$RUNNER_TEMP/volume" ;;
  "network ls "*|"image ls "*|"system df") ;;
  *) exit 2 ;;
esac
EOF
chmod +x "$mock/docker" "$mock/sudo" "$mock/sleep"
cleanup_fixture() {
  touch "$mock/container" "$mock/volume"
  PATH="$mock:$PATH" RUNNER_TEMP="$mock" KEEP_CONTAINER="$1" \
    GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted RUNNER_OS=Linux \
    PLOYDOK_E2E_HOSTED=true E2E_EXPECTED_PLATFORM_VERSION="candidate-$(printf 'a%.0s' {1..40})" \
    E2E_WEB_URL=http://localhost:8080 E2E_API_URL=http://localhost:8080/api \
    E2E_FRESH_WEB_URL=http://localhost:8081 bash "$ROOT/scripts/release-fixture/hosted.sh" cleanup
}
cleanup_fixture no >"$mock/result"
grep -q 'No remaining test containers' "$mock/result"
[[ ! -e "$mock/volume" ]]
if cleanup_fixture yes >/dev/null 2>&1; then
  echo "cleanup must fail if a container survives" >&2
  exit 1
fi

echo "release image manifest tests OK"
