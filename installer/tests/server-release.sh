#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
export PATH="$tmp/bin:$PATH" fixture="$tmp"
mkdir -p bin data/installer/templates
printf '#!/bin/sh\necho x86_64\n' >bin/uname
cat >bin/curl <<'SH'
#!/usr/bin/env bash
set -eu
file="${@: -1}"
[[ "$file" == ploydok-server-0.1.0-rc.2-linux-amd64.tar.gz* ]]
[[ "$*" == *"https://github.com/dev-toolings/ploydok/releases/download/v0.1.0-rc.2/$file "* ]]
if [[ "$file" == *.json ]]; then echo bundle >"$file"; else cat "$fixture/archive" >"$file"; fi
SH
cat >bin/cosign <<'SH'
#!/usr/bin/env bash
set -eu
[[ "$1" == verify-blob && -s "$2" && "$3" == --bundle && -s "$4" ]]
[[ "$5" == --certificate-identity && "$6" == https://github.com/dev-toolings/ploydok/.github/workflows/release-images.yml@refs/tags/v0.1.0-rc.2 ]]
[[ "$7" == --certificate-oidc-issuer && "$8" == https://token.actions.githubusercontent.com ]]
[[ "${reject_signature:-0}" == 0 ]]
SH
chmod +x bin/*
cat >data/installer/server-release <<'SH'
echo "$*" > "$fixture/ran"
SH
version=0.1.0-rc.2
echo "$version" >data/VERSION
echo amd64 >data/ARCH
archive() { tar -C data -czf "$tmp/archive" VERSION ARCH installer; }
launch() { bash "$root/installer/get-ploydok.sh" install "--version=$1" --public-host=dashboard.test; }
reject() {
  if "$@" >/dev/null 2>&1 || [[ -e "$fixture/ran" ]]; then echo "release accepted incorrectly" >&2; exit 1; fi
}
archive
reject_signature=1 reject launch "$version"
reject launch edge
reject launch 0.1.0-rc.local
echo arm64 >data/ARCH
archive
reject launch "$version"
echo amd64 >data/ARCH
echo 0.1.0 >data/VERSION
archive
reject launch "$version"
echo "$version" >data/VERSION
archive
launch "$version"
grep -Fxq "install --version=$version --public-host=dashboard.test" ran
rm ran

cd data
for file in install.sh get-ploydok.sh ploydok-cli ploydok-dr migrate-stack-descriptor \
  ingress-handoff verify-release-images verify-restored-platform templates/docker-stack.yml templates/ploydok-stop-stack.sh; do
  echo fixture >"installer/$file"
done
printf '%040d\n' 1 >COMMIT
for component in api web agent adminer caddy; do
  printf 'PLOYDOK_%s_IMAGE=sha256:%064d\n' "${component^^}" 2 >>image-ids.env
  printf 'ploydok-bundle/ploydok-%s:%040d-amd64\n' "$component" 1 >>tags
done
jq -Rn --arg id "$(printf '%064d' 2)" \
  '[inputs | {RepoTags:[.], Config:("blobs/sha256/" + $id)}]' <tags >manifest.json
tar -cf images.tar manifest.json
check() (
  # shellcheck source=installer/server-release
  source "$root/installer/server-release"
  arch=amd64
  check_contents
)
check
rm installer/templates/ploydok-stop-stack.sh
reject check
echo fixture >installer/templates/ploydok-stop-stack.sh
sed 's/ploydok-web/ploydok-other/' manifest.json >bad
mv bad manifest.json
tar -cf images.tar manifest.json
reject check
sed 's/ploydok-other/ploydok-web/' manifest.json >valid
mv valid manifest.json
tar -cf images.tar manifest.json
sed 's/^PLOYDOK_AGENT_IMAGE=.*/PLOYDOK_AGENT_IMAGE=invalid/' image-ids.env >bad
mv bad image-ids.env
reject check
echo 'Verified launcher and package refusal tests OK'

# Docker with containerd drops a repository's digest when its last tag is
# removed. A running task then prevents removal of the final bundle tag.
(
  # shellcheck source=installer/server-release
  source "$root/installer/server-release"
  components=(api)
  action=upgrade arch=amd64 commit="$(<COMMIT)"
  manifest="$tmp/images.env"
  configs[api]="$(printf 'sha256:%064d' 2)"
  bundle="ploydok-bundle/ploydok-api:$commit-$arch"
  local_tag="$registry/ploydok-api:$commit-$arch"
  published="$registry/ploydok-api@${configs[api]}"
  curl() { printf '{"config":{"digest":"%s"}}\n' "${configs[api]}"; }
  docker() {
    case "$*" in
      'image push --help'|'image ls --quiet '*) ;;
      'image load --input images.tar') touch bundle-present ;;
      'image inspect -f '*) echo linux/amd64 ;;
      "image tag $bundle $local_tag") touch tag-present ;;
      "image push $local_tag") echo "tag: digest: ${configs[api]}" ;;
      "pull $published") touch digest-present ;;
      "image inspect $local_tag") test -f tag-present ;;
      "image inspect $bundle") test -f bundle-present ;;
      "image rm $local_tag") rm -f tag-present digest-present ;;
      "image rm $bundle")
        [[ -f digest-present || -f tag-present ]] || return 1
        rm bundle-present ;;
      *) return 2 ;;
    esac
  }
  stage_server_images
  (cleanup_release)
  [[ -f digest-present && ! -e bundle-present && ! -e tag-present ]]
)
echo 'Active digest retained after release cleanup'
