#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
version='' push=0 stable=0 smoke=0
platform_csv=linux/amd64,linux/arm64
images=()
help() {
  cat <<'HELP'
Usage: release.sh --version VERSION [--image api|web|agent|caddy|adminer]...
                  [--root PATH] [--platform PLATFORMS] [--push] [--allow-stable] [--smoke-api]
Build and scan selected platforms, then optionally push all.
Default platforms: linux/amd64,linux/arm64 (CI).
Default: all five images. Requires Docker buildx; push also needs skopeo.
Registry login is the caller's job. No signing or Git operations are performed.
All temporary artifacts and the dedicated build cache are removed on exit.
HELP
}
log() { printf '\033[36m[release]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[release] %s\033[0m\n' "$*" >&2; exit 1; }
while (($#)); do
  case "$1" in
    --help|-h) help; exit 0 ;;
    --version|--root|--image|--platform)
      (($# >= 2)) || die "missing value for $1"
      case "$1" in
        --version) version="$2" ;;
        --root) root="$2" ;;
        --platform) platform_csv="$2" ;;
        --image) images+=("${2#ploydok-}") ;;
      esac
      shift 2 ;;
    --push) push=1; shift ;;
    --allow-stable) stable=1; shift ;;
    --smoke-api) smoke=1; shift ;;
    *) die "unknown argument: $1" ;;
  esac
done
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]] || die 'use a semantic version'
[[ "$version" == *-* || "$stable" == 1 ]] || die 'stable versions require --allow-stable'
((${#images[@]})) || images=(api web agent caddy adminer)
for image in "${images[@]}"; do
  case "$image" in api|web|agent|caddy|adminer) ;; *) die "unknown image: $image" ;; esac
done
[[ "$platform_csv" =~ ^linux/(amd64|arm64)(,linux/(amd64|arm64))*$ ]] || die 'platform must be linux/amd64 and/or linux/arm64'
IFS=',' read -r -a platforms <<< "$platform_csv"
if ((smoke)); then
  [[ ",$platform_csv," == *,linux/amd64,* ]] || die '--smoke-api requires linux/amd64'
fi
command -v docker >/dev/null || die 'docker is required'
if ((push)); then command -v skopeo >/dev/null || die 'skopeo is required for --push'; fi
root="$(cd "$root" && pwd)"
preview="${PLOYDOK_LOCAL_BUNDLE_DIR:-}"
export_dir="${PLOYDOK_PVE_EXPORT_DIR:-}"
if [[ -n "$export_dir" ]]; then
  [[ -z "$preview${CI:-}${GITHUB_ACTIONS:-}" && "$push" == 0 && "$smoke" == 0 &&
     "$version" == 0.1.0-rc.local && "$platform_csv" == linux/amd64 &&
     "$export_dir" == /* && -d "$export_dir" ]] ||
    die 'VM 237 exports require a private local amd64 staging directory and no push'
fi
if [[ -n "$preview" ]]; then
  [[ "$push" == 0 && "$version" == 0.1.0-rc.local && ${#platforms[@]} == 1 &&
     "${images[*]}" == "api web agent caddy adminer" && "$preview" == /* ]] ||
    die 'local bundles require all five images, one platform, 0.1.0-rc.local, an absolute output directory and no push'
  command -v jq >/dev/null || die 'jq is required for server bundles'
fi
# shellcheck source=scripts/release-local/scan.sh
source "$(dirname "${BASH_SOURCE[0]}")/scan.sh"
tmp="$(mktemp -d)"
builder="ploydok-release-$(date +%s)-$$"
trivy_new=0
docker image inspect "$trivy" >/dev/null 2>&1 || trivy_new=1
local_tags=()
cleanup() {
  status=$?
  trap - EXIT INT TERM
  set +e
  log 'Removing task images, archives, Trivy cache and dedicated builder cache'
  for tag in "${local_tags[@]}"; do docker image rm "$tag"; done
  docker buildx prune --builder "$builder" -af
  docker buildx rm "$builder"
  ((trivy_new)) && docker image rm "$trivy"
  # Trivy runs as the invoking uid, so its cache remains removable.
  rm -rf "$tmp"
  log 'Disk usage after cleanup (KiB)'
  df -kP "$root"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
log 'Disk usage before build (KiB)'
df -kP "$root"
docker buildx create --name "$builder" --driver docker-container >/dev/null
build_version="candidate-$(git -C "$root" rev-parse HEAD)"
for image in "${images[@]}"; do
  context="$root"
  case "$image" in
    api|web) dockerfile="$root/apps/$image/Dockerfile" ;;
    agent) dockerfile="$root/agent/Dockerfile.prod" ;;
    caddy|adminer) context="$root/infra/$image"; dockerfile="$context/Dockerfile" ;;
  esac
  target="ghcr.io/dev-toolings/ploydok-$image:$version"
  log "Building $target for $platform_csv"
  docker buildx build --builder "$builder" --pull \
    --platform "$platform_csv" --file "$dockerfile" \
    --build-arg "PLOYDOK_BUILD_VERSION=$build_version" \
    --provenance=mode=max --sbom=true --tag "$target" \
    --output "type=oci,dest=$tmp/$image.tar" "$context"
  # Trivy 0.67 accepts OCI layouts as directories, not OCI tar archives.
  mkdir -p "$tmp/$image-oci"
  tar -xf "$tmp/$image.tar" -C "$tmp/$image-oci"
  for platform in "${platforms[@]}"; do
    log "Scanning $image $platform"
    scan_release_image "$tmp" "$image-oci" "$platform"
    log "PASS $image $platform"
  done
  if [[ "$image" == api && "$smoke" == 1 ]]; then
    tag="ploydok-release-smoke:$builder"
    local_tags+=("$tag")
    docker buildx build --builder "$builder" --platform linux/amd64 \
      --file "$dockerfile" --build-arg "PLOYDOK_BUILD_VERSION=$build_version" \
      --tag "$tag" --load "$context"
    docker run --rm "$tag" bun --version
    docker run --rm --network none -e NODE_ENV=test "$tag" bun -e '
      await import("./src/index.ts");
      await import("drizzle-orm/postgres-js/migrator");
      await import("@ploydok/shared");
      await import("@ploydok/agent-proto");
      const fs = await import("node:fs");
      if (!fs.existsSync("/app/packages/db/migrations/meta/_journal.json")) throw Error("missing migrations");
      if (fs.readdirSync("/app/node_modules/.bun").some(n => n.startsWith("esbuild@") || n.startsWith("@esbuild+"))) throw Error("esbuild shipped");
      console.log("API runtime imports and migrations PASS");
      process.exit(0);'
  fi
done
if [[ -n "$export_dir" ]]; then
  # Hand off only the selected, scanned OCI files. The guest assembles all five.
  for image in "${images[@]}"; do
    [[ ! -e "$export_dir/$image.tar" ]] || die "archive already exists: $image"
    mv "$tmp/$image.tar" "$export_dir/$image.tar"
  done
fi
if [[ -n "$preview" ]]; then
  # Load exactly the scanned archives. Never overwrite an existing local tag.
  for image in "${images[@]}"; do
    target="ghcr.io/dev-toolings/ploydok-$image:$version"
    [[ -z "$(docker image ls --quiet "$target")" ]] || die "local tag already exists: $target"
    docker image load --input "$tmp/$image.tar"
    local_tags+=("$target")
    printf 'PLOYDOK_%s_IMAGE=%s\n' "${image^^}" "$target" >>"$tmp/sources.env"
  done
  bash "$root/scripts/release-server/package.sh" "$version" "${platform_csv#linux/}" \
    "${build_version#candidate-}" "$tmp/sources.env" "$preview"
fi
if ((push)); then
  # Preflight every immutable tag before publishing any image. Registry reads
  # fail closed except for an explicit manifest-not-found response.
  for image in "${images[@]}"; do
    target="ghcr.io/dev-toolings/ploydok-$image:$version"
    digest="sha256:$(skopeo inspect --raw "oci-archive:$tmp/$image.tar" | sha256sum | cut -d' ' -f1)"
    if docker buildx imagetools inspect "$target" >"$tmp/remote" 2>"$tmp/error"; then
      current="$(awk '$1 == "Digest:" {print $2; exit}' "$tmp/remote")"
      [[ "$current" == "$digest" ]] || die "refusing to overwrite $target ($current != $digest)"
    else
      grep -Eqi 'manifest unknown|not found' "$tmp/error" || die "cannot verify remote tag $target"
    fi
  done
  for image in "${images[@]}"; do
    target="ghcr.io/dev-toolings/ploydok-$image:$version"
    log "Pushing scanned archive to $target"
    skopeo copy --all --preserve-digests \
      --authfile "${DOCKER_CONFIG:-$HOME/.docker}/config.json" \
      "oci-archive:$tmp/$image.tar" "docker://$target"
  done
else
  log 'All selected images passed; no push requested'
fi
