#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

# Swarm removal is asynchronous. Keep systemd stop/start and uninstall ordered.
# Remove stack objects only; named volumes and application data are preserved.
action="${1:-remove}"
marker="${PLOYDOK_STACK_REMOVE_MARKER:-/run/ploydok-stack-removal.pending}"
case "$action" in
  wait) [[ -f "$marker" ]] || exit 0 ;;
  remove) ;;
  *) echo 'usage: stop-stack.sh [remove|wait]' >&2; exit 2 ;;
esac
wait_seconds="${PLOYDOK_STACK_REMOVE_TIMEOUT_SECONDS:-120}"
[[ "$wait_seconds" =~ ^[1-9][0-9]*$ ]] || {
  echo '[ploydok-stop] invalid PLOYDOK_STACK_REMOVE_TIMEOUT_SECONDS' >&2
  exit 2
}
deadline=$((SECONDS + wait_seconds))
busy='Error response from daemon: rpc error: code = FailedPrecondition desc = network [a-z0-9]+ is in use by task [a-z0-9]+'
# Swarm can finish removing a network between the listing and the removal.
gone='Error response from daemon: network [a-z0-9]+ not found'
if [[ "$action" == remove ]]; then
  # A failed or timed-out stop must prevent the next deploy from racing it.
  touch "$marker"
  # Docker 29 can remove all services but reject networks held by Caddy.
  # Keep progress on stdout. Errors on stderr may have no separating newline.
  status=0
  { errors="$(docker stack rm ploydok 2>&1 >&3)" || status=$?; } 3>&1
  [[ -z "$errors" ]] || printf '%s\n' "$errors" >&2
  if ((status != 0)); then
    # Docker 29 appends this summary directly to the final task ID.
    errors="${errors%'failed to remove some resources from stack: ploydok'}"
    expected="^(Failed to remove network [a-z0-9]+: (${busy}|${gone})[[:space:]]*)+$"
    [[ "$errors" =~ $expected ]] || exit "$status"
  fi
fi
while :; do
  services="$(docker service ls --filter label=com.docker.stack.namespace=ploydok --format '{{.Name}}')" || {
    echo '[ploydok-stop] could not inspect remaining stack services' >&2
    exit 1
  }
  # The agent must be gone before removing its standalone data plane, or its
  # reconciliation loop could recreate Caddy while the stack is stopping.
  agents="$(docker ps -q --filter label=com.docker.swarm.service.name=ploydok_agent)"
  if [[ -z "$services" && -z "$agents" ]]; then
    ingress="$(docker ps -aq --no-trunc --filter 'name=^/ploydok-caddy$' \
      --filter label=ploydok.kind=infra --filter label=ploydok.component=caddy \
      --filter label=ploydok.ingress.revision)"
    [[ -z "$ingress" ]] || docker rm -f "$ingress" >/dev/null
  fi
  networks="$(docker network ls --no-trunc --filter label=com.docker.stack.namespace=ploydok --format '{{.ID}} {{.Name}}')" || {
    echo '[ploydok-stop] could not inspect remaining stack networks' >&2
    exit 1
  }
  if [[ -z "$services" && -z "$agents" ]]; then
    if [[ -z "$networks" ]]; then
      rm -f -- "$marker"
      exit 0
    fi
    # Retry only stack-labelled IDs. --force ignores already removed networks,
    # it does not disconnect endpoints. Confirm disappearance on the next poll.
    while read -r id name; do
      if error="$(docker network rm --force "$id" 2>&1)"; then
        continue
      fi
      # Unlike stack rm, network rm reports the command status on its own line.
      error="${error%$'\nexit status 1'}"
      if [[ ! "$error" =~ ^(${busy}|${gone})$ ]]; then
        printf '[ploydok-stop] could not remove %s: %s\n' "$name" "$error" >&2
        exit 1
      fi
    done <<<"$networks"
  fi
  if ((SECONDS >= deadline)); then
    printf '[ploydok-stop] timed out after %ss removing stack; services: %s; agents: %s; networks: %s\n' \
      "$wait_seconds" "${services:-none}" "${agents:-none}" "${networks:-none}" >&2
    exit 1
  fi
  sleep 1
done
