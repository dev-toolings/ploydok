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

# After a Docker restart or a reboot no process owns the relay any more. Only
# the dead relay, its rules, its marker and its directory may disappear.
(
  source "$ROOT/installer/ingress-handoff"
  sleep() { :; }
  socket_dir="$TMP/admin"
  mkdir -p "$TMP/bin" "$socket_dir"
  relay="$(printf 'a%.0s' {1..64})"
  owned='-m comment --comment ploydok-caddy-handoff'
  # The rule files stand in for the kernel tables, one per tool and table.
  seed_handoff() {
    rm -rf "$socket_dir/handoff"
    mkdir "$socket_dir/handoff"
    touch "$socket_dir/handoff/serving" "$socket_dir/handoff/admin.sock"
    for tool in iptables ip6tables; do
      printf '%s\n' '*nat' '-A PREROUTING -p tcp -j DOCKER' \
        "-A PREROUTING -p tcp -m tcp --dport 80 $owned -j REDIRECT --to-ports 62880" \
        "-A OUTPUT -p tcp -m tcp --dport 80 $owned -j REDIRECT --to-ports 62880" \
        '-A OUTPUT -m comment --comment ploydok-caddy-handoff-other -j REDIRECT --to-ports 1' >"$TMP/$tool.nat"
      printf '%s\n' '*raw' "-A PREROUTING ! -i lo -p tcp -m tcp --dport 62880 $owned -j DROP" >"$TMP/$tool.raw"
    done
    present=1 relay_running=false health=unhealthy drain=0
    : >"$log"
  }
  save() { cat "$TMP/$1.$3"; }
  delete() {
    [[ "$2 $3 $4 $6" == '-w 3 -t -D' ]] || fail "unexpected rule change: $*"
    local file="$TMP/$1.$5" line
    shift 6
    line="-A $*"
    grep -Fxq -- "$line" "$file" || fail "deleted a missing rule: $line"
    grep -Fxv -- "$line" "$file" >"$file.new" || true
    mv "$file.new" "$file"
  }
  iptables-save() { save iptables "$@"; }
  ip6tables-save() { save ip6tables "$@"; }
  iptables() { delete iptables "$@"; }
  ip6tables() { delete ip6tables "$@"; }
  systemctl() {
    case "$1" in
      is-active) [[ "$3" == "ploydok-caddy-drain-${relay:0:12}.service" && "$drain" == 1 ]] ;;
      stop) echo "stop $2" >>"$log"; drain=0 locked=0 ;;
      *) fail "unexpected systemctl call: $*" ;;
    esac
  }
  docker() {
    case "$*" in
      'ps -aq '*'name=^/ploydok-caddy-handoff$ '*component=caddy-handoff*)
        if [[ "$present" == 1 ]]; then echo "$relay"; fi ;;
      'inspect --format {{.Id}} {{.State.Running}} '*) echo "$relay $relay_running" ;;
      'inspect --format {{.State.Health.Status}} '*) echo "$health" ;;
      'volume ls '*) echo ploydok_caddy-admin-socket ;;
      'volume inspect '*) echo "$socket_dir" ;;
      "stop --time 30 $relay") echo stopped >>"$log" ;;
      "rm -v $relay") present=0; echo removed >>"$log" ;;
      *) fail "unexpected docker call: $*" ;;
    esac
  }
  assert_clean() {
    [[ ! -e "$socket_dir/handoff" && -d "$socket_dir" ]]
    for tool in iptables ip6tables; do
      [[ "$(wc -l <"$TMP/$tool.nat")" == 3 && "$(cat "$TMP/$tool.raw")" == '*raw' ]]
      grep -Fq -- '-j DOCKER' "$TMP/$tool.nat"
      grep -Fq -- 'handoff-other' "$TMP/$tool.nat"
    done
  }

  # Docker restarted: the rules survived, the relay did not.
  seed_handoff
  handoff_recover >/dev/null
  assert_clean
  [[ "$(cat "$log")" == $'stopped\nremoved' ]]
  : >"$log"
  [[ -z "$(handoff_recover)" && ! -s "$log" ]]
  assert_clean

  # Host rebooted: the rules are gone, the directory and the relay remain.
  seed_handoff
  for tool in iptables ip6tables; do
    sed -i "/ploydok-caddy-handoff -j/d" "$TMP/$tool.nat" "$TMP/$tool.raw"
  done
  handoff_recover >/dev/null
  assert_clean

  # A healthy relay, or one whose drain is about to take the lock, is kept.
  for state in 'healthy 0' 'unhealthy 1'; do
    seed_handoff
    relay_running=true
    read -r health drain <<<"$state"
    handoff_recover
    [[ -f "$socket_dir/handoff/serving" && ! -s "$log" ]]
    grep -Fq -- "$owned -j REDIRECT" "$TMP/iptables.nat"
  done

  # A drain holds the lock. Interrupt it only when its relay is dead.
  flock() { [[ "$*" == '-w 2 9' ]] || fail "unexpected flock call: $*"; [[ "$locked" == 0 ]]; }
  seed_handoff
  relay_running=true drain=1 locked=1
  handoff_recover_locked
  [[ -f "$socket_dir/handoff/serving" && ! -s "$log" ]]
  relay_running=false
  handoff_recover_locked >/dev/null
  [[ "$(head -1 "$log")" == "stop ploydok-caddy-drain-${relay:0:12}.service" ]]
  assert_clean

  # An upgrade holds the lock: wait, never touch its relay meanwhile.
  seed_handoff
  locked=1 tries=0
  flock() {
    tries=$((tries + 1))
    [[ -f "$socket_dir/handoff/serving" && ! -s "$log" ]] || fail 'changed a handoff without the lock'
    [[ "$tries" == 3 ]]
  }
  handoff_recover_locked >/dev/null
  [[ "$tries" == 3 ]]
  assert_clean
)
# A loopback-only port must not become public while the relay serves it.
(
  source "$ROOT/installer/ingress-handoff"
  mkdir "$TMP/isolated"
  handoff_preflight() { handoff_options=() handoff_ports=("$3:62880" "$4:62881"); }
  handoff_wait() { :; }
  handoff_transfer() { :; }
  curl() { :; }
  docker() { if [[ "$1" == create ]]; then echo relay; fi; }
  rules() {
    [[ "$*" == '-t filter' && "${unreadable:-0}" == 0 ]] || return 1
    printf '%s\n' '*filter' "-A INPUT -p tcp -m tcp --dport $isolated -m comment --comment ploydok-loopback-only-input-$isolated -j REJECT --reject-with icmp-port-unreachable"
  }
  iptables-save() { rules "$@"; }
  ip6tables-save() { rules "$@"; }
  iptables() { :; }
  ip6tables() { :; }
  start() {
    rm -rf "$TMP/isolated/handoff"
    handoff_redirects=() handoff_guards=()
    handoff_start target primary "$TMP/isolated" "$@" >/dev/null
  }
  # As in bootstrap-http: HTTP is public and HTTPS is limited to loopback.
  isolated=8443
  start 8080 8443
  [[ "${handoff_redirects[*]}" == 'iptables:PREROUTING:8080:62880 iptables:OUTPUT:8080:62880 ip6tables:PREROUTING:8080:62880 ip6tables:OUTPUT:8080:62880 iptables:OUTPUT:8443:62881 ip6tables:OUTPUT:8443:62881' ]]
  # The match is exact: port 80 is not covered by the rule for 8080.
  isolated=8080
  start 80 443
  [[ "${#handoff_redirects[@]}" == 8 ]]
  if unreadable=1 start 8080 8443; then fail 'redirected without reading the isolation rules'; fi
  [[ "${#handoff_redirects[@]}" == 0 ]]
)
echo 'Loopback isolation during handoff tests OK'

unit="$ROOT/installer/templates/ploydok-ingress-recovery.service"
grep -Fxq 'ExecStart=/usr/local/lib/ploydok/ingress-handoff recover' "$unit"
grep -Fxq 'WantedBy=docker.service' "$unit"
echo 'Interrupted Caddy handoff recovery tests OK'
