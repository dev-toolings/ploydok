#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Exercise the real quiesce/resume functions with a zero-replica descriptor.
# No daemon, database, privileged filesystem or installer main is invoked.
source <(sed -n '/^quiesce() {$/,/^}$/p; /^resume() {$/,/^}$/p' "$ROOT/installer/ploydok-dr")
runtime_kind() { echo swarm; }
descriptor_path() { echo "$TMP/stack.yml"; }
real_path() { echo "$1"; }
fail() { echo "$*" >&2; exit 1; }
docker() {
  printf '%s\n' "$*" >>"$TMP/docker.log"
  case "$1 $2" in
    'service inspect') echo 0 ;;
    'service scale') ;;
    'ps -q')
      if [[ "$*" == *'name=^/ploydok-caddy$'* ]]; then echo ingress-id; fi ;;
    'pause ingress-id'|'unpause ingress-id') ;;
    *) echo "unexpected docker call: $*" >&2; exit 1 ;;
  esac
}
DRY_RUN=0 QUIESCED=0 RECREATE_ON_RESUME=0 DATA_DIR="$TMP"
SWARM_SERVICE_REPLICAS=() PAUSED_CONTAINERS=() COMPOSE_RUNNING_SERVICES=()
quiesce
[[ "${PAUSED_CONTAINERS[*]}" == ingress-id ]]
grep -Fxq 'pause ingress-id' "$TMP/docker.log"
resume
grep -Fxq 'unpause ingress-id' "$TMP/docker.log"
echo 'standalone ingress DR quiesce/resume tests OK'

# Upgrade must wait for real readiness, including standalone runtime revision.
source <(sed -n '/^swarm_healthcheck() {$/,/^}$/p' "$ROOT/installer/ploydok-cli")
swarm_monitoring_healthcheck() { return 0; }
sleep() { :; }
docker() {
  case "$1 $2" in
    'service inspect') echo 1 ;;
    'ps -q') echo api-id ;;
    'inspect --format') echo healthy ;;
    'exec api-id')
      [[ "$*" == *'/health/ready'* ]] || exit 1
      count="$(cat "$TMP/probes" 2>/dev/null || echo 0)"
      count=$((count + 1)); echo "$count" >"$TMP/probes"
      [[ "$count" -ge 2 ]] ;;
    *) echo "unexpected readiness Docker call: $*" >&2; exit 1 ;;
  esac
}
swarm_healthcheck
[[ "$(cat "$TMP/probes")" == 2 ]]
echo 'Swarm upgrade ingress readiness gate tests OK'

# The admin marker and traffic rules must survive a failed rollback. Only
# the exact rules added by this attempt may be removed, in reverse order.
source "$ROOT/installer/ingress-handoff"
handoff_dir="$TMP/handoff"
handoff_primary=primary
handoff_id=relay
handoff_serving=1
handoff_redirects=(iptables:PREROUTING:80:62880 ip6tables:OUTPUT:443:62881)
handoff_guards=(iptables:62880 ip6tables:62881)
mkdir "$handoff_dir"
touch "$handoff_dir/serving"
log="$TMP/handoff.log"
handoff_wait() { "$@"; }
handoff_connections() { echo 0; }
handoff_ready() { [[ "$1 $2" == 'primary recovered' ]]; }
handoff_transfer() {
  [[ "$1" == "$TMP/handoff" && "$2" == "$TMP" && -f "$1/serving" ]] || return 1
  echo transferred >>"$log"
}
docker() { echo "docker $*" >>"$log"; }
iptables() { echo "iptables $*" >>"$log"; }
ip6tables() { echo "ip6tables $*" >>"$log"; }
if handoff_finish unavailable 2>/dev/null; then fail 'retired relay without a healthy primary'; fi
[[ -f "$handoff_dir/serving" && ! -e "$log" ]]
handoff_finish recovered
handoff_finish recovered
[[ ! -e "$TMP/handoff" && "$(wc -l <"$log")" -eq 7 ]]
[[ "$(sed -n '1p' "$log")" == transferred ]]
[[ "$(sed -n '2p' "$log")" == 'ip6tables -w 3 -t nat -D OUTPUT '*"--dport 443 "*"--to-ports 62881" ]]
[[ "$(sed -n '3p' "$log")" == 'iptables -w 3 -t nat -D PREROUTING '*"--dport 80 "*"--to-ports 62880" ]]
[[ "$(sed -n '4p' "$log")" == 'docker stop --time 30 relay' ]]
[[ "$(sed -n '5p' "$log")" == 'docker rm -v relay' ]]
[[ "$(sed -n '6p' "$log")" == 'ip6tables -w 3 -t raw -D PREROUTING '*"--dport 62881 "*'-j DROP' ]]
[[ "$(sed -n '7p' "$log")" == 'iptables -w 3 -t raw -D PREROUTING '*"--dport 62880 "*'-j DROP' ]]
echo 'Caddy handoff rollback and rule ownership tests OK'

# Both the original and the relay can own established WebSockets. The
# transaction can finish on the verified relay. Never give either listener
# a stop signal while it still owns a stream, even on a failed inspection.
handoff_dir="$TMP/handoff"
handoff_id=relay
handoff_primary=primary
handoff_predecessor=previous
handoff_serving=1
handoff_redirects=(iptables:PREROUTING:80:62880)
handoff_guards=(iptables:62880)
mkdir "$handoff_dir"
touch "$handoff_dir/serving"
: > "$log"
old=2
streams=2
handoff_connections() {
  case "$1" in
    previous) echo "$old" ;;
    relay) [[ "$streams" != error ]] || return 1; echo "$streams" ;;
    *) fail "unexpected drain candidate" ;;
  esac
}
handoff_ready() {
  [[ "$2" == target ]] && { [[ "$1" == relay ]] || [[ "$1" == primary && "$old" == 0 ]]; }
}
handoff_healthy() { return 0; }
handoff_defer() { echo "defer $1 $handoff_serving" >>"$log"; }
iptables() {
  if [[ " $* " == *' -C '* ]]; then [[ "${missing:-0}" == 0 ]]; return; fi
  echo "iptables $*" >>"$log"
}
if missing=1 handoff_rollout_ready target; then fail 'accepted an incomplete redirect'; fi
[[ "$(handoff_rollout_ready target)" == relay ]]
handoff_finish target
[[ "$(cat "$log")" == 'defer target 1' && -f "$handoff_dir/serving" ]]
old=0
handoff_finish target
[[ ! -e "$handoff_dir/serving" && "$(tail -1 "$log")" == 'defer target 0' ]]
[[ -d "$handoff_dir" ]] && ! grep -Eq 'docker stop|raw -D' "$log" || fail 'stopped a draining relay'
streams=error
if handoff_finish target; then fail 'accepted an unreadable socket table'; fi
! grep -q 'docker stop' "$log" || fail 'stopped on a failed inspection'
streams=0
handoff_finish target
[[ ! -e "$handoff_dir" && "$(grep -c 'docker stop' "$log")" == 1 ]]
[[ "$(grep -c 'nat -D' "$log")" == 1 && "$(grep -c 'raw -D' "$log")" == 1 ]]
echo 'Caddy WebSocket drain tests OK'
