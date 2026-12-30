#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
workflow="$root/.github/workflows/release-images.yml"
commit=0123456789abcdef0123456789abcdef01234567
version=0.1.0-rc.1

# Exercise the exact policy used for all five build and promotion jobs.
sed -n '/^  gate-policy:/,/^  quality:/p' "$workflow" |
  sed -n '/^        run: |$/,/^$/p' | sed '1d' >"$tmp/policy.sh"
policy() {
  : >"$tmp/policy.out"
  GITHUB_OUTPUT="$tmp/policy.out" GITHUB_SHA="$commit" SKIP_REQUESTED=false \
    EVENT_NAME="$1" RELEASE_REF="$2" RELEASE_VERSION="$3" bash "$tmp/policy.sh"
  grep -Fxq "version=$4" "$tmp/policy.out"
  grep -Fxq "alias=$5" "$tmp/policy.out"
}
policy push refs/tags/v0.1.0-rc.1 '' 0.1.0-rc.1 ''
policy push refs/tags/v1.2.3 '' 1.2.3 latest
policy push refs/heads/main '' main-0123456 edge
policy workflow_dispatch refs/heads/main 1.2.3 1.2.3 ''
if EVENT_NAME=push GITHUB_OUTPUT="$tmp/policy.out" SKIP_REQUESTED=false \
  RELEASE_REF=refs/tags/vbad RELEASE_VERSION='' bash "$tmp/policy.sh" 2>/dev/null; then
  echo 'accepted invalid release tag' >&2
  exit 1
fi
grep -Fq "if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')" "$workflow"
grep -Fq -- '--prerelease --latest=false' "$workflow"
if grep -Fq -- '--clobber' "$workflow"; then exit 1; fi

# Render the exact release notes with a local stand-in for the GitHub CLI.
(
  export RUNNER_TEMP="$tmp" VERSION="$version" GITHUB_REF_NAME="v$version"
  mkdir "$tmp/ploydok-assets"
  echo 'echo "$*" > "$RUNNER_TEMP/called"' >"$tmp/input"
  sha256sum "$tmp/input" >"$tmp/ploydok-assets/get-ploydok.sh.sha256"
  gh() {
    [[ "$1 $2 $3" == "release create v$version" && "$*" == *"--prerelease --latest=false"* ]]
    while [[ "$1" != --notes ]]; do shift; done
    printf '%s\n' "$2" >"$tmp/notes"
  }
  awk '
    /^      - name: Publish new signed release assets/ { publish = 1 }
    publish && /^        run: \|$/ { script = 1; next }
    script && NF && !/^          / { exit }
    script { sub(/^          /, ""); print }
  ' "$workflow" >"$tmp/release.sh"
  source "$tmp/release.sh"
  sed -n '/^```bash$/,/^```$/p' "$tmp/notes" | sed '1d;$d' >"$tmp/cmd"
  curl() {
    [[ "$*" == *"/releases/download/v$version/get-ploydok.sh"* ]] || return 1
    cat "$tmp/input" >"${@: -1}"
  }
  sudo() { [[ "$1" == bash ]] && "$@"; }
  source "$tmp/cmd" >/dev/null
  grep -Fxq "install --version=$version --public-host=dashboard.example.org" "$tmp/called"
  rm "$tmp/called"
  echo 'echo tampered' >>"$tmp/input"
  if (source "$tmp/cmd") >/dev/null 2>&1 || [[ -e "$tmp/called" ]]; then exit 1; fi
)

# A separate fixture permits testing missing host tools with no edits to the checkout.
mkdir -p "$tmp"/{scripts/release-server,installer/templates,bin,out}
cp "$root/scripts/release-server/package.sh" "$tmp/scripts/release-server/"
cd "$tmp"
echo fixture >install.sh
for file in install.sh server-release get-ploydok.sh docker-engine server-updates server-security ploydok-cli ploydok-dr migrate-stack-descriptor \
  ingress-handoff verify-restored-platform verify-release-images templates/docker-stack.yml; do
  echo fixture >"installer/$file"
done
git init -q
git add installer/templates/docker-stack.yml
touch installer/templates/untracked
export PATH="$tmp/bin:$PATH" FAKE_DIR="$tmp" FAKE_ARCH=amd64
unset CI GITHUB_ACTIONS
cat >bin/docker <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
case "$1 $2" in
  'image ls') [[ ! -e "$FAKE_DIR/occupied" ]] || echo existing ;;
  'image tag') echo "$4" >>"$FAKE_DIR/tags" ;;
  'image rm') echo "$3" >>"$FAKE_DIR/removed" ;;
  'image save')
    [[ "$3" == --platform && "$4" == "linux/$FAKE_ARCH" && $# == 9 ]]
    [[ ! -e "$FAKE_DIR/fail-save" ]]
    printf '%s\n' "${@:5}" | jq -Rn --arg id "$(printf '%064d' 2)" \
      '[inputs | {RepoTags:[.], Config:("blobs/sha256/" + $id)}]' >manifest.json
    if [[ -e "$FAKE_DIR/wrong-tag" ]]; then sed 's/ploydok-api/other/' manifest.json >bad; mv bad manifest.json; fi
    tar -cf - manifest.json ;;
  *) exit 88 ;;
esac
SH
chmod +x bin/docker
for component in api web agent adminer caddy; do
  printf 'PLOYDOK_%s_IMAGE=ghcr.io/dev-toolings/ploydok-%s@sha256:%064d\n' \
    "${component^^}" "$component" 1 >>sources
done
package() { bash scripts/release-server/package.sh "$1" "$FAKE_ARCH" "$commit" "$2" out; }
reject() {
  if package "$1" "$2" >/dev/null 2>&1; then echo "accepted invalid $2" >&2; exit 1; fi
  [[ -z "$(ls -A out)" ]]
}
head -n4 sources >incomplete
reject "$version" incomplete
cat sources sources >duplicate
reject "$version" duplicate
sed 's/ploydok-api@/ploydok-web@/' sources >wrong
reject "$version" wrong
sed 's/@sha256:.*/:0.1.0-rc.local/' sources >local
reject "$version" local
CI=true reject 0.1.0-rc.local local
CI=1 reject 0.1.0-rc.local local
touch occupied
reject "$version" sources
[[ ! -e removed ]]
rm occupied
touch fail-save
reject "$version" sources
cmp tags removed
rm fail-save
touch wrong-tag
reject "$version" sources
cmp tags removed
rm wrong-tag
mv installer/verify-release-images missing
reject "$version" sources
cmp tags removed
mv missing installer/verify-release-images
for FAKE_ARCH in amd64 arm64; do
  package "$version" sources
  bundle="out/ploydok-server-$version-linux-$FAKE_ARCH.tar.gz"
  if package "$version" sources >/dev/null 2>&1; then echo 'overwrote a package' >&2; exit 1; fi
  mkdir "$FAKE_ARCH"
  tar -xzf "$bundle" -C "$FAKE_ARCH"
  [[ "$(<"$FAKE_ARCH/COMMIT")" == "$commit" && "$(<"$FAKE_ARCH/VERSION")" == "$version" &&
     "$(<"$FAKE_ARCH/ARCH")" == "$FAKE_ARCH" ]]
  [[ -s "$FAKE_ARCH/installer/server-release" && -s "$FAKE_ARCH/installer/get-ploydok.sh" &&
     -s "$FAKE_ARCH/installer/templates/docker-stack.yml" && ! -e "$FAKE_ARCH/installer/templates/untracked" ]]
  for component in api web agent adminer caddy; do
    tar -xOf "$FAKE_ARCH/images.tar" manifest.json | jq -r '.[].RepoTags[]' |
      grep -Fxq "ploydok-bundle/ploydok-$component:$commit-$FAKE_ARCH"
    grep -Fxq "$(printf 'PLOYDOK_%s_IMAGE=sha256:%064d' "${component^^}" 2)" "$FAKE_ARCH/image-ids.env"
  done
  cmp tags removed
  rm "$bundle"
done
package 0.1.0-rc.local local
cmp tags removed
echo 'server package tests OK'
