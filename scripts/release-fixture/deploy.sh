#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail
umask 077

state="$RUNNER_TEMP/ploydok-gate"
mkdir -m 0700 "$state"
printf '%s\n' "$E2E_SSH_PRIVATE_KEY" > "$state/client"
printf '%s\n' "$E2E_SSH_KNOWN_HOSTS" > "$state/known_hosts"
[[ "$E2E_EXPECTED_PLATFORM_VERSION" =~ ^candidate-[a-f0-9]{40}$ ]]
[[ "$PLOYDOK_E2E_HOSTED" == true || "$PLOYDOK_E2E_HOSTED" == false ]]
if [[ "$PLOYDOK_E2E_HOSTED" == true ]]; then
  bash scripts/release-fixture/hosted.sh start
fi
target="$E2E_SSH_USER@$E2E_SSH_HOST"
options=(-i "$state/client" -o BatchMode=yes -o IdentitiesOnly=yes
  -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$state/known_hosts")
remote=(ssh "${options[@]}" -p "$E2E_SSH_PORT" "$target")
directory="$("${remote[@]}" 'mktemp -d /tmp/ploydok-release.XXXXXXXX')"
[[ "$directory" =~ ^/tmp/ploydok-release\.[a-zA-Z0-9]{8}$ ]]
trap '"${remote[@]}" "rm -rf -- $directory"' EXIT
files=(installer/ploydok-cli installer/verify-release-images)
if [[ "$PLOYDOK_E2E_HOSTED" == true ]]; then
  files+=(installer/install.sh installer/migrate-stack-descriptor installer/ploydok-dr installer/verify-restored-platform installer/templates)
fi
scp -rq "${options[@]}" -P "$E2E_SSH_PORT" "${files[@]}" \
  /tmp/ploydok-release/release-images.env "$target:$directory/"
"${remote[@]}" bash -s -- "$directory" "$E2E_EXPECTED_PLATFORM_VERSION" "$PLOYDOK_E2E_HOSTED" <<'REMOTE'
set -Eeuo pipefail
cd "$1"
version="$2"
manifest="$PWD/release-images.env"
sudo_cmd=(sudo -n)
if [[ "$3" == true ]]; then
  [[ ! -e /opt/ploydok && ! -e /var/lib/ploydok ]]
  sudo -n env PLOYDOK_INSTALL_OWNER=root bash install.sh --unattended --mode=coexist \
    --skip-docker-install --runtime=swarm --version="$version" \
    --public-host=localhost --public-scheme=http --public-port=8080 --domain-base=demo.localhost
  sudo -n install -m 0755 verify-release-images /usr/local/lib/ploydok/verify-release-images
  sudo -n bash verify-release-images "$manifest"
  # API liveness does not imply the agent has reconciled the initial
  # rootless worker yet. Require the actual BuildKit RPC before upgrading.
  started=$SECONDS
  while :; do
    task="$(docker ps -q --filter label=com.docker.swarm.service.name=ploydok_buildkitd)"
    if [[ -n "$task" ]] &&
      workers="$(timeout 10 docker exec "$task" buildctl --addr tcp://127.0.0.1:1234 \
        debug workers --format '{{range .}}{{println .ID}}{{end}}' 2>/dev/null)" &&
      [[ -n "$workers" ]]; then
      echo "BuildKit worker responded after $((SECONDS-started))s"
      docker inspect --format 'Worker image: {{.Config.Image}}' "$task"
      break
    fi
    if (( SECONDS - started >= 90 )); then
      docker service inspect --format 'Worker security: {{with .Spec.TaskTemplate.ContainerSpec.Privileges}}{{with .AppArmor}}{{.Mode}}{{end}} {{with .Seccomp}}{{.Mode}}{{end}}{{end}}' ploydok_buildkitd
      docker service logs --raw --tail 200 ploydok_agent 2>&1 |
        grep -Eo 'BuildKit security profile (reapplied|reconcile failed)' | tail -3 || true
      docker service ps --no-trunc --format 'Worker: {{.CurrentState}} {{.Error}}' ploydok_buildkitd
      docker service logs --raw --tail 12 ploydok_buildkitd 2>&1 |
        grep -Ei 'mount|denied|permission|fatal|unshare|rootlesskit|error' | cut -c1-220 || true
      echo "BuildKit did not register a worker after installation" >&2
      exit 1
    fi
    sleep 2
  done
  printf '%s\n' "$version" | sudo -n tee /run/ploydok-release-candidate >/dev/null
  trap 'sudo -n rm -f /run/ploydok-release-candidate' EXIT
  sudo_cmd+=(env PLOYDOK_RELEASE_GATE=1)
fi
"${sudo_cmd[@]}" bash ploydok-cli upgrade --version="$version" --image-manifest="$manifest" --include-data-plane
sudo -n bash verify-release-images "$manifest"
REMOTE
