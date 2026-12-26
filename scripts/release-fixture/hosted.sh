#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Only run on the disposable VM allocated to the release browser job.
set -Eeuo pipefail
umask 077
[[ "$RUNNER_ENVIRONMENT" == github-hosted && "$RUNNER_OS" == Linux &&
   "$GITHUB_ACTIONS" == true && "$PLOYDOK_E2E_HOSTED" == true &&
   "$E2E_EXPECTED_PLATFORM_VERSION" =~ ^candidate-[a-f0-9]{40}$ &&
   "$E2E_WEB_URL" == http://localhost:8080 && "$E2E_API_URL" == "$E2E_WEB_URL/api" &&
   "$E2E_FRESH_WEB_URL" == http://localhost:8081 ]] || exit 2
state="$RUNNER_TEMP/ploydok-gate"
manifest=/tmp/ploydok-release/release-images.env
fresh=ploydok-release-fresh

check_site() {
  local base="$1" claimed="$2"
  curl -fsS --max-time 5 "$base/api/health" |
    jq -e --arg v "$E2E_EXPECTED_PLATFORM_VERSION" '.ok and .version == $v' >/dev/null &&
  curl -fsS --max-time 5 "$base/api/auth/instance-state" |
    jq -e --argjson claimed "$claimed" '.bootstrapped == $claimed' >/dev/null
}

start_host() {
  [[ "$E2E_SSH_HOST" == 127.0.0.1 && "$E2E_SSH_PORT" == 2222 &&
     "$E2E_SSH_USER" == "$(id -un)" && -n "$CI_SSH_HOST_KEY" &&
     -n "$CI_REGISTRY_TOKEN" && ! -e /opt/ploydok && ! -e /var/lib/ploydok ]]
  [[ "$(docker info --format '{{.Swarm.LocalNodeState}}')" == inactive &&
     -z "$(docker ps -aq)" && -z "$(docker volume ls -q)" ]]
  docker system df
  docker image ls -aq --no-trunc | sort -u > "$state/base-images"
  docker network ls --filter scope=local -q --no-trunc | sort -u > "$state/base-networks"
  docker info --format '{{.ID}}' > "$state/engine"
  if [[ ! -x /usr/sbin/sshd ]]; then
    sudo systemctl mask --runtime ssh.service ssh.socket
    sudo apt-get install -y --no-install-recommends openssh-server
  fi
  command -v envsubst >/dev/null || sudo apt-get install -y --no-install-recommends gettext-base
  # Ubuntu restricts unprivileged user namespaces. Allow only RootlessKit
  # in this disposable job, without relaxing the host-wide kernel policy.
  if [[ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || true)" == 1 ]]; then
    command -v apparmor_parser >/dev/null || sudo apt-get install -y --no-install-recommends apparmor
    cat > "$state/rootlesskit.profile" <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile ploydok-release-rootlesskit /usr/bin/rootlesskit flags=(unconfined) {
  userns,
}
PROFILE
    sudo apparmor_parser -a "$state/rootlesskit.profile"
    touch "$state/profile-loaded"
  fi
  if [[ "$(command -v cosign)" != /usr/local/bin/cosign ]]; then
    sudo install -m 0755 "$(command -v cosign)" /usr/local/bin/cosign
  fi
  printf '%s\n' "$CI_SSH_HOST_KEY" > "$state/host"
  [[ "$(ssh-keygen -y -f "$state/host" | cut -d' ' -f1-2)" == "$(cut -d' ' -f2-3 "$state/known_hosts")" ]]
  printf 'restrict,from="127.0.0.1" %s\n' "$(ssh-keygen -y -f "$state/client")" > "$state/authorized_keys"
  cat > "$state/sshd_config" <<EOF
ListenAddress 127.0.0.1
Port 2222
HostKey $state/host
PidFile $state/sshd.pid
AuthorizedKeysFile $state/authorized_keys
AllowUsers $E2E_SSH_USER
PermitRootLogin no
UsePAM yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
Subsystem sftp internal-sftp
EOF
  sudo install -d -m 0755 /run/sshd
  sudo /usr/sbin/sshd -t -f "$state/sshd_config"
  sudo systemd-run --unit=ploydok-release-ssh --property=Type=notify \
    /usr/sbin/sshd -D -e -f "$state/sshd_config"
  printf '%s' "$CI_REGISTRY_TOKEN" | sudo docker login ghcr.io -u 'github-actions[bot]' --password-stdin
  # Swarm prints a join token on initialization. It must not reach Actions logs.
  sudo docker swarm init --advertise-addr "$(hostname -I | awk '{print $1}')" >/dev/null
}

start_fresh() {
  # Run an independent control plane with its own PostgreSQL, Redis and
  # network. The browser sees the same production /api routing as the owner.
  local role image
  docker network create "$fresh" >/dev/null
  local -a run=(docker run --rm -d --network "$fresh")
  export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
  for role in postgres redis api web caddy; do
    image="$(docker service inspect --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' "ploydok_$role")"
    [[ "$image" =~ @sha256:[0-9a-f]{64}$ ]]
    case "$role" in
      postgres)
        "${run[@]}" --name "$fresh-$role" --network-alias "$role" \
          --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD -e POSTGRES_USER=ploydok "$image" >/dev/null
        for _ in {1..30}; do
          if docker exec "$fresh-postgres" pg_isready -h 127.0.0.1 -U ploydok -q; then break; fi
          sleep 1
        done
        docker exec "$fresh-postgres" pg_isready -h 127.0.0.1 -U ploydok -q ;;
      redis)
        "${run[@]}" --name "$fresh-$role" --network-alias "$role" --tmpfs /data "$image" >/dev/null ;;
      api)
        export DATABASE_URL="postgres://ploydok:$POSTGRES_PASSWORD@postgres:5432/ploydok"
        export SESSION_SECRET="$(openssl rand -hex 32)" MASTER_KEY="$(openssl rand -base64 32)"
        "${run[@]}" --name "$fresh-$role" --network-alias "$role" \
          -e DATABASE_URL -e SESSION_SECRET -e MASTER_KEY -e REDIS_URL=redis://redis:6379/0 \
          -e WEB_ORIGIN="$E2E_FRESH_WEB_URL" -e PLOYDOK_PUBLIC_SCHEME=http -e PLOYDOK_SETUP_TOKEN_REQUIRED=0 \
          "$image" >/dev/null ;;
      web)
        "${run[@]}" --name "$fresh-$role" --network-alias "$role" \
          -e PLOYDOK_API_URL=http://api:3335 "$image" >/dev/null ;;
      caddy)
        PLOYDOK_CADDY_ADMIN_ADDRESS=off PLOYDOK_CONTROL_PLANE_HOSTS=localhost \
          PLOYDOK_CONTROL_PLANE_SITE='' envsubst < installer/templates/Caddyfile > "$state/Caddyfile"
        "${run[@]}" --name "$fresh-$role" --publish 127.0.0.1:8081:80 \
          -v "$state/Caddyfile:/etc/caddy/Caddyfile:ro" "$image" >/dev/null ;;
    esac
  done
  for _ in {1..60}; do
    if check_site "$E2E_FRESH_WEB_URL" false 2>/dev/null &&
      curl -fsS "$E2E_FRESH_WEB_URL/setup" -o /dev/null 2>/dev/null; then
      echo "Separate unclaimed candidate site is ready"
      return
    fi
    sleep 1
  done
  echo "Fresh site failed its readiness check" >&2
  return 1
}

cleanup() {
  [[ -f "$state/engine" ]] || return 0
  [[ "$(<"$state/engine")" == "$(docker info --format '{{.ID}}')" ]] || return 2
  sudo systemctl stop ploydok-release-ssh.service 2>/dev/null || true
  sudo docker logout ghcr.io >/dev/null
  # The job refused a non-empty engine before starting. Only containers and
  # volumes created on this VM, and images/networks absent at entry, belong to it.
  if [[ "$(docker info --format '{{.Swarm.LocalNodeState}}')" == active ]]; then
    # Stop application services first. Let the installed stop unit wait for
    # stack networks while Swarm still has a manager to remove them.
    docker service ls --format '{{.Name}}' | awk '!/^ploydok_/' | xargs -r docker service rm >/dev/null
    if systemctl is-active --quiet ploydok.service; then
      sudo systemctl stop ploydok.service
    fi
    docker service ls -q | xargs -r docker service rm >/dev/null
    docker swarm leave --force >/dev/null
  fi
  docker ps -aq | xargs -r docker rm -fv >/dev/null
  docker volume ls -q | xargs -r docker volume rm >/dev/null
  comm -13 "$state/base-networks" <(docker network ls --filter scope=local -q --no-trunc | sort -u) |
    xargs -r docker network rm >/dev/null
  comm -13 "$state/base-images" <(docker image ls -aq --no-trunc | sort -u) |
    xargs -r docker image rm -f >/dev/null
  if [[ -f "$state/profile-loaded" ]]; then
    sudo apparmor_parser -R "$state/rootlesskit.profile"
    [[ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns)" == 1 ]]
    echo "Temporary RootlessKit profile removed, host restriction still enabled"
  fi
  docker system df
  [[ -z "$(docker ps -aq)" && -z "$(docker volume ls -q)" &&
     -z "$(comm -13 "$state/base-images" <(docker image ls -aq --no-trunc | sort -u))" &&
     "$(docker info --format '{{.Swarm.LocalNodeState}}')" == inactive ]]
  echo "No remaining test containers, Swarm services, volumes, BuildKit worker cache or images"
}

case "$1" in
  start) start_host ;;
  bootstrap)
    check_site "$E2E_WEB_URL" false
    bun scripts/release-fixture/bootstrap.ts
    check_site "$E2E_WEB_URL" true
    api="$(docker ps -q --filter label=com.docker.swarm.service.name=ploydok_api)"
    [[ -n "$api" && "$(docker inspect --format '{{.Config.Image}}' "$api")" == "$(sed -n 's/^PLOYDOK_API_IMAGE=//p' "$manifest")" ]]
    docker exec -i -e CI_GITLAB_READ_TOKEN -e E2E_TEST_EMAIL -e E2E_EXPECTED_PLATFORM_VERSION \
      -e E2E_GITLAB_REPO_FULL_NAME -e E2E_GITLAB_PROJECT_ID "$api" bun - < scripts/release-fixture/connect-gitlab.ts
    echo "Linked a single private GitLab project to the disposable owner"
    start_fresh ;;
  check)
    check_site "$E2E_WEB_URL" true
    check_site "$E2E_FRESH_WEB_URL" false ;;
  cleanup) cleanup ;;
  *) exit 2 ;;
esac
