#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=installer/server-updates
source "$root/installer/server-updates"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
state="$tmp/state" cache="$tmp/cache" lock="$tmp/lock"
launcher=launch
if ! command -v flock >/dev/null; then flock() { :; }; fi
github() {
  case "$1" in
    releases/latest) printf '{"draft":false,"prerelease":false,"tag_name":"%s"}' "${tag:-v0.1.10}" ;;
    compare/*) echo '{"commits":[{"commit":{"message":"Fix test\nMore detail"}}]}' ;;
    *) return 1 ;;
  esac
}
launch() {
  echo "$*" >>"$tmp/actions"
  if [[ "${during_rollback:-0}" == 1 ]]; then
    [[ "$(tail -1 "$tmp/units")" == 'stop ploydok-refresh.timer' ]]
    # A timer tick queued before stop may still reach the lock.
    before="$(status_json)"
    ( flock() { [[ "$*" == '-n -E 75 8' ]] || return 64; return 75; }; change refresh )
    [[ "$(status_json)" == "$before" ]]
  fi
  if [[ "${reject:-0}" == 1 ]]; then return 1; fi
  if [[ "$1" == upgrade ]]; then record "${2#*=}" "$legacy_commit" "$current"; fi
}
idle() { [[ "${active:-0}" == 0 && ( "$1" != auto || "${recent:-0}" == 0 ) ]]; }
systemctl() { echo "$*" >>"$tmp/units"; }
matches_release() { [[ "$2" == "$legacy_commit" ]]; }
run_change() ( change "$@" )
assert_state() { status_json | jq -e "$1" >/dev/null; }
[[ "$(current_version)" == 0.1.0 ]]
record 0.1.9 "$legacy_commit" 0.1.0
assert_state '.current=="0.1.9" and .previous=="0.1.0" and (.auto|not)'
run_change update
assert_state '.phase=="ready" and .changes==["Fix test"] and .latest=="0.1.10"'
[[ "$(<"$tmp/actions")" == 'prepare --version=0.1.10' ]]
serve <<< 'install 0.1.9' | jq -e '.error=="not_ready"' >/dev/null
serve <<< 'install 0.1.10 xyz' | jq -e '.error=="not_ready"' >/dev/null
serve <<< 'auto yes' | jq -e '.error=="invalid_action"' >/dev/null
[[ ! -e "$tmp/units" ]]
serve <<< 'install 0.1.10' >/dev/null
[[ "$(<"$tmp/units")" == 'start --no-block ploydok-apply@0.1.10.service' ]]
run_change refresh
serve <<< 'auto on' | jq -e .auto >/dev/null
recent=1 run_change refresh
active=1 run_change refresh
[[ "$(wc -l <"$tmp/actions")" -eq 1 ]]
run_change refresh
assert_state '.current=="0.1.10" and .previous=="0.1.9" and .phase=="idle"'
run_change update
assert_state '.phase=="idle" and .latest=="0.1.10"'
during_rollback=1 run_change rollback
[[ "$(tail -1 "$tmp/units")" == 'start ploydok-refresh.timer' ]]
assert_state '.current=="0.1.9" and (.auto|not)'
for option in --version=0.1.8 --version=0.1.9 --version=0.1.10-rc.1 --version=edge; do
  if run_change upgrade "$option" 2>/dev/null; then exit 1; fi
done
# Run failures outside conditional command lists so Bash keeps errexit.
set +e
( set -e; tag=v1.0.0-rc.1 change update ) 2>/dev/null
rc=$?
set -e
[[ "$rc" != 0 ]]
assert_state '.phase=="failed" and .reason=="check" and .target==null'
set +e
( set -e; reject=1 change update ) 2>/dev/null
rc=$?
set -e
[[ "$rc" != 0 ]]
assert_state '.phase=="failed" and .reason=="prepare" and .current=="0.1.9"'
run_change update
set +e
( set -e; active=1 change apply 0.1.10 ) 2>/dev/null
rc=$?
set -e
[[ "$rc" != 0 ]]
assert_state '.phase=="failed" and .reason=="busy" and .current=="0.1.9"'
run_change update
run_change apply 0.1.10
assert_state '.current=="0.1.10"'
run_change upgrade --version=0.2.0
assert_state '.current=="0.2.0"'
set +e
( set -e; reject=1 change rollback ) 2>/dev/null
rc=$?
set -e
[[ "$rc" != 0 && "$(tail -1 "$tmp/units")" == 'start ploydok-refresh.timer' ]]
assert_state '.phase=="failed" and .reason=="install" and .current=="0.2.0"'
before="$(status_json)"
if ( flock() { return 64; }; change refresh ) 2>/dev/null; then exit 1; fi
if command -v flock >/dev/null && ! declare -F flock >/dev/null; then
  (
    exec 7>"$lock"
    flock -n 7
    run_change refresh
    for action in update upgrade apply rollback; do
      if run_change "$action" 2>/dev/null; then exit 1; fi
    done
  )
fi
[[ "$(status_json)" == "$before" ]]
run_change refresh
assert_state '.phase=="idle" and .current=="0.2.0"'

# Lock contention installs nothing. A scheduled run waits for its next tick,
# a manual one reports busy. Only a real failure turns automatic updates off.
(
  tag=v0.3.0
  set_auto on
  reject_install() { echo "$*" >>"$tmp/actions"; [[ "$1" != upgrade ]] || return "$install_status"; }
  launcher=reject_install
  install_status=75
  : >"$tmp/actions"
  run_change refresh >"$tmp/deferred"
  grep -Fq 'Deferred v0.3.0' "$tmp/deferred"
  assert_state '.auto and .phase=="ready" and .target=="0.3.0" and .reason==null and .current=="0.2.0"'
  run_change refresh >/dev/null
  # The next tick retries the upgrade without preparing the package again.
  [[ "$(grep -c '^prepare' "$tmp/actions")" == 1 && "$(grep -c '^upgrade' "$tmp/actions")" == 2 ]]
  set +e
  ( set -e; change apply 0.3.0 ) 2>/dev/null
  rc=$?
  set -e
  [[ "$rc" == 75 ]]
  assert_state '.auto and .phase=="failed" and .reason=="busy"'
  install_status=1
  set +e
  ( set -e; change refresh ) >/dev/null 2>&1
  rc=$?
  set -e
  [[ "$rc" == 1 ]]
  assert_state '(.auto|not) and .phase=="failed" and .reason=="install"'
)
echo 'Deferred automatic update OK'
echo 'Server updates, idle policy and rollback OK'

# The PVE playbook uses one prerelease version across incremental packages.
# The receipt must distinguish their commits without enabling the stable channel.
(
  local_commit=1111111111111111111111111111111111111111
  state="$tmp/local"
  record 0.1.0-rc.local "$local_commit" ''
  [[ "$(current_version)" == 0.1.0-rc.local ]]
  assert_state '.current=="0.1.0-rc.local" and .previous==null and .auto==false and .phase=="idle"'
  record 0.1.0-rc.local "$legacy_commit" 0.1.0-rc.local
  [[ "$(status_json | jq -r .commit)" == "$legacy_commit" ]]
  assert_state '.previous==null'
  if (set_auto on) 2>/dev/null; then exit 1; fi
  for action in update upgrade refresh rollback; do
    if run_change "$action" 2>/dev/null; then exit 1; fi
  done
  [[ ! -e "$state/auto" && ! -e "$state/progress" ]]
  systemctl() { exit 7; }
  docker() {
    case "$*" in
      'ps '*ploydok_api*) echo api-id ;;
      'exec api-id bun '*health/ready*) return 0 ;;
      'exec api-id sh '*buildctl*workers*) [[ "${worker:-1}" == 0 ]] || echo worker-id ;;
      *) return 8 ;;
    esac
  }
  doctor >"$tmp/local-result"
  grep -Fxq 'BuildKit worker OK' "$tmp/local-result"
  grep -Fq '0.1.0-rc.local' "$tmp/local-result"
  if (worker=0 doctor) >/dev/null 2>&1; then exit 1; fi
  if (matches_release() { return 1; }; doctor) >/dev/null 2>&1; then exit 1; fi
  if (record 0.1.0-untrusted/path "$legacy_commit" '') 2>/dev/null; then exit 1; fi
  record 0.2.1 "$legacy_commit" 0.1.0-rc.local
  assert_state '.current=="0.2.1" and .previous==null and (.auto|not)'
)
echo 'Prerelease receipt, diagnostics and stable channel isolation OK'
