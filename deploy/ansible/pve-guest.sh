#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Executed via the QEMU guest agent, never on a fresh machine.
set -Eeuo pipefail
umask 077
images=(api web agent caddy adminer)
registry=127.0.0.1:5000
accept='Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'

fail() { echo "VM 237: $*" >&2; exit 1; }

active() {
  docker service inspect --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' "ploydok_$1"
}

inventory() {
  local image ref base tags tag headers
  for image in "${images[@]}"; do
    ref="$(active "$image")"
    [[ "$ref" == "$registry/ploydok-$image@"* && "${ref#*@}" =~ ^sha256:[a-f0-9]{64}$ ]] ||
      fail "unrecognized $image reference"
    [[ "$(docker image inspect -f '{{.Os}}/{{.Architecture}}' "$ref")" == linux/amd64 ]] ||
      fail "wrong platform for $image"
    if [[ "$image" == caddy ]]; then
      [[ "$(docker inspect -f '{{.Config.Image}} {{.State.Running}}' ploydok-caddy)" == "$ref true" ]] ||
        fail 'ingress is not serving the declared image'
    fi
    # server-release tags every component with COMMIT-ARCH. The API version
    # alone cannot identify the web revision after a web-only deployment.
    base="http://$registry/v2/ploydok-$image"
    tags="$(curl -q --noproxy '*' -fsS "$base/tags/list" | jq -r '.tags[]?')"
    printf '%s %s' "$image" "$ref"
    while read -r tag; do
      [[ "$tag" =~ ^[a-f0-9]{40}-amd64$ ]] || continue
      headers="$(curl -q --noproxy '*' -fsSI -H "$accept" "$base/manifests/$tag")"
      if grep -Fixq "Docker-Content-Digest: ${ref#*@}" <<<"${headers//$'\r'/}"; then
        printf ' %s' "${tag%-amd64}"
      fi
    done <<<"$tags"
    printf '\n'
  done
  # Written last by a completed upgrade. A host without one gets the installer.
  jq -r '"receipt \(.commit)"' /opt/ploydok/updates/release 2>/dev/null || true
}

check_base() {
  local image
  for image in "${images[@]}"; do
    [[ "$(active "$image")" == "$(<"prior/$image")" ]] || fail "$image changed during packaging"
  done
}

assemble() {
  local image tag ref present
  source scripts/release-local/scan.sh
  mkdir scan
  for image in "${images[@]}"; do
    tag="ghcr.io/dev-toolings/ploydok-$image:0.1.0-rc.local"
    present="$(docker image ls --quiet "$tag")"
    [[ -z "$present" ]] || fail "staging tag already exists: $tag"
    if [[ -f "$image.tar" ]]; then
      # The controller already scanned this exact OCI archive.
      tar -xOf "$image.tar" index.json | jq -e --arg tag "$tag" \
        '.manifests | length == 1 and .[0].annotations["io.containerd.image.name"] == $tag' >/dev/null ||
        fail "unexpected OCI tag for $image"
      docker image load --input "$image.tar"
    else
      ref="$(<"prior/$image")"
      docker image save --platform linux/amd64 -o scan/image.tar "$ref"
      if ! docker image inspect "$trivy" >/dev/null 2>&1; then remove_trivy=1; fi
      scan_release_image "$PWD/scan" image.tar linux/amd64
      echo "PASS reused $image linux/amd64"
      rm scan/image.tar
      docker image tag "$ref" "$tag"
    fi
    staged+=("$tag")
    printf 'PLOYDOK_%s_IMAGE=%s\n' "${image^^}" "$tag" >>sources.env
  done
  # package.sh enumerates tracked templates. Only git-archived files from
  # the selected commit enter this disposable index.
  git init -q
  git add -f -- installer/templates
  bash scripts/release-server/package.sh 0.1.0-rc.local amd64 "$commit" "$PWD/sources.env" "$PWD"
  mkdir package
  tar -xzf ploydok-server-0.1.0-rc.local-linux-amd64.tar.gz -C package
}

verify() {
  local image ref actual expected
  for image in "${images[@]}"; do
    ref="$(active "$image")"
    if [[ ! -f "$image.tar" && "$ref" != "$(<"prior/$image")" ]]; then
      fail "reused $image digest changed"
    fi
    # A Docker image ID can be an index. Compare the platform config instead.
    actual="$(curl -q --noproxy '*' -fsS -H "$accept" \
      "http://$registry/v2/ploydok-$image/manifests/${ref#*@}" | jq -er .config.digest)"
    expected="$(awk -F= -v key="PLOYDOK_${image^^}_IMAGE" '$1 == key {print $2}' package/image-ids.env)"
    [[ "$actual" == "$expected" ]] || fail "$image config differs from the package"
    echo "Verified $image ${ref#*@}"
  done
}

cleanup() {
  local status=$? tag
  trap - EXIT
  for tag in "${staged[@]}"; do docker image rm "$tag" >/dev/null || status=1; done
  if (( remove_trivy )); then docker image rm "$trivy" >/dev/null || status=1; fi
  rm -rf -- "$work"
  df -kP /var/tmp
  exit "$status"
}

# Accept one connection, from the controller only.
receive() {
  timeout 900 python3 -c '
import socket, sys
with socket.create_server(("", int(sys.argv[2]))) as server, open("delivery.tar", "wb") as out:
    server.settimeout(120)
    while True:
        conn, peer = server.accept()
        if peer[0] == sys.argv[1]:
            break
        conn.close()
    conn.settimeout(180)
    while chunk := conn.recv(1 << 20):
        out.write(chunk)
' "$1" "$2" || fail 'the package was not received'
}

upgrade() {
  commit="$1"
  staged=()
  remove_trivy=0
  df -kP /var/tmp
  work="$(mktemp -d /var/tmp/ploydok-pve.XXXXXXXX)"
  trap cleanup EXIT
  cd "$work"
  receive "$3" "$4"
  printf '%s  delivery.tar\n' "$2" | sha256sum -c -
  tar -xf delivery.tar
  rm delivery.tar
  check_base
  assemble
  check_base
  (cd package && bash installer/server-release upgrade --version=0.1.0-rc.local)
  verify
}

if [[ -z "${BASH_SOURCE[0]:-}" || "${BASH_SOURCE[0]}" == "$0" ]]; then
  [[ "$(hostname -s)" == ploydok-prod-01 && "$(uname -m)" == x86_64 &&
     -f /opt/ploydok/docker-stack.yml && -x /usr/local/lib/ploydok/get-ploydok.sh &&
     "$(docker info --format '{{.Swarm.Nodes}}')" == 1 ]] || fail 'unexpected target'
  if [[ "$1" == inspect ]]; then
    inventory
  elif [[ "$1" == upgrade && "$2" =~ ^[a-f0-9]{40}$ && "$3" =~ ^[a-f0-9]{64}$ &&
          "$4" =~ ^[0-9.]+$ && "$5" =~ ^2[0-9]{4}$ ]]; then
    upgrade "$2" "$3" "$4" "$5"
  else
    fail 'invalid deployment'
  fi
fi
