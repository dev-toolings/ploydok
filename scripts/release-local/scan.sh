#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Shared by the local builder and the VM 237 image reuse check.
trivy=aquasec/trivy:0.67.2

scan_release_image() {
  local directory="$1" input="$2" platform="$3"
  docker run --rm --user "$(id -u):$(id -g)" \
    -v "$directory:/release" "$trivy" image \
    --db-repository ghcr.io/aquasecurity/trivy-db:2,mirror.gcr.io/aquasec/trivy-db:2 \
    --no-progress --cache-dir /release/trivy-cache --platform "$platform" \
    --exit-code 1 --ignore-unfixed --severity CRITICAL --input "/release/$input"
}
