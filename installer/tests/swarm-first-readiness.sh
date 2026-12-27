#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

# Drive the installer's first and second readiness checks with a fake Swarm.
# The predecessor remains healthy until a blocking update replaces it.
# shellcheck source=installer/install.sh
source "$(dirname "${BASH_SOURCE[0]}")/../install.sh" --runtime=swarm --version=test
DRY_RUN=0
sleep() {
  # Docker can return 0 while Swarm still monitors the replacement for 5s.
  if [[ "$task" == new && "$update" == updating ]]; then
    ticks=$((ticks + 1))
    if [[ "$scenario" == monitoring && "$ticks" == 5 ]]; then update=completed; fi
    if ((ticks > 90)); then echo 'unbounded update wait' >&2; exit 1; fi
  elif [[ "$update" == paused || "$update" == rollback_completed ]]; then
    echo 'waited on terminal update state' >&2; exit 1
  fi
}
wait_swarm_service_healthy() { :; }
wait_monitoring_pipeline_swarm() { :; }
docker() {
  case "$1 $2" in
    "service inspect")
      if [[ "$*" == *UpdateStatus* ]]; then echo "$update"; else echo 1; fi ;;
    "service ps") : ;;
    "ps -q")
      case "$*" in
        *ploydok_postgres*) echo pg ;;
        *ploydok_api*) echo "$task" ;;
        *) return 1 ;;
      esac ;;
    "inspect --format") echo healthy ;;
    "exec pg") [[ "$3" == pg_isready && "$scenario" != postgres-down ]] ;;
    "exec old"|"exec new")
      if [[ "$*" == *migrate.ts ]]; then
        migrated=1
      elif [[ "$*" == *"/health/ready"* ]]; then
        if [[ "$2" == new ]]; then
          checks=$((checks + 1))
          [[ "$scenario" != unready && "$checks" -ge 2 ]]
        else
          [[ "$scenario" != initial-unready ]]
        fi
      else
        return 1
      fi ;;
    "service update")
      [[ "$*" == *"--force"* && "${!#}" == ploydok_api ]] || return 1
      if [[ "$*" == *"--detach=false"* ]]; then
        update=completed
        case "$scenario" in
          monitoring|timeout) task=new update=updating ;;
          paused) task=new update=paused ;;
          rollback) task=new update=rollback_completed ;;
          overlap) task=$'old\nnew' ;;
          stale) : ;;
          *) task=new ;;
        esac
      fi ;;
    *) echo "unexpected fake Docker command: $*" >&2; exit 2 ;;
  esac
}

scenario=success task=old update=updating checks=0 migrated=0
wait_health
db_migrate
wait_health
[[ "$task" == new && "$migrated" == 1 && "$checks" == 2 ]] || {
  echo "installer reported success with task=$task, migrated=$migrated, replacement probes=$checks" >&2
  exit 1
}
scenario=monitoring task=old update=updating checks=0 migrated=0 ticks=0
wait_health
db_migrate
[[ "$ticks" == 5 && "$update" == completed ]]
wait_health
[[ "$task" == new && "$migrated" == 1 && "$checks" == 2 ]]
for scenario in initial-unready postgres-down rollback paused timeout stale overlap unready; do
  task=old update=updating checks=0 migrated=0 ticks=0
  if output="$( { wait_health; db_migrate; wait_health; } 2>&1 )"; then
    echo "installer accepted $scenario" >&2
    exit 1
  fi
  case "$scenario" in
    initial-unready|postgres-down) [[ "$output" != *"applying database migrations"* ]] ;;
    rollback|paused) [[ "$output" == *"api rolling restart did not complete"* ]] ;;
    timeout) [[ "$output" == *"api rolling restart timed out"* ]] ;;
    stale) [[ "$output" == *"api task was not replaced"* ]] ;;
    overlap|unready) [[ "$output" == *"Swarm API readiness timed out"* ]] ;;
  esac
done
echo 'Swarm first-install readiness tests OK'
