#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
export STOP_LOG="$TMP/docker.log" STOP_STATE="$TMP/state"
export PLOYDOK_STACK_REMOVE_MARKER="$TMP/removal.pending"
cat >"$TMP/bin/docker" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >>"$STOP_LOG"
case "$1 $2" in
  'stack rm')
    summary='failed to remove some resources from stack: ploydok'
    if [[ "${STOP_SUMMARY:-0}" == only ]]; then echo "$summary" >&2; exit 1; fi
    if [[ "${STOP_GONE:-0}" == 1 ]]; then
      id=ms7fv38sq08d77apt4ncfdwkz
      printf 'Failed to remove network %s: Error response from daemon: network %s not found%s\n' "$id" "$id" "$summary" >&2
      exit 1
    fi
    if [[ "${STOP_BUSY:-0}" == 1 ]]; then
      for id in ms0z7wgsgvq9xhh81hh1v67uh x22b7y2ijhe2eza8rt912ptvg; do
        printf 'Failed to remove network %s: Error response from daemon: rpc error: code = FailedPrecondition desc = network %s is in use by task ddc978wr0b1gwd6emk830ywu6' "$id" "$id" >&2
        echo 'Removing network ploydok_ploydok-build'
      done
      status=1
      if [[ "${STOP_FAILED:-0}" == 1 ]]; then echo 'Failed to remove service: permission denied' >&2; status=7; fi
      if [[ "${STOP_SUMMARY:-0}" == 1 ]]; then echo "$summary" >&2; fi
      exit "$status"
    fi ;;
  'service ls')
    count="$(cat "$STOP_STATE" 2>/dev/null || echo 0)"
    count=$((count + 1)); printf '%s' "$count" >"$STOP_STATE"
    if [[ "${STOP_STUCK:-0}" == 1 || "$count" -lt 2 ]]; then echo ploydok_api; fi ;;
  'ps -q')
    [[ "$*" == *label=com.docker.swarm.service.name=ploydok_agent* ]]
    if [[ "${STOP_BUSY:-0}" == 1 && "$(cat "$STOP_STATE")" -lt 3 ]]; then echo agent; fi ;;
  'ps -aq')
    [[ "$*" == *'name=^/ploydok-caddy$'* && "$*" == *label=ploydok.kind=infra* &&
       "$*" == *label=ploydok.component=caddy* && "$*" == *label=ploydok.ingress.revision* ]]
    if [[ ! -e "$STOP_STATE.removed" ]]; then echo owned-caddy-id; fi ;;
  'rm -f')
    [[ "$3" == owned-caddy-id ]]
    if [[ "${STOP_BUSY:-0}" == 1 ]]; then [[ "$(cat "$STOP_STATE")" -ge 3 ]]; fi
    touch "$STOP_STATE.removed" ;;
  'network ls')
    [[ "$*" == *'--no-trunc'* && "$*" == *'label=com.docker.stack.namespace=ploydok'* && "$*" == *'{{.ID}} {{.Name}}'* ]]
    if [[ "${STOP_BUSY:-0}" == 1 ]]; then
      if [[ ! -e "$STOP_STATE.ms0z7wgsgvq9xhh81hh1v67uh" ]]; then echo 'ms0z7wgsgvq9xhh81hh1v67uh ploydok-public'; fi
      if [[ ! -e "$STOP_STATE.x22b7y2ijhe2eza8rt912ptvg" ]]; then echo 'x22b7y2ijhe2eza8rt912ptvg ploydok_ploydok'; fi
    elif [[ "${STOP_STUCK:-0}" == 1 || "$(cat "$STOP_STATE")" -lt 3 ]]; then echo 'normalid ploydok_ploydok'; fi ;;
  'network rm')
    [[ "$3" == --force && -e "$STOP_STATE.removed" && -e "$PLOYDOK_STACK_REMOVE_MARKER" ]]
    if [[ "${STOP_NETWORK_DENIED:-0}" == 1 ]]; then
      echo "Error response from daemon: rpc error: code = FailedPrecondition desc = network $4 is in use by task taskid" >&2
      echo 'network permission denied' >&2
      exit 1
    fi
    if [[ "${STOP_GONE:-0}" == 1 ]]; then
      echo "Error response from daemon: network $4 not found" >&2
      exit 1
    fi
    case "$4" in
      ms0z7wgsgvq9xhh81hh1v67uh)
        if [[ "$(cat "$STOP_STATE")" == 3 ]]; then
          echo "Error response from daemon: rpc error: code = FailedPrecondition desc = network $4 is in use by task taskid" >&2
          echo 'exit status 1' >&2
          exit 1
        fi ;;
      x22b7y2ijhe2eza8rt912ptvg|normalid) ;;
      *) exit 2 ;;
    esac
    touch "$STOP_STATE.$4" ;;
  *) echo "unexpected docker invocation: $*" >&2; exit 2 ;;
esac
SH
chmod +x "$TMP/bin/docker"
PATH="$TMP/bin:$PATH" STOP_BUSY=1 STOP_SUMMARY=1 PLOYDOK_STACK_REMOVE_TIMEOUT_SECONDS=10 \
  bash "$ROOT/installer/templates/ploydok-stop-stack.sh" >"$TMP/busy" 2>&1
grep -Fq 'ddc978wr0b1gwd6emk830ywu6failed to remove some resources from stack: ploydok' "$TMP/busy"
[[ ! -e "$PLOYDOK_STACK_REMOVE_MARKER" ]]
[[ "$(grep -Fc 'network rm --force ms0z7wgsgvq9xhh81hh1v67uh' "$STOP_LOG")" == 2 ]]
grep -Fq 'network rm --force x22b7y2ijhe2eza8rt912ptvg' "$STOP_LOG"
grep -Fq 'rm -f owned-caddy-id' "$STOP_LOG"
# A network that is already gone needs no further removal.
echo 0 >"$STOP_STATE"
PATH="$TMP/bin:$PATH" STOP_GONE=1 bash "$ROOT/installer/templates/ploydok-stop-stack.sh" >/dev/null 2>&1
[[ ! -e "$PLOYDOK_STACK_REMOVE_MARKER" ]]
rm -f "$STOP_STATE"*
# Older Docker versions omit the summary.
PATH="$TMP/bin:$PATH" STOP_BUSY=1 bash "$ROOT/installer/templates/ploydok-stop-stack.sh"
[[ ! -e "$PLOYDOK_STACK_REMOVE_MARKER" ]]
: >"$STOP_LOG"
status=0
PATH="$TMP/bin:$PATH" STOP_SUMMARY=only \
  bash "$ROOT/installer/templates/ploydok-stop-stack.sh" >"$TMP/error" 2>&1 || status=$?
[[ "$status" == 1 && -f "$PLOYDOK_STACK_REMOVE_MARKER" && "$(cat "$STOP_LOG")" == 'stack rm ploydok' ]]
: >"$STOP_LOG"
status=0
PATH="$TMP/bin:$PATH" STOP_BUSY=1 STOP_FAILED=1 STOP_SUMMARY=1 \
  bash "$ROOT/installer/templates/ploydok-stop-stack.sh" >"$TMP/error" 2>&1 || status=$?
[[ "$status" == 7 && -f "$PLOYDOK_STACK_REMOVE_MARKER" && "$(cat "$STOP_LOG")" == 'stack rm ploydok' ]]
grep -Fq 'permission denied' "$TMP/error"
# A pending marker lets startup finish network cleanup, never remove a new stack.
: >"$STOP_LOG"
rm "$STOP_STATE.ms0z7wgsgvq9xhh81hh1v67uh"
if PATH="$TMP/bin:$PATH" STOP_BUSY=1 STOP_NETWORK_DENIED=1 PLOYDOK_STACK_REMOVE_TIMEOUT_SECONDS=2 \
  bash "$ROOT/installer/templates/ploydok-stop-stack.sh" wait >"$TMP/error" 2>&1; then
  echo 'network removal failure was accepted' >&2; exit 1
fi
grep -Fq 'network permission denied' "$TMP/error"
[[ -f "$PLOYDOK_STACK_REMOVE_MARKER" ]]
PATH="$TMP/bin:$PATH" STOP_BUSY=1 bash "$ROOT/installer/templates/ploydok-stop-stack.sh" wait
[[ ! -e "$PLOYDOK_STACK_REMOVE_MARKER" ]]
if grep -Eq '^stack rm|^rm -f' "$STOP_LOG"; then exit 1; fi
rm "$STOP_STATE.removed"
echo 0 >"$STOP_STATE"
PATH="$TMP/bin:$PATH" bash "$ROOT/installer/templates/ploydok-stop-stack.sh"
[[ "$(cat "$STOP_STATE")" == 3 ]]
[[ ! -e "$PLOYDOK_STACK_REMOVE_MARKER" ]]
grep -Fq 'label=com.docker.stack.namespace=ploydok' "$STOP_LOG"
grep -Fq 'rm -f owned-caddy-id' "$STOP_LOG"
if grep -Eq 'volume|prune' "$STOP_LOG"; then exit 1; fi
if PATH="$TMP/bin:$PATH" STOP_STUCK=1 PLOYDOK_STACK_REMOVE_TIMEOUT_SECONDS=1 \
  bash "$ROOT/installer/templates/ploydok-stop-stack.sh" >"$TMP/error" 2>&1; then
  echo 'stuck stack removal was accepted' >&2; exit 1
fi
grep -Fq 'timed out after 1s' "$TMP/error"
grep -Fq 'ploydok_api' "$TMP/error"
grep -Fq 'ploydok_ploydok' "$TMP/error"
[[ -f "$PLOYDOK_STACK_REMOVE_MARKER" ]]
if PATH="$TMP/bin:$PATH" STOP_STUCK=1 PLOYDOK_STACK_REMOVE_TIMEOUT_SECONDS=1 \
  bash "$ROOT/installer/templates/ploydok-stop-stack.sh" wait >"$TMP/error" 2>&1; then
  echo 'deploy wait accepted an incomplete removal' >&2; exit 1
fi
PATH="$TMP/bin:$PATH" bash "$ROOT/installer/templates/ploydok-stop-stack.sh" wait
[[ ! -e "$PLOYDOK_STACK_REMOVE_MARKER" ]]
: >"$STOP_LOG"
PATH="$TMP/bin:$PATH" bash "$ROOT/installer/templates/ploydok-stop-stack.sh" wait
[[ ! -s "$STOP_LOG" ]]
echo 'stack stop ordering, timeout and redeploy wait tests OK'
