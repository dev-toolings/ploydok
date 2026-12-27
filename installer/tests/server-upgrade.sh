#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

# shellcheck source=installer/tests/shuttle-upgrade.sh
source "$(dirname "${BASH_SOURCE[0]}")/shuttle-upgrade.sh"
export installer TEST_HOST=production PLOYDOK_INSTALL_SKIP_COSIGN=0 FAIL=guards
launcher="$lib/get-ploydok.sh"
mkdir -p "$root/var/lock"
printf '#!/bin/sh\necho "$*" >> "$events"\n' > "$launcher"
printf '#!/bin/sh\necho "${TEST_OWNER:-0:755}"\n' > "$root/bin/stat"
printf '#!/bin/sh\ntest "$*" = "-n 9" && test "${FAIL}" != locked\n' > "$root/bin/flock"
printf '#!/bin/sh\necho signed >> "$events"\nexit 1\n' > "$root/bin/cosign"
chmod +x "$launcher" "$root/bin/"*
for version in 1.0.0 0.1.0-rc.1 0.2.0-beta-test.1; do
  : > "$events"
  bash "$installer/ploydok-cli" upgrade --version="$version"
  [[ "$(cat "$events")" == "upgrade --version=$version" ]]
done
: > "$events"
for TEST_OWNER in 501:755 0:777; do
  if TEST_OWNER="$TEST_OWNER" bash "$installer/ploydok-cli" upgrade --version=1.0.0 2>/dev/null; then exit 1; fi
done
for version in edge 0.1.0-rc.local 1.0.0-rc..1; do
  if bash "$installer/ploydok-cli" upgrade --version="$version" 2>/dev/null; then exit 1; fi
done
[[ ! -s "$events" ]]

# A scalar, even with text describing an associative array, is never the
# signed launcher's Bash array. Direct invocations still require Cosign.
if server_images='declare -A server_images=()' SERVER_UPGRADE=1 bash "$installer/ploydok-cli" upgrade \
    --version=1.0.0 --image-manifest=/images --include-data-plane > "$root/log" 2>&1; then exit 1; fi
[[ "$(xargs < "$events")" == 'pull signed' ]]

# The handoff can only cover the expected wildcard bindings. A disabled
# TLS listener still needs its host binding for future TLS sites.
(
  # shellcheck source=installer/ingress-handoff
  source "$installer/ingress-handoff"
  docker() {
    case "$1 $3" in
      "port 80/tcp") printf '0.0.0.0:%s\n[::]:80\n' "${http_bind:-80}" ;;
      "port 443/tcp") printf '0.0.0.0:443\n[::]:%s\n' "${https_bind:-443}" ;;
      "exec nc") [[ "${tls:-on}" == on ]] ;;
      *) return 1 ;;
    esac
  }
  ss() { if [[ "${busy:-}" == yes ]]; then echo occupied; fi; }
  if http_bind=8080 handoff_bindings primary 80 443 ||
     tls=off https_bind=8443 handoff_bindings primary 80 443 ||
     busy=yes handoff_bindings primary 80 443; then exit 1; fi
  handoff_ports=()
  tls=off handoff_bindings primary 80 443
  [[ "${handoff_ports[*]}" == '80:62880' ]]
  handoff_ports=()
  handoff_bindings primary 80 443
  [[ "${handoff_ports[*]}" == '80:62880 443:62881' ]]
)

cat > "$root/server-release" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$FAIL" != unlocked ]]; then exec 9>"$PLOYDOK_INSTALL_ROOT/var/lock/ploydok-shuttle-upgrade.lock"; fi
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
for FAIL in missing-array missing altered unlocked wrong-lock locked; do
  expect_failure
  [[ ! -s "$events" ]]
done
FAIL=external
sed 's|127.0.0.1:5000/ploydok-api|example.test/ploydok-api|' "$root/images" > "$root/external"
mv "$root/external" "$root/images"
expect_failure
[[ ! -s "$events" ]]
sed 's|example.test|127.0.0.1:5000|' "$root/images" > "$root/local"
mv "$root/local" "$root/images"
FAIL=guards
PLOYDOK_INSTALL_SKIP_COSIGN=1 expect_failure
PLOYDOK_RELEASE_GATE=1 expect_failure
TEST_NODES=2 expect_failure
expect_failure --skip-migrations
expect_failure --shuttle-staging
[[ ! -s "$events" ]]
FAIL=handoff-unsupported expect_failure
grep -qx preflight "$events"
! grep -Eq '^(migrate|agent-update|bridge|deploy)$' "$events" || exit 1
FAIL=handoff-deploy expect_failure
[[ "$(grep -E '^(bridge|warm|deploy|rollback|retired-old|ready)$' "$events" | xargs)" == 'bridge warm deploy rollback retired-old ready' ]]
: > "$events"
FAIL=handoff-drain upgrade
[[ "$(grep -cx pull "$events")" == 5 && "$(grep -c "@$digest" "$active")" == 6 ]]
[[ "$(tail -12 "$events" | xargs)" == 'validate migrate agent-update agent-check bridge warm deploy primary ready primary retired-new ready' ]]
[[ "$(sha256sum "$data/.env")" == "$env_before" && ! -d "$data/backups" ]]
echo 'Packaged server upgrade tests OK'
