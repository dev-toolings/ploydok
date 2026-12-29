#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

installer="$(cd "$(dirname "$0")/.." && pwd)"
root="$(mktemp -d)"
trap 'rm -rf -- "$root"' EXIT
export PLOYDOK_INSTALL_ROOT="$root" PLOYDOK_INSTALL_SKIP_COSIGN=1
active="$root/opt/ploydok/docker-stack.yml"
export PATH="$root/bin:$PATH" TEST_ACTIVE_STACK="$active" events="$root/events"
data="$root/var/lib/ploydok"
lib="$root/usr/local/lib/ploydok"
mkdir -p "$root/bin" "$lib" "$(dirname "$active")" "$data"/{secrets,config,storage}
ln -s "$installer/verify-release-images" "$lib/verify-release-images"
echo 'test "$1" = wait' > "$lib/stop-stack.sh"
for file in prometheus ploydok-alerts alertmanager; do
  echo '# ploydok-monitoring-schema: 1' > "$data/config/$file.yml"
done
touch "$data/secrets/metrics-token" "$data/secrets/alert-webhook-url"
printf 'PLOYDOK_RUNTIME_UID=1000\nPLOYDOK_RUNTIME_GID=1000\nPLOYDOK_PG_PASSWORD=test\nPLOYDOK_REDIS_PASSWORD=test\n' > "$data/.env"
chmod 0600 "$data/.env"
env_before="$(sha256sum "$data/.env")"
printf '#!/bin/sh\necho "${TEST_HOST:-ploydok-staging-01}"\n' > "$root/bin/hostname"
printf '#!/bin/sh\nexit 0\n' > "$root/bin/chown"
printf '#!/bin/sh\necho copy >> "$events"\nexit 1\n' > "$root/bin/cp"
printf '#!/bin/sh\nexit 0\n' > "$root/bin/sleep"
export digest="sha256:$(printf 'a%.0s' {1..64})"
export old_caddy="127.0.0.1:5000/ploydok-caddy@sha256:$(printf 'b%.0s' {1..64})"
for component in api web agent caddy adminer; do
  echo "PLOYDOK_${component^^}_IMAGE=127.0.0.1:5000/ploydok-$component@$digest" >> "$root/images"
done
cat > "$active" <<'YAML'
services:
  prometheus:
  alertmanager:
  buildkitd:
    image: buildkit-rootless@sha256:fixture
  registry:
    volumes:
      - /var/lib/ploydok/storage:/var/lib/ploydok/storage
YAML
for service in api web agent caddy caddy-admin adminer; do
  printf '  %s:\n    image: example.test/ploydok-%s:old\n' "$service" "${service%-admin}" >> "$active"
done
printf 'volumes:\n  buildkit-rootless-cache:\n' >> "$active"
chmod 0640 "$active"
original="$(sha256sum "$active")"
cat > "$root/bin/docker" <<'SH'
#!/usr/bin/env bash
set -eu
grep -q ':old$' "$TEST_ACTIVE_STACK" || { echo early-promotion >> "$events"; exit 1; }
case "$1 $2" in
  'info --format')
    if [[ "$3" == *TaskHistoryRetentionLimit* ]]; then
      echo 2
    else
      echo "${TEST_NODES:-1}"
    fi ;;
  'pull '*) echo pull >> "$events"; [[ "$FAIL" != pull-failed ]] ;;
  'image inspect') echo "${!#}" ;;
  'stack config')
    if [[ "${!#}" == - ]]; then
      cat >/dev/null
      [[ "$FAIL" != filtered-config ]]
    else
      echo validate >> "$events"
      [[ "$FAIL" != config ]]
    fi ;;
  'run --rm')
    [[ "$*" == *'--network ploydok_ploydok '*' bun run /app/packages/db/src/migrate.ts' ]]
    echo migrate >> "$events"
    [[ "$FAIL" != migrate ]] ;;
  'swarm update') echo "unexpected write to configured swarm" >&2; exit 1 ;;
  'service ps')
    [[ "${!#}" == ploydok_agent ]] || exit 0
    [[ "$*" == *'--filter desired-state=running'* && "$*" == *'--no-trunc -q'* ]]
    case "$FAIL" in
      agent-missing) exit 0 ;;
      agent-ambiguous) printf '%s\n' other-task active-task ;;
      *) echo active-task ;;
    esac ;;
  'inspect --type')
    [[ "$3" == task && "$5" == '{{.Status.ContainerStatus.ContainerID}}' && "$6" == active-task ]]
    echo current-agent ;;
  'service update')
    if [[ "${!#}" == ploydok_agent ]]; then
      [[ "$*" == *'--update-order start-first --rollback-order start-first'* ]]
      [[ "$*" == *'--detach=false'* && "$*" == *"--image 127.0.0.1:5000/ploydok-agent@$digest"* ]]
      echo agent-update >> "$events"
      [[ "$FAIL" != agent-update ]]
    fi ;;
  'stack deploy')
    [[ "$*" == *'--detach=false'* && "$*" != *--prune* && "${@: -2:1}" == - ]]
    stack="$(cat)"
    if grep -Eq 'buildkitd:|buildkit-rootless@' <<<"$stack"; then
      echo worker-redeployed >> "$events"
      exit 1
    fi
    grep -qx '  registry:' <<<"$stack"
    grep -qx '  buildkit-rootless-cache:' <<<"$stack"
    if [[ "$(grep -c ':old$' <<<"$stack")" == 6 ]]; then
      echo rollback >> "$events"
    else
      [[ "$(grep -c "@$digest" <<<"$stack")" == 6 ]]
      echo deploy >> "$events"
      [[ "$FAIL" != deploy && "$FAIL" != handoff-deploy ]]
    fi ;;
  'service inspect')
    if [[ "$*" == *Replicas* ]]; then echo 1; exit; fi
    name="${!#}"
    name="${name#ploydok_}"
    if [[ "$name" == agent && "$FAIL" != unchanged ]] && { [[ "$FAIL" == agent-rollback ]] || ! grep -qx agent-update "$events"; }; then
      echo old
      exit
    fi
    [[ "$FAIL" != mismatch || "$name" != web ]] || { echo wrong; exit; }
    echo "${TEST_REGISTRY:-127.0.0.1:5000}/ploydok-${name%-admin}@$digest" ;;
  'ps -q')
    if [[ "${!#}" == *ploydok_buildkitd && "$FAIL" == missing-worker ]]; then exit 0; fi
    if [[ "${!#}" == *ploydok_agent && "$FAIL" == agent-overlap ]]; then
      printf '%s\n' draining-agent current-agent
      exit
    fi
    echo "${!#}" ;;
  'volume inspect') echo /test/admin ;;
  'inspect --format')
    [[ "${!#}" != *$'\n'* ]] || exit 1
    if [[ "${!#}" == "${digest#sha256:}" ]]; then
      case "$3" in
        *Labels*) echo "/ploydok-caddy-handoff infra caddy-handoff ${RELAY_HEALTH:-healthy}" ;;
        *State.Running*) echo true ;;
        *Config.Image*) echo "127.0.0.1:5000/ploydok-caddy@${RELAY_IMAGE:-$digest}" ;;
        *) exit 2 ;;
      esac
      exit
    fi
    if [[ "${!#}" == ploydok-caddy && "$FAIL" == handoff-* ]] && ! grep -qx deploy "$events"; then
      if [[ "$3" == *Labels* ]]; then echo "infra caddy true"; else echo "$old_caddy"; fi
      exit
    fi
    if [[ "${!#}" == *ploydok_buildkitd ]]; then
      if [[ "$FAIL" == wrong-worker ]]; then echo wrong; else echo buildkit-rootless@sha256:fixture; fi
      exit
    fi
    if [[ "${!#}" == current-agent ]]; then
      [[ "$3" == '{{.Config.Image}} {{.State.Running}} {{.State.Health.Status}}' ]]
      echo agent-check >> "$events"
      case "$FAIL" in
        agent-wrong-image) echo 'old true healthy' ;;
        agent-unhealthy) echo "127.0.0.1:5000/ploydok-agent@$digest true unhealthy" ;;
        agent-stopped) echo "127.0.0.1:5000/ploydok-agent@$digest false healthy" ;;
        *) echo "${TEST_REGISTRY:-127.0.0.1:5000}/ploydok-agent@$digest true healthy" ;;
      esac
      exit
    fi
    case "$3" in
      *State.Running*) echo true ;;
      *Config.Image*) echo "${TEST_REGISTRY:-127.0.0.1:5000}/ploydok-caddy@$digest" ;;
      *) echo healthy ;;
    esac ;;
  'exec '*)
    case "$*" in
      *'buildctl --addr tcp://127.0.0.1:1234 debug workers'*)
        [[ "$FAIL" != offline-worker ]] || exit 1
        [[ "$FAIL" != empty-worker ]] || exit 0
        if grep -qx rollback "$events"; then
          echo worker-recovered >> "$events"
        elif [[ "$FAIL" == worker-lost ]] && grep -qx deploy "$events"; then
          exit 1
        fi
        echo worker ;;
      *pg_dump*) echo dump >> "$events"; exit 1 ;;
      *'SELECT count(*) FROM users'*) echo "${TEST_USERS:-0}" ;;
      *alertmanagers*) echo '{"activeAlertmanagers":[{}]}' ;;
      *query*) echo '{"result":[{}]}' ;;
      *health/ready*) echo ready >> "$events"; [[ "$FAIL" != health ]] || grep -qx rollback "$events" ;;
      *) exit 1 ;;
    esac ;;
  *) echo unexpected >> "$events"; exit 1 ;;
esac
SH
chmod +x "$root/bin/"*

export installer
mkdir -p "$root/var/lock"
printf '#!/bin/sh\ntest "$*" = "-n 9" && test "${FAIL}" != locked\n' > "$root/bin/flock"
chmod +x "$root/bin/flock"
cat > "$root/server-release" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$FAIL" != unlocked ]]; then exec 9>"$PLOYDOK_INSTALL_ROOT/var/lock/ploydok-upgrade.lock"; fi
if [[ "$FAIL" == wrong-lock ]]; then exec 9>"$PLOYDOK_INSTALL_ROOT/var/lock/other"; fi
if [[ "$FAIL" != missing-array ]]; then
  declare -A server_images
  for component in api web agent caddy adminer; do
    server_images[$component]="127.0.0.1:5000/ploydok-$component@$digest"
  done
  case "$FAIL" in
    missing) unset 'server_images[agent]' ;;
    altered) server_images[caddy]="$old_caddy" ;;
    external) server_images[api]="example.test/ploydok-api@$digest" ;;
  esac
fi
source "$installer/ploydok-cli" upgrade --version=0.1.0-rc.1 --image-manifest=/images --include-data-plane "$@"
SH
upgrade() { bash "$root/server-release" "$@"; }
expect_failure() {
  : > "$events"
  if upgrade "$@" > "$root/log" 2>&1; then echo "unexpected success for $FAIL"; exit 1; fi
  [[ "$(sha256sum "$active")" == "$original" && "$(sha256sum "$data/.env")" == "$env_before" ]]
  [[ ! -d "$data/backups" && -z "$(find "$(dirname "$active")" -type f ! -name docker-stack.yml)" ]]
  ! grep -Eq '^(dump|copy|early-promotion|unexpected|worker-redeployed)$' "$events" || exit 1
  if grep -qx rollback "$events"; then grep -qx worker-recovered "$events"; fi
}
# A real digest change must warm the bridge and data plane before deployment.
# On failure the relay stays until the active descriptor has been reapplied.
cat > "$lib/ingress-handoff" <<'SH'
handoff_preflight() {
  [[ "$*" == "ploydok-caddy /test/admin 80 443" ]] || return 1
  echo preflight >> "$events"
  [[ "$FAIL" != handoff-unsupported ]]
}
handoff_bridge() { echo bridge >> "$events"; }
handoff_start() {
  [[ "$*" == "127.0.0.1:5000/ploydok-caddy@$digest ploydok-caddy /test/admin 80 443" ]]
  handoff_dir=/test/admin/handoff
  echo warm >> "$events"
  [[ "$FAIL" != handoff-start ]]
}
handoff_wait() {
  [[ "$1" == handoff_rollout_ready ]]
  if [[ "$FAIL" == handoff-drain ]]; then
    echo "${digest#sha256:}"
  fi
  echo primary >> "$events"
}
handoff_finish() {
  if [[ "$1" == "$old_caddy" ]]; then echo retired-old >> "$events"
  elif [[ "$1" == "127.0.0.1:5000/ploydok-caddy@$digest" ]]; then echo retired-new >> "$events"
  else return 1; fi
  handoff_dir=
}
SH

# server-upgrade.sh reuses this isolated engine, stack and handoff.
[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0

export FAIL=guards PLOYDOK_INSTALL_SKIP_COSIGN=0
sed 's/127.0.0.1:5000/example.test/g' "$root/images" > "$root/external"
for FAIL in config filtered-config missing-worker wrong-worker offline-worker empty-worker migrate agent-update agent-rollback agent-missing agent-ambiguous agent-wrong-image agent-unhealthy agent-stopped deploy health mismatch worker-lost; do
  expect_failure
  case "$FAIL" in
    config|filtered-config|*-worker) grep -qx validate "$events"; ! grep -qx migrate "$events" || exit 1 ;;
    migrate) grep -qx migrate "$events"; ! grep -Eq 'deploy|rollback' "$events" || exit 1 ;;
    agent-*)
      grep -qx agent-update "$events"
      ! grep -qx deploy "$events" || exit 1
      [[ "$(grep -cx rollback "$events")" == 1 ]]
      grep -qx ready "$events" ;;
    *) [[ "$(grep -cx rollback "$events")" == 1 ]]; grep -qx ready "$events" ;;
  esac
done
FAIL=handoff-start expect_failure
grep -qx warm "$events"
! grep -qx deploy "$events" || exit 1
[[ "$(grep -E '^(rollback|retired-old|ready)$' "$events" | xargs)" == 'rollback retired-old ready' ]]
FAIL=handoff-deploy expect_failure
[[ "$(grep -E '^(bridge|warm|deploy|rollback|retired-old|ready)$' "$events" | xargs)" == 'bridge warm deploy rollback retired-old ready' ]]
RELAY_HEALTH=unhealthy FAIL=handoff-drain expect_failure
grep -qx rollback "$events"
RELAY_IMAGE="sha256:$(printf 'c%.0s' {1..64})" FAIL=handoff-drain expect_failure
grep -qx rollback "$events"
: > "$events"
PLOYDOK_INSTALL_SKIP_COSIGN=1 PLOYDOK_INSTALL_DRY_RUN=1 bash "$installer/ploydok-cli" upgrade --version=fixture \
  --image-manifest=/images > "$root/standard" 2>&1
grep -q 'dry-run: cp ' "$root/standard"
grep -q 'pg_dump' "$root/standard"
grep -q 'stack deploy .*--prune' "$root/standard"
! grep -q -- '--detach=false' "$root/standard" || exit 1
rmdir "$data/backups"
FAIL=unchanged upgrade
[[ "$(tail -5 "$events" | xargs)" == 'validate migrate agent-check deploy ready' ]]
! grep -qx agent-update "$events" || exit 1
sed -i "s/@$digest/:old/" "$active"
: > "$events"
FAIL=agent-overlap upgrade
[[ "$(tail -6 "$events" | xargs)" == 'validate migrate agent-update agent-check deploy ready' ]]
sed -i "s/@$digest/:old/" "$active"
: > "$events"
FAIL=handoff-success upgrade
grep -qx '    image: buildkit-rootless@sha256:fixture' "$active"
[[ "$(grep -c "@$digest" "$active")" == 6 && "$(stat -c '%a' "$active")" == 640 ]]
[[ "$(sha256sum "$data/.env")" == "$env_before" && ! -d "$data/backups" ]]
[[ "$(tail -12 "$events" | xargs)" == 'validate migrate agent-update agent-check bridge warm deploy primary ready primary retired-new ready' ]]
sed -i "s/@$digest/:old/" "$active"
: > "$events"
FAIL=handoff-drain upgrade
[[ "$(tail -4 "$events" | xargs)" == 'ready primary retired-new ready' ]]
echo "Server rollout and recovery tests OK"

# A signed, newly installed CI host must exercise the same rollout and
# recovery checks without taking a snapshot or opting out of signatures.
export TEST_REGISTRY=ghcr.io/dev-toolings PLOYDOK_RELEASE_GATE=1
export PLOYDOK_INSTALL_SKIP_COSIGN=0 FAIL=unchanged
version="candidate-$(printf 'a%.0s' {1..40})"
sed "s|127.0.0.1:5000|$TEST_REGISTRY|g" "$root/images" > "$root/signed"
sed -i "s/@$digest/:old/" "$active"
cat > "$root/bin/cosign" <<'SH'
#!/usr/bin/env bash
[[ "$1" == verify && "${!#}" == ghcr.io/dev-toolings/ploydok-*@sha256:* ]] || exit 1
echo signed >> "$events"
[[ "$FAIL" != bad-signature ]]
SH
chmod +x "$root/bin/cosign"
signed_upgrade() {
  bash "$installer/ploydok-cli" upgrade --version="$version" \
    --include-data-plane --image-manifest=/signed "$@" > "$root/log" 2>&1
}
: > "$events"
if signed_upgrade; then exit 1; fi
[[ ! -s "$events" ]]
mkdir -p "$root/run"
echo "$version" > "$root/run/ploydok-release-candidate"
if TEST_USERS=1 signed_upgrade || PLOYDOK_INSTALL_SKIP_COSIGN=1 signed_upgrade ||
  signed_upgrade --skip-migrations || signed_upgrade --image-manifest=/external; then exit 1; fi
[[ ! -s "$events" ]]
if FAIL=pull-failed signed_upgrade; then exit 1; fi
[[ "$(cat "$events")" == pull ]]
: > "$events"
if FAIL=bad-signature signed_upgrade; then exit 1; fi
grep -qx signed "$events"
! grep -Eq '^(migrate|deploy|copy|dump)$' "$events" || exit 1
: > "$events"
signed_upgrade
[[ "$(grep -c '^signed$' "$events")" == 5 && ! -d "$data/backups" ]]
[[ "$(tail -5 "$events" | xargs)" == 'validate migrate agent-check deploy ready' ]]
echo "Signed disposable upgrade tests OK"
