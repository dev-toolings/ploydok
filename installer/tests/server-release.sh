#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
export PATH="$tmp/bin:$PATH" fixture="$tmp"
mkdir -p bin data/installer/templates
printf '#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else echo x86_64; fi\n' >bin/uname
printf '#!/bin/sh\nexec "$@"\n' >bin/sudo
touch bin/flock
export root expected_version=0.1.0-rc.2
cat >bin/curl <<'SH'
#!/usr/bin/env bash
set -eu
file="${@: -1}"
repo=https://github.com/dev-toolings/ploydok
if [[ "$file" == "$repo/releases/latest" ]]; then
  [[ "$*" == *'%{redirect_url}'* ]]
  echo "${redirect-$repo/releases/tag/v$expected_version}"
  exit
fi
if [[ "$*" == *"$repo/releases/download/v$expected_version/get-ploydok.sh -o "* ]]; then
  echo "$file" >"$fixture/launcher-path"
  cat "$root/installer/get-ploydok.sh" >"$file"
  if [[ -e "$fixture/tamper" ]]; then echo 'touch "$fixture/ran"' >>"$file"; fi
  exit
fi
[[ "$file" == ploydok-server-"$expected_version"-linux-amd64.tar.gz* ]]
[[ "$*" == *"$repo/releases/download/v$expected_version/$file "* ]]
if [[ "$file" == *.json ]]; then echo bundle >"$file"; else cat "$fixture/archive" >"$file"; fi
SH
cat >bin/cosign <<'SH'
#!/usr/bin/env bash
set -eu
[[ "$1" == verify-blob && -s "$2" && "$3" == --bundle && -s "$4" ]]
[[ "$5" == --certificate-identity && "$6" == https://github.com/dev-toolings/ploydok/.github/workflows/release-images.yml@refs/tags/v"$expected_version" ]]
[[ "$7" == --certificate-oidc-issuer && "$8" == https://token.actions.githubusercontent.com ]]
[[ "${reject_signature:-0}" == 0 ]]
SH
chmod +x bin/*
cat >data/installer/server-release <<'SH'
echo "$*" > "$fixture/ran"
SH
version="$expected_version"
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

# Pipe the real entry point into Bash as shown in the quick start.
(
  export expected_version=1.2.3
  echo "$expected_version" >data/VERSION
  archive
  quick() { bash -s -- --public-host=dashboard.test "$@" <"$root/installer/quickstart.sh"; }
  redirect=https://github.com/dev-toolings/ploydok/releases reject quick
  redirect=https://github.com/dev-toolings/ploydok/releases/tag/v1.2.3-rc.1 reject quick
  redirect=https://example.org/releases/tag/v1.2.3 reject quick
  reject quick --public-host=https://dashboard.test
  reject quick --mode=takeover
  [[ ! -e launcher-path ]]
  touch tamper
  reject quick
  [[ ! -e "$(<launcher-path)" ]]
  rm tamper
  reject_signature=1 reject quick
  quick --mode=coexist
  grep -Fxq 'install --version=1.2.3 --public-host=dashboard.test --mode=coexist' ran
  [[ ! -e "$(<launcher-path)" ]]
  rm ran
  echo 'Stable quick start and cleanup OK'
)
echo "$version" >data/VERSION

cd data
for file in install.sh get-ploydok.sh quickstart.sh server-updates ploydok-cli ploydok-dr migrate-stack-descriptor \
  ingress-handoff verify-release-images verify-restored-platform templates/docker-stack.yml templates/ploydok-stop-stack.sh \
  templates/ploydok-{updates.socket,updates@.service,check.service,refresh.timer,refresh.service,apply@.service}; do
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
