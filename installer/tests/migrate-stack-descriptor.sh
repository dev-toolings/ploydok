#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
MIGRATE="$ROOT/installer/migrate-stack-descriptor"

fail() { echo "migrate-stack-descriptor: $*" >&2; exit 1; }

# A descriptor rendered before Swarm tmpfs mounts were used: api already has a
# volumes list, web has none.
cat >"$TMP/legacy.yml" <<'YAML'
version: "3.8"

services:
  api:
    image: registry/ploydok-api@sha256:abc
    read_only: true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=256m
    volumes:
      - /var/lib/ploydok/logs:/var/log/ploydok
    networks:
      - ploydok

  web:
    image: registry/ploydok-web@sha256:def
    read_only: true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=64m
    environment:
      PLOYDOK_API_URL: http://api:3335

networks:
  ploydok:
YAML
chmod 0640 "$TMP/legacy.yml"

[[ "$(bash "$MIGRATE" "$TMP/legacy.yml")" == "migrated" ]] || fail "legacy descriptor not reported as migrated"
! grep -qE '^    tmpfs:' "$TMP/legacy.yml" || fail "service-level tmpfs key left behind"
[[ "$(grep -c -- '- type: tmpfs' "$TMP/legacy.yml")" == 2 ]] || fail "expected one tmpfs mount per service"
[[ "$(grep -c '^    volumes:' "$TMP/legacy.yml")" == 2 ]] || fail "each service must have exactly one volumes key"
grep -Fq "size: 268435456" "$TMP/legacy.yml" || fail "api tmpfs size not converted to bytes"
grep -Fq "size: 67108864" "$TMP/legacy.yml" || fail "web tmpfs size not converted to bytes"
grep -Fq -- "- /var/lib/ploydok/logs:/var/log/ploydok" "$TMP/legacy.yml" || fail "existing api volume dropped"
[[ "$(stat -c %a "$TMP/legacy.yml")" == 640 ]] || fail "descriptor mode not preserved"

cp "$TMP/legacy.yml" "$TMP/once.yml"
[[ -z "$(bash "$MIGRATE" "$TMP/legacy.yml")" ]] || fail "second run must be a no-op"
cmp -s "$TMP/legacy.yml" "$TMP/once.yml" || fail "second run changed the descriptor"

# The current template needs nothing. Without the cgroup mount, only the agent
# gets it, once, and nothing else changes.
template="$ROOT/installer/templates/docker-stack.yml"
grep -v 'host-cgroup' "$template" >"$TMP/cgroup.yml"
[[ "$(bash "$MIGRATE" "$TMP/cgroup.yml")" == "migrated" ]] || fail "cgroup mount not added"
diff "$template" "$TMP/cgroup.yml" | grep -vE '^([0-9]|< +# Memory of the Docker engine)' && fail "unexpected change besides the cgroup mount"
[[ "$(grep -c ':/var/lib/ploydok/host-cgroup:ro$' "$TMP/cgroup.yml")" == 1 ]] || fail "expected one cgroup mount"
[[ -z "$(bash "$MIGRATE" "$TMP/cgroup.yml")" ]] || fail "second cgroup run must be a no-op"
# Without the audit mount, only the API gets it, next to its storage folder.
grep -v ':/var/lib/ploydok/audit$' "$template" >"$TMP/audit.yml"
[[ "$(bash "$MIGRATE" "$TMP/audit.yml")" == "migrated" ]] || fail "audit mount not added"
diff "$template" "$TMP/audit.yml" || fail "unexpected change besides the audit mount"
[[ -z "$(bash "$MIGRATE" "$TMP/audit.yml")" ]] || fail "second audit run must be a no-op"

# A descriptor rendered before the restart fix: readiness probe on the API,
# `on-failure` restarts, and no tmpfs to migrate.
cat >"$TMP/restart.yml" <<'YAML'
services:
  api:
    healthcheck:
      test: ["CMD", "bun", "-e", "const r=await fetch('http://127.0.0.1:3335/health/ready');process.exit(r.ok?0:1)"]
    deploy:
      restart_policy:
        condition: on-failure
        delay: 5s
  postgres:
    deploy:
      restart_policy:
        condition: on-failure
YAML
[[ "$(bash "$MIGRATE" "$TMP/restart.yml")" == "migrated" ]] || fail "restart descriptor not reported as migrated"
! grep -q "on-failure" "$TMP/restart.yml" || fail "on-failure restart policy left behind"
[[ "$(grep -c '^        condition: any$' "$TMP/restart.yml")" == 2 ]] || fail "expected every restart policy to become any"
grep -Fq "fetch('http://127.0.0.1:3335/health')" "$TMP/restart.yml" || fail "api probe not moved to liveness"
! grep -q "health/ready" "$TMP/restart.yml" || fail "readiness probe left behind"
grep -Fq "delay: 5s" "$TMP/restart.yml" || fail "restart delay dropped"
[[ -z "$(bash "$MIGRATE" "$TMP/restart.yml")" ]] || fail "second restart run must be a no-op"

# A Caddy-only legacy descriptor must migrate even without other old constructs.
cat >"$TMP/caddy.yml" <<'YAML'
services:
  caddy:
    image: caddy@sha256:abc
    deploy:
      replicas: 1
  web:
    deploy:
      replicas: 2
YAML
[[ "$(bash "$MIGRATE" "$TMP/caddy.yml")" == "migrated" ]] || fail "Caddy descriptor not migrated"
grep -Fq 'replicas: 0' "$TMP/caddy.yml" || fail "Caddy must have zero managed tasks"
grep -Fq 'replicas: 2' "$TMP/caddy.yml" || fail "web replica count changed"
[[ -z "$(bash "$MIGRATE" "$TMP/caddy.yml")" ]] || fail "Caddy migration must be idempotent"

cat >"$TMP/ingress.yml" <<'YAML'
services:
  agent:
    deploy:
      update_config:
        order: stop-first
  caddy-admin:
    deploy:
      update_config:
        order: stop-first
      rollback_config:
        order: stop-first
  caddy:
    deploy:
      replicas: 0
      update_config:
        order: stop-first
YAML
[[ "$(bash "$MIGRATE" "$TMP/ingress.yml")" == migrated ]] || fail "old ingress orders not migrated"
[[ "$(grep -c 'order: start-first' "$TMP/ingress.yml")" == 4 ]] || fail "start-first missing"
[[ "$(grep -c 'order: stop-first' "$TMP/ingress.yml")" == 1 ]] || fail "descriptor service changed"
[[ "$(grep -c 'rollback_config:' "$TMP/ingress.yml")" == 2 ]] || fail "duplicate rollback"
[[ "$(grep -c '127.0.0.1:2019/config/' "$TMP/ingress.yml")" == 1 ]] || fail "bridge probe missing"
[[ -z "$(bash "$MIGRATE" "$TMP/ingress.yml")" ]] || fail "ingress migration must be idempotent"

cp "$ROOT/installer/templates/docker-stack.yml" "$TMP/current.yml"
sed -n '/^  buildkitd:$/,/^  [a-z-]*:$/p' "$TMP/current.yml" | grep -qx '      replicas: 0' ||
  fail "a fresh stack would schedule BuildKit before its profile is ready"
sed '/^  buildkitd:$/,/^  [a-z-]*:$/s/^      replicas: 0$/      replicas: 1/' "$TMP/current.yml" > "$TMP/worker.yml"
[[ "$(bash "$MIGRATE" "$TMP/worker.yml")" == migrated ]] || fail "legacy BuildKit task would start too early"
cmp -s "$TMP/current.yml" "$TMP/worker.yml" || fail "worker migration changed other services"
[[ -z "$(bash "$MIGRATE" "$TMP/worker.yml")" ]] || fail "worker migration must be idempotent"
[[ -z "$(bash "$MIGRATE" "$TMP/current.yml")" ]] || fail "current template must not need migration"
cmp -s "$ROOT/installer/templates/docker-stack.yml" "$TMP/current.yml" || fail "current template was rewritten"

# A host installed with monitoring, a permanent Adminer and two web tasks ends
# up with the current template. A web count set later is not touched.
awk '
  /^  postgres:$/ { print "  adminer:\n    image: registry/ploydok-adminer@sha256:abc\n    networks:\n      - ploydok\n    deploy:\n      replicas: 2\n" }
  /^networks:$/ { print "  prometheus:\n    networks:\n      - ploydok-monitoring\n    volumes:\n      - prometheus-data:/prometheus\n\n  alertmanager:\n    networks:\n      - ploydok-alerting\n" }
  /^volumes:$/ { print "  ploydok-monitoring:\n    driver: overlay\n    internal: true\n  ploydok-alerting:\n    driver: overlay\n" }
  /^  [a-z-]*:$/ { svc = $1 }
  svc == "web:" && $0 == "      replicas: 1" { $0 = "      replicas: 2" }
  { print }
  svc == "api:" && $0 == "      - ploydok" { print "      - ploydok-monitoring" }
  END { print "  prometheus-data:\n  alertmanager-data:" }
' "$TMP/current.yml" >"$TMP/monitoring.yml"
[[ "$(bash "$MIGRATE" "$TMP/monitoring.yml")" == migrated ]] || fail "retired services not migrated"
diff -B "$TMP/current.yml" "$TMP/monitoring.yml" || fail "retired services left something behind"
[[ -z "$(bash "$MIGRATE" "$TMP/monitoring.yml")" ]] || fail "retired services migration must be idempotent"

# A host installed before the agent knew its mode gets it once, in the agent
# only. An unknown mode or one already present changes nothing.
grep -v PLOYDOK_INSTALL_MODE "$TMP/current.yml" >"$TMP/mode.yml"
cp "$TMP/mode.yml" "$TMP/before-mode.yml"
[[ -z "$(bash "$MIGRATE" "$TMP/mode.yml" "")" ]] || fail "an unknown mode was written"
[[ "$(bash "$MIGRATE" "$TMP/mode.yml" coexist)" == migrated ]] || fail "installation mode not added"
[[ "$(diff "$TMP/before-mode.yml" "$TMP/mode.yml" | grep '^[<>]')" == '>       PLOYDOK_INSTALL_MODE: coexist' ]] ||
  fail "unexpected change besides the installation mode"
sed -n '/^  agent:$/,/^    volumes:$/p' "$TMP/mode.yml" | grep -q PLOYDOK_INSTALL_MODE || fail "the mode is not on the agent"
[[ -z "$(bash "$MIGRATE" "$TMP/mode.yml" takeover)" ]] || fail "a known mode was replaced"

# HTTP/3: only a public port 443 gains a UDP entry, once, and never when
# another program already listens on it.
mkdir "$TMP/bin"
printf '#!/bin/sh\nprintf "%%s" "$UDP_BUSY"\n' > "$TMP/bin/ss"
chmod +x "$TMP/bin/ss"
export PATH="$TMP/bin:$PATH" UDP_BUSY=
sed 's/\${PLOYDOK_HTTPS_PUBLISHED_PORT}/443/; s/\${PLOYDOK_HTTP3_STACK_PORT}//' "$ROOT/installer/templates/docker-stack.yml" > "$TMP/tls.yml"
cp "$TMP/tls.yml" "$TMP/before.yml"
[[ -z "$(UDP_BUSY=wireguard bash "$MIGRATE" "$TMP/tls.yml" 2>/dev/null)" ]] || fail "busy UDP port was published"
cmp -s "$TMP/before.yml" "$TMP/tls.yml" || fail "busy UDP port changed the descriptor"
[[ "$(bash "$MIGRATE" "$TMP/tls.yml")" == migrated ]] || fail "HTTP/3 port was not added"
[[ "$(diff "$TMP/before.yml" "$TMP/tls.yml" | grep '^[<>]')" == $'>       - target: 443\n>         published: 443\n>         protocol: udp\n>         mode: host' ]] ||
  fail "unexpected HTTP/3 rewrite"
[[ -z "$(bash "$MIGRATE" "$TMP/tls.yml")" ]] || fail "HTTP/3 migration must be idempotent"
sed 's/published: 443/published: 8443/' "$TMP/before.yml" > "$TMP/loopback.yml"
[[ -z "$(bash "$MIGRATE" "$TMP/loopback.yml")" ]] || fail "loopback-only port was published over UDP"

echo "migrate-stack-descriptor tests OK"

# The caller tests the function, which disables errexit inside it.
(
  eval "$(sed -n '/^migrate_stack_descriptor() {/,/^}/p' "$(dirname "${BASH_SOURCE[0]}")/../ploydok-cli")"
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  printf '  api:\n    tmpfs:\n' >"$work/stack.yml"
  echo 'exit 42' >"$work/helper"
  DRY_RUN=0 PLOYDOK_STACK_MIGRATOR="$work/helper"
  real_path() { printf '%s%s\n' "$work" "$1"; }
  if migrate_stack_descriptor "$work/stack.yml" 2>/dev/null; then
    echo 'a failed descriptor migration was accepted' >&2
    exit 1
  fi
)
echo 'Failed descriptor migration is refused'

# The upgrade reads the mode from the isolation script of the host.
(
  source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  eval "$(sed -n '/^migrate_stack_descriptor() {/,/^}/p' "$source_dir/ploydok-cli")"
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  DRY_RUN=0 PLOYDOK_STACK_MIGRATOR="$source_dir/migrate-stack-descriptor"
  real_path() { printf '%s%s\n' "$work" "$1"; }
  isolation="$(real_path /usr/local/lib/ploydok/port-isolation.sh)"
  mkdir -p "$(dirname "$isolation")"
  for mode in coexist takeover bootstrap-http; do
    grep -v PLOYDOK_INSTALL_MODE "$source_dir/templates/docker-stack.yml" >"$work/stack.yml"
    PLOYDOK_MODE="$mode" envsubst '$PLOYDOK_MODE' <"$source_dir/templates/ploydok-port-isolation.sh" >"$isolation"
    migrate_stack_descriptor "$work/stack.yml" >/dev/null
    grep -qx "      PLOYDOK_INSTALL_MODE: $mode" "$work/stack.yml" || { echo "mode $mode lost by the upgrade" >&2; exit 1; }
  done
  # Without that script the host keeps its cleanup, and the operator is told.
  rm "$isolation"
  grep -v PLOYDOK_INSTALL_MODE "$source_dir/templates/docker-stack.yml" >"$work/stack.yml"
  cp "$work/stack.yml" "$work/before.yml"
  warning="$(migrate_stack_descriptor "$work/stack.yml" 2>&1)"
  [[ "$warning" == *'unknown installation mode'* ]] && cmp -s "$work/before.yml" "$work/stack.yml" ||
    { echo 'an unknown mode must warn and change nothing' >&2; exit 1; }
)
echo 'The upgrade keeps the installation mode'
