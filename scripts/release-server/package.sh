#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

die() { echo "server package: $*" >&2; exit 2; }
[[ $# == 5 ]] || die 'expected VERSION ARCH COMMIT SOURCE_ENV OUTPUT_DIR'
version="$1" arch="$2" commit="$3" manifest="$4" out="$5"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?$ ]] || die 'invalid version'
[[ "$arch" == amd64 || "$arch" == arm64 ]] || die 'invalid architecture'
[[ "$commit" =~ ^[a-f0-9]{40}$ && -f "$manifest" ]] || die 'invalid commit or manifest'
root="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$out"
bundle="$out/ploydok-server-$version-linux-$arch.tar.gz"
[[ ! -e "$bundle" && ! -L "$bundle" ]] || die 'package already exists'
components=(api web agent adminer caddy)
declare -A refs
while IFS='=' read -r key ref || [[ -n "$key" ]]; do
  [[ "$key" =~ ^PLOYDOK_(API|WEB|AGENT|ADMINER|CADDY)_IMAGE$ ]] || die 'unexpected image key'
  component="${BASH_REMATCH[1],,}"
  [[ -z "${refs[$component]:-}" ]] || die "duplicate $component"
  repo="ghcr.io/dev-toolings/ploydok-$component"
  if [[ "$ref" != "$repo@"* || ! "${ref#*@}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    [[ -z "${CI:-}${GITHUB_ACTIONS:-}" && "$version" == 0.1.0-rc.local && "$ref" == "$repo:$version" ]] ||
      die "unverified reference for $component"
  fi
  refs[$component]="$ref"
done <"$manifest"
[[ "${#refs[@]}" == 5 ]] || die 'expected five images'

stage="$(mktemp -d "$out/.package.XXXXXXXX")"
tags=()
cleanup() {
  local tag status=$?
  for tag in "${tags[@]}"; do docker image rm "$tag" >/dev/null || status=1; done
  rm -rf -- "$stage"
  exit "$status"
}
trap cleanup EXIT
printf '%s\n' "$version" >"$stage/VERSION"
printf '%s\n' "$commit" >"$stage/COMMIT"
printf '%s\n' "$arch" >"$stage/ARCH"
for component in "${components[@]}"; do
  ref="${refs[$component]}"
  tag="ploydok-bundle/ploydok-$component:$commit-$arch"
  existing="$(docker image ls --quiet "$tag")"
  [[ -z "$existing" ]] || die "local tag already exists: $tag"
  docker image tag "$ref" "$tag"
  tags+=("$tag")
done
docker image save --platform "linux/$arch" "${tags[@]}" >"$stage/images.tar"
# Containerd's image inspect ID can identify the multi-platform index.
# The registry on the host needs each saved platform's config digest.
tar -xOf "$stage/images.tar" manifest.json >"$stage/manifest.json"
for i in "${!tags[@]}"; do
  config="$(jq -er --arg tag "${tags[$i]}" '
    select(length == 5) | .[] | select(.RepoTags == [$tag]) | .Config
  ' "$stage/manifest.json")" || die "missing saved tag ${tags[$i]}"
  [[ "$config" =~ ^blobs/sha256/([a-f0-9]{64})$ || "$config" =~ ^([a-f0-9]{64})\.json$ ]] ||
    die "invalid saved config for ${tags[$i]}"
  printf 'PLOYDOK_%s_IMAGE=sha256:%s\n' "${components[$i]^^}" "${BASH_REMATCH[1]}" >>"$stage/image-ids.env"
done
# Only reviewed host tools and tracked templates belong in a release.
mapfile -t templates < <(git -C "$root" ls-files -- installer/templates)
[[ "${#templates[@]}" -gt 0 ]] || die 'missing installer templates'
COPYFILE_DISABLE=1 tar -czf "$stage/package.tar.gz" \
  -C "$stage" VERSION ARCH COMMIT image-ids.env images.tar \
  -C "$root" install.sh installer/{install.sh,server-release,get-ploydok.sh,docker-engine,server-updates,server-security,ploydok-cli,ploydok-dr,migrate-stack-descriptor,ingress-handoff,verify-restored-platform,verify-release-images} \
  "${templates[@]}"
ln "$stage/package.tar.gz" "$bundle"
echo "Prepared $bundle"
