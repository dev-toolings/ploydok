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
mkdir -p "$root/bin" "$lib" "$(dirname "$active")" "$data"/{secrets,config,storage,backups}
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
for component in api web agent caddy; do
  echo "PLOYDOK_${component^^}_IMAGE=127.0.0.1:5000/ploydok-$component@$digest" >> "$root/images"
done
cat > "$active" <<'YAML'
services:
  prometheus:
  alertmanager:
  buildkitd:
    image: buildkit-rootless@sha256:fixture
  registry:
YAML
for service in api web agent caddy caddy-admin adminer; do
  printf '  %s:\n    image: example.test/ploydok-%s:old\n' "$service" "${service%-admin}" >> "$active"
  if [[ "$service" == api ]]; then
    printf '    volumes:\n      - %s:%s\n' /var/lib/ploydok/storage{,} >> "$active"
  fi
  if [[ "$service" == caddy ]]; then
    # Ports of a coexist or bootstrap-http installation.
    cat >> "$active" <<'YAML'
    ports:
      - target: 80
        published: 8080
        protocol: tcp
        mode: host
      - target: 443
        published: 8443
        protocol: tcp
        mode: host
YAML
  fi
done
printf 'volumes:\n  buildkit-rootless-cache:\n' >> "$active"
chmod 0640 "$active"
original="$(sha256sum "$active")"
cat > "$root/bin/docker" <<'SH'
#!/usr/bin/env bash
set -eu
# Only a promoted stack may lose the services of older releases.
case "$1 $2" in
  'service ls'|'network inspect'|'volume inspect')
    if [[ "${!#}" != *caddy-admin-socket ]]; then
      grep -q ':old$' "$TEST_ACTIVE_STACK" && { echo early-removal >> "$events"; exit 1; }
      echo id; exit
    fi ;;
  'service rm'|'network rm'|'volume rm') echo "$3" >> "$events.removed"; exit ;;
esac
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
      [[ "$(grep -c "@$digest" <<<"$stack")" == 5 ]]
      if grep -Eq 'adminer|prometheus|alertmanager' <<<"$stack"; then exit 1; fi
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
      *pg_dump*)
        echo dump >> "$events"
        [[ "$FAIL" != dump-failed ]] || { echo partial; exit 1; }
        [[ "$FAIL" == dump-empty ]] || echo 'CREATE TABLE users();' ;;
      *'SELECT count(*) FROM users'*) echo "${TEST_USERS:-0}" ;;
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
  for component in api web agent caddy; do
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
  rm -f "$events.removed"
  if upgrade "$@" > "$root/log" 2>&1; then echo "unexpected success for $FAIL"; exit 1; fi
  [[ "$(sha256sum "$active")" == "$original" && "$(sha256sum "$data/.env")" == "$env_before" ]]
  [[ -z "$(find "$(dirname "$active")" "$data/backups" -type f ! -name docker-stack.yml ! -name 'pre-upgrade-*.sql')" ]]
  ! grep -Eq '^(copy|early-promotion|early-removal|unexpected|worker-redeployed)$' "$events" || exit 1
  [[ ! -e "$events.removed" ]]
  if grep -qx rollback "$events"; then grep -qx worker-recovered "$events"; fi
}
# A real digest change must warm the bridge and data plane before deployment.
# On failure the relay stays until the active descriptor has been reapplied.
cat > "$lib/ingress-handoff" <<'SH'
handoff_preflight() {
  [[ "$*" == "ploydok-caddy /test/admin 8080 8443" ]] || return 1
  echo preflight >> "$events"
  [[ "$FAIL" != handoff-unsupported ]]
}
handoff_bridge() { echo bridge >> "$events"; }
handoff_start() {
  [[ "$*" == "127.0.0.1:5000/ploydok-caddy@$digest ploydok-caddy /test/admin 8080 8443" ]]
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
rm -f "$data"/backups/*.sql
for FAIL in dump-failed dump-empty; do
  expect_failure
  grep -qx dump "$events"
  ! grep -Eq '^(migrate|agent-update|deploy|rollback)$' "$events" || exit 1
  [[ -z "$(ls -A "$data/backups")" ]]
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
# A successful snapshot is private and only the newest five are kept.
rm -f "$data"/backups/*.sql
for day in 1 2 3 4 5 6; do touch -d "2026-01-0$day" "$data/backups/pre-upgrade-old$day.sql"; done
: > "$events"
FAIL=unchanged upgrade
[[ "$(grep -E '^(dump|migrate)$' "$events" | xargs)" == 'dump migrate' ]]
[[ "$(ls "$data/backups" | wc -l)" == 5 && ! -e "$data/backups/pre-upgrade-old2.sql" && -e "$data/backups/pre-upgrade-old3.sql" ]]
[[ "$(stat -c %a "$data"/backups/pre-upgrade-0.1.0-rc.1-*.sql)" == 600 ]]
grep -q 'CREATE TABLE' "$data"/backups/pre-upgrade-0.1.0-rc.1-*.sql
# A host installed before the audit mount gets its folder before the rollout.
[[ "$(stat -c %a "$data/audit")" == 750 ]]
grep -Fxq '      - /var/lib/ploydok/audit:/var/lib/ploydok/audit' "$active"
rm -f "$data"/backups/*.sql
PLOYDOK_SKIP_DB_SNAPSHOT=1 FAIL=unchanged bash -c 'sed -i "s/@$digest/:old/" "$TEST_ACTIVE_STACK"; : > "$events"; bash "$1"' _ "$root/server-release"
! grep -qx dump "$events" && [[ -z "$(ls -A "$data/backups")" ]] || exit 1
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
[[ "$(grep -c "@$digest" "$active")" == 5 && "$(stat -c '%a' "$active")" == 640 ]]
[[ "$(sha256sum "$data/.env")" == "$env_before" ]]
[[ "$(tail -12 "$events" | xargs)" == 'validate migrate agent-update agent-check bridge warm deploy primary ready primary retired-new ready' ]]
sed -i "s/@$digest/:old/" "$active"
: > "$events"
FAIL=handoff-drain upgrade
[[ "$(tail -4 "$events" | xargs)" == 'ready primary retired-new ready' ]]
echo "Server rollout and recovery tests OK"

# A signed, newly installed CI host must exercise the same rollout and
# recovery checks, snapshot included, without opting out of signatures.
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
[[ "$(grep -c '^signed$' "$events")" == 4 && "$(grep -c '^dump$' "$events")" == 1 ]]
[[ "$(tail -5 "$events" | xargs)" == 'validate migrate agent-check deploy ready' ]]
echo "Signed disposable upgrade tests OK"

# A direct upgrade redeploys the whole stack, worker included, at zero
# replicas. Only an agent updated beforehand starts the worker again.
unset PLOYDOK_RELEASE_GATE TEST_REGISTRY
export PLOYDOK_INSTALL_SKIP_COSIGN=1
rm "$root/bin/cp"
sed -i -e "s/@$digest/:old/" -e '/buildkit-rootless@/a\    deploy:\n      replicas: 1' "$active"
original="$(sha256sum "$active")"
cat > "$root/bin/docker" <<'SH'
#!/usr/bin/env bash
set -eu
state="$PLOYDOK_INSTALL_ROOT/state"
new_agent="127.0.0.1:5000/ploydok-agent@$digest"
case "$1 $2" in
  'info --format') echo 2 ;;
  'pull '*) ;;
  'image inspect') echo "${!#}" ;;
  'run --rm') echo migrate >> "$events" ;;
  'service update')
    if [[ "${!#}" == ploydok_agent ]]; then
      echo agent-update >> "$events"
      [[ "$FAIL" != agent ]] || exit 1
      echo "$new_agent" > "$state/agent"
    fi ;;
  'service inspect') if [[ "$*" == *Replicas* ]]; then echo 1; else cat "$state/agent"; fi ;;
  'service ps') echo task ;;
  'inspect --type') echo current-agent ;;
  'inspect --format')
    case "${!#}" in
      current-agent) echo "$(<"$state/agent") true healthy" ;;
      *buildkitd) echo buildkit-rootless@sha256:fixture ;;
      *) echo healthy ;;
    esac ;;
  'stack deploy')
    [[ "$*" == *' --prune -c '* ]]
    file="${@: -2:1}"
    replicas="$(sed -n '/^  buildkitd:/,/replicas:/s/^      replicas: //p' "$file")"
    if [[ "$replicas" == 0 && "$FAIL" != worker && "$(<"$state/agent")" == "$new_agent" ]]; then replicas=1; fi
    echo "$replicas" > "$state/worker"
    awk '/image: .*ploydok-agent/ { print $2 }' "$file" > "$state/agent"
    if grep -q 'ploydok-api:old$' "$file"; then echo restore >> "$events"; else echo deploy >> "$events"; fi ;;
  'ps -q') if [[ "${!#}" != *buildkitd || "$(<"$state/worker")" == 1 ]]; then echo "${!#}"; fi ;;
  'exec '*)
    case "$*" in
      *buildctl*) echo worker ;;
      *pg_dump*) echo dump >> "$events"; echo sql ;;
      *health/ready*) ;;
      *) exit 1 ;;
    esac ;;
  'service ls') echo id ;;
  'service rm'|'network rm'|'volume rm') echo "removed $3" >> "$state/removed" ;;
  'network inspect'|'volume inspect') ;;
  *) echo "unexpected docker call: $*" >&2; exit 1 ;;
esac
SH
direct_upgrade() {
  mkdir -p "$root/state"
  echo old > "$root/state/agent"
  echo 1 > "$root/state/worker"
  : > "$events"
  bash "$installer/ploydok-cli" upgrade --version=fixture --image-manifest=/images --include-data-plane > "$root/log" 2>&1
}
for FAIL in agent worker; do
  if direct_upgrade; then echo "unexpected success for $FAIL"; exit 1; fi
  [[ "$(sha256sum "$active")" == "$original" && "$(<"$root/state/worker")" == 1 ]]
  [[ "$(tail -1 "$events")" == restore ]]
done
grep -q 'BuildKit did not recover; restoring previous stack descriptor' "$root/log"
FAIL=none direct_upgrade
[[ "$(xargs < "$events")" == 'dump migrate agent-update deploy' && "$(<"$root/state/worker")" == 1 ]]
grep -A3 '^  buildkitd:' "$active" | grep -qx '      replicas: 0'
[[ "$(grep -c '^removed ' "$root/state/removed")" == 7 ]]
echo "Direct upgrade BuildKit tests OK"
