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
  quick() { bash -s -- --public-host=dashboard.test "$@" <"$root/install.sh"; }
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
  # An installed server is left alone, before its package is downloaded.
  echo '{}' >receipt
  sed "s#/opt/ploydok/updates/release#$tmp/receipt#" "$root/install.sh" >installed.sh
  reject bash installed.sh install --public-host=dashboard.test
  (bash installed.sh install --public-host=dashboard.test 2>&1 || true) | grep -Fq 'already installed'
  echo 'Stable one-line install and cleanup OK'
)

# One command on the host: operations reach ploydok-cli with their arguments.
printf '#!/bin/sh\necho "cli $*"\n' >bin/ploydok-cli
chmod +x bin/ploydok-cli
sed "s#/usr/local/bin/ploydok-cli#$tmp/bin/ploydok-cli#g" "$root/install.sh" >bin/ploydok
[[ "$(bash bin/ploydok uninstall --yes)" == 'cli uninstall --yes' ]]
[[ "$(bash bin/ploydok check-agent-pki --warn-days=30)" == 'cli check-agent-pki --warn-days=30' ]]
echo 'Single ploydok command OK'
echo "$version" >data/VERSION

cd data
echo fixture >install.sh
for file in install.sh get-ploydok.sh docker-engine server-updates server-security ploydok-cli ploydok-dr migrate-stack-descriptor \
  ingress-handoff verify-release-images verify-restored-platform templates/docker-stack.yml templates/ploydok-stop-stack.sh \
  templates/ploydok-{updates.socket,updates@.service,check.service,refresh.timer,refresh.service,apply@.service,ingress-recovery.service}; do
  echo fixture >"installer/$file"
done
printf '%040d\n' 1 >COMMIT
for component in api web agent caddy; do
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
rm installer/templates/ploydok-ingress-recovery.service
sed 's/^PLOYDOK_AGENT_IMAGE=.*/PLOYDOK_AGENT_IMAGE=sha256:'"$(printf '%064d' 2)"'/' image-ids.env >valid
mv valid image-ids.env
reject check
echo fixture >installer/templates/ploydok-ingress-recovery.service
check
echo 'Verified launcher and package refusal tests OK'

# The lock is tested on a copy: only the root check and the lock path change.
sed -e 's/"$EUID" == 0/1 == 1/' -e "s#/var/lock/ploydok-upgrade.lock#$tmp/upgrade.lock#" \
  "$root/installer/server-release" >installer/server-release-copy
(
  source installer/server-release-copy
  grep() { :; }
  flock() { return 1; }
  server_release install --version=1.2.3
) 2>/dev/null && rc=0 || rc=$?
[[ "$rc" == 75 ]]
echo 'Upgrade lock contention exit code OK'

# An install that never completed can be retried with its own data. Data of
# a completed installation is refused, whatever else is present.
(
  # shellcheck source=installer/server-release
  source "$root/installer/server-release"
  install_root="$tmp/opt" data_root="$tmp/lib" unfinished="$tmp/opt/.installing"
  mkdir -p "$data_root" installer/templates
  printf '    image: registry:2@sha256:%064d\n' 4 >installer/templates/docker-stack.yml
  swarm_state=active stack_services='' volume_present=''
  ss() { :; }
  curl() { :; }
  docker() {
    case "$*" in
      'info --format '*LocalNodeState*) echo "$swarm_state" ;;
      'service ls -q '*) echo "$stack_services" ;;
      'volume ls -q '*) echo "$volume_present" ;;
      'volume create '*) echo created >>"$tmp/volumes" ;;
      'run --rm -d '*) echo seed ;;
      *) return 2 ;;
    esac
  }
  refused() { if ("$@") >/dev/null 2>&1; then echo "accepted $*" >&2; exit 1; fi; }
  check_install
  [[ "$resume" == 0 && ! -e "$unfinished" ]]
  # An orphan volume without a marker has an unknown owner. Never adopt it.
  volume_present="$volume"
  refused start_seed
  [[ ! -e "$unfinished" ]]
  volume_present=''
  start_seed
  [[ -e "$unfinished" && "$volume_created" == 1 && "$(wc -l <"$tmp/volumes")" == 1 ]]
  for file in "$data_root/.env" "$data_root/master.key" "$install_root/docker-stack.yml"; do
    touch "$file"
    (check_install >/dev/null; [[ "$resume" == 1 ]])
    rm "$unfinished"
    refused check_install
    touch "$unfinished"
    rm "$file"
  done
  stack_services=api refused check_install
  mkdir "$install_root/updates"
  echo '{}' >"$install_root/updates/release"
  refused check_install
  rm "$install_root/updates/release"
  # The retry adopts the volume, and must not delete it if it fails too.
  check_install >/dev/null
  volume_present="$volume" volume_created=0
  start_seed
  [[ "$volume_created" == 0 && "$(wc -l <"$tmp/volumes")" == 1 ]]
)
echo 'Unfinished installation resume OK'

# The retry keeps every secret and certificate, and accepts a corrected host.
(
  export PLOYDOK_INSTALL_ROOT="$tmp/host"
  first="$tmp/first.env" env="$tmp/host/var/lib/ploydok/.env"
  attempt() (
    host="$1" resume="$2" fail_at="$3"
    # shellcheck source=installer/install.sh
    source "$root/installer/install.sh" --version=0.1.0-rc.2 --mode=coexist --yes "--public-host=$host"
    SERVER_INSTALL=1 SETUP_TOKEN_REQUIRED=1 IMAGE_REGISTRY=127.0.0.1:5000 RESUME_INSTALL="$resume"
    preflight() { :; }
    create_system_user() { :; }
    write_file() { local tmp_file; tmp_file="$(mktemp)"; cat >"$tmp_file"; install -D -m 0600 "$tmp_file" "$(real_path "$1")"; rm "$tmp_file"; }
    generate_agent_pki() { :; }
    prepare_runtime_transition() { :; }
    ensure_swarm() { if [[ "$fail_at" == swarm ]]; then die 'several nodes' 3; fi; }
    stage_server_images() { touch "$tmp/staged"; }
    write_templates() { die 'interrupted' 1; }
    openssl() {
      if [[ "$1" == rand ]]; then od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; return; fi
      echo "$1" >>"$tmp/openssl"
      while [[ $# -gt 0 ]]; do if [[ "$1" == -out ]]; then echo cert >"$2"; fi; shift; done
    }
    main
  )
  if (attempt wrong.test 0 swarm) >/dev/null 2>&1; then exit 1; fi
  [[ ! -e "$tmp/staged" && ! -e "$env" && ! -e "$tmp/host/usr/local/bin/ploydok" ]]
  if (attempt wrong.test 0 templates) >/dev/null 2>&1; then exit 1; fi
  [[ -e "$tmp/staged" ]]
  # A failed attempt leaves the commands that resume or remove it.
  [[ -x "$tmp/host/usr/local/bin/ploydok" && -x "$tmp/host/usr/local/bin/ploydok-cli" &&
     -x "$tmp/host/usr/local/lib/ploydok/server-updates" && ! -e "$tmp/host/etc/systemd" ]]
  cp "$env" "$first"
  calls="$(wc -l <"$tmp/openssl")"
  if (attempt right.test 1 templates) >/dev/null 2>&1; then exit 1; fi
  secrets='^(MASTER_KEY|SESSION_SECRET|DATABASE_URL|REDIS_URL|PLOYDOK_(PG_PASSWORD|REDIS_PASSWORD|METRICS_TOKEN|SETUP_TOKEN))='
  [[ "$(grep -cE "$secrets" "$first")" == 8 ]]
  cmp <(grep -E "$secrets" "$first" | sort) <(grep -E "$secrets" "$env" | sort)
  [[ "$(sed -n 's/^PLOYDOK_SETUP_TOKEN=//p' "$env")" == "$(<"$tmp/host/var/lib/ploydok/secrets/setup-token")" ]]
  grep -Fxq 'WEB_ORIGIN=https://right.test' "$env"
  if grep -Fq wrong.test "$env"; then exit 1; fi
  [[ "$(wc -l <"$tmp/openssl")" == "$calls" ]]
)
echo 'Resumed secrets and public address OK'

# An interruption between the certificates and their keys is repaired.
(
  export PLOYDOK_INSTALL_ROOT="$tmp/pki"
  source "$root/installer/install.sh" --version=0.1.0-rc.2 --mode=coexist --yes --public-host=dashboard.test
  openssl() {
    echo run >>"$tmp/pki-runs"
    while [[ $# -gt 0 ]]; do case "$1" in -out|-keyout) echo pem >"$2" ;; esac; shift; done
  }
  dir="$tmp/pki/var/lib/ploydok/pki"
  mkdir -p "$dir"
  for file in ca server client; do echo old >"$dir/$file.pem"; done
  echo old >"$dir/server.key"
  echo old >"$dir/client.key"
  generate_agent_pki >/dev/null
  [[ "$(<"$dir/client.key")" == pem && "$(<"$dir/client.pem")" == pem ]]
  runs="$(wc -l <"$tmp/pki-runs")"
  generate_agent_pki >/dev/null
  [[ "$(wc -l <"$tmp/pki-runs")" == "$runs" ]]
)
echo 'Interrupted agent PKI repair OK'

# The archive of a removed platform holds its master key.
(
  export PLOYDOK_INSTALL_ROOT="$tmp/gone"
  mkdir -p "$tmp/gone/var/lib/ploydok" "$tmp/gone/var/backups"
  echo secret >"$tmp/gone/var/lib/ploydok/master.key"
  systemctl() { :; }
  export -f systemctl
  umask 022
  bash "$root/installer/ploydok-cli" uninstall --yes >/dev/null
  archives=("$tmp"/gone/var/backups/ploydok-data-*.tar.gz)
  [[ "${#archives[@]}" == 1 && "$(stat -c %a "${archives[0]}")" == 600 ]]
)
echo 'Private uninstall archive OK'

# Before the first unit exists, systemctl refuses an unknown name. The removal
# must still finish, and a removed server must accept a new installation.
(
  export PLOYDOK_INSTALL_ROOT="$tmp/early"
  mkdir -p "$tmp/early"/{var/lib/ploydok,var/backups,etc/sudoers.d,opt/ploydok/updates}
  touch "$tmp/early/etc/sudoers.d/ploydok-docker"
  systemctl() { return 1; }
  export -f systemctl
  bash "$root/installer/ploydok-cli" uninstall --yes >/dev/null
  [[ ! -e "$tmp/early/etc/sudoers.d/ploydok-docker" && ! -e "$tmp/early/opt/ploydok/.installing" ]]
  echo '{}' >"$tmp/early/opt/ploydok/updates/release"
  touch "$tmp/early/var/lib/ploydok/.env"
  bash "$root/installer/ploydok-cli" uninstall --yes >/dev/null
  source "$root/installer/server-release"
  install_root="$tmp/early/opt/ploydok" data_root="$tmp/early/var/lib/ploydok" unfinished="$install_root/.installing"
  docker() { :; }
  check_install >/dev/null
  [[ "$resume" == 1 ]]
)
echo 'Early removal and reinstallation OK'

# The data of databases and applications keeps the owner of its container.
(
  data="$tmp/owned"
  mkdir -p "$data"/{volumes/db-1,app-volumes/app-1,pki}
  touch "$data/.env" "$data/volumes/db-1/PG_VERSION" "$data/pki/ca.key"
  printf '#!/bin/sh\necho "$*" >>"%s"\n' "$tmp/chowned" >"$tmp/bin/chown"
  chmod +x "$tmp/bin/chown"
  source "$root/installer/install.sh" --version=0.1.0-rc.2 --mode=coexist --yes --public-host=dashboard.test
  own_platform_data "$data"
  rm "$tmp/bin/chown"
  grep -Fxq "ploydok:ploydok $data $data/volumes $data/app-volumes" "$tmp/chowned"
  recursive="$(grep -e '^-R ' "$tmp/chowned")"
  [[ "$recursive" == *"$data/.env"* && "$recursive" == *"$data/pki"* && "$recursive" != *volumes* ]]
)
echo 'Workload data ownership OK'

# A resumed installation must not start on the configuration of the last one.
(
  source "$root/installer/install.sh" --version=0.1.0-rc.2 --mode=coexist --yes --public-host=dashboard.test
  docker() { return 1; }
  forget_caddy_config
  mkdir -p "$tmp/caddy-volume/caddy"
  touch "$tmp/caddy-volume/caddy/autosave.json"
  docker() { echo "$tmp/caddy-volume"; }
  forget_caddy_config
  [[ ! -e "$tmp/caddy-volume/caddy/autosave.json" ]]
)
echo 'Resumed Caddy configuration OK'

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
  data_root="$tmp/registry-lock"
  mkdir -p "$data_root/agent"
  flock() { echo "$*" >"$tmp/registry-flock"; [[ -z "${collecting:-}" ]]; }
  if (collecting=1 stage_server_images) >/dev/null 2>&1; then exit 1; fi
  [[ ! -e tag-present ]]
  stage_server_images
  [[ "$(<"$tmp/registry-flock")" == '-w 320 7' ]]
  (cleanup_release)
  [[ -f digest-present && ! -e bundle-present && ! -e tag-present ]]
)
echo 'Active digest retained after release cleanup'

# An upgrade keeps the running image set and the one it replaced, whatever
# their tags, and reports a registry it cannot read.
(
  # shellcheck source=installer/server-release
  source "$root/installer/server-release"
  components=(api)
  digest() { printf 'sha256:%064d' "$1"; }
  tag() { printf '%040d-amd64' "$1"; }
  server_images[api]="$registry/ploydok-api@$(digest 4)"
  previous_images[api]="$registry/ploydok-api@$(digest 2)"
  # Tag n holds image n, except tag 5: a reused image has several tags.
  jq -n --arg a "$(tag 1)" --arg b "$(tag 2)" --arg c "$(tag 3)" --arg d "$(tag 4)" --arg e "$(tag 5)" \
    '{tags: [$a, $b, $c, $d, $e, "custom"]}' >"$tmp/tags.json"
  curl() {
    local url="${*: -1}" n
    case "$*" in
      *tags/list) [[ -z "${registry_down:-}" ]] && cat "$tmp/tags.json" ;;
      *'-X DELETE'*) echo "${url##*/}" >>"$tmp/deleted" ;;
      *) n="${url##*/}" n="${n%-amd64}" n=$((10#$n)); [[ "$n" == 5 ]] && n=2
         printf 'HTTP/1.1 200 OK\r\nDocker-Content-Digest: %s\r\n' "$(digest "$n")" ;;
    esac
  }
  prune_server_images >/dev/null
  diff <(digest 1; echo; digest 3; echo) "$tmp/deleted"
  rm "$tmp/deleted"
  if registry_down=1 prune_server_images; then exit 1; fi
  # Without the previous image nothing is safe to remove.
  previous_images[api]=''
  if prune_server_images; then exit 1; fi
  [[ ! -e "$tmp/deleted" ]]
)
echo 'Old platform images removal OK'

# The Adminer image of older releases leaves the registry, then nothing fails
# once the repository is gone.
(
  # shellcheck source=installer/server-release
  source "$root/installer/server-release"
  printf '{"tags":["%040d-amd64","custom"]}' 1 >"$tmp/adminer-tags.json"
  curl() {
    case "$*" in
      *ploydok-adminer/tags/list) [[ -z "${gone:-}" ]] && cat "$tmp/adminer-tags.json" ;;
      *'-X DELETE'*) echo "${*: -1}" >>"$tmp/adminer-deleted" ;;
      *) printf 'Docker-Content-Digest: sha256:%064d\r\n' 7 ;;
    esac
  }
  remove_retired_image >/dev/null
  [[ "$(<"$tmp/adminer-deleted")" == "http://$registry/v2/ploydok-adminer/manifests/sha256:$(printf '%064d' 7)" ]]
  gone=1 remove_retired_image
  [[ "$(wc -l <"$tmp/adminer-deleted")" == 1 ]]
)
echo 'Retired Adminer image removal OK'

# Cache limits reach an installed host once, then restart nothing. Same setup as
# an upgrade: the real install.sh, without the settings of a new installation.
(
  export PLOYDOK_INSTALL_ROOT="$tmp/limits"
  cd "$root"
  # shellcheck source=installer/server-release
  source installer/server-release
  # shellcheck source=installer/install.sh
  source installer/install.sh --version=0.1.0-rc.local --yes
  config="$tmp/limits$data_root/config/buildkitd.toml"
  mkdir -p "$(dirname "$config")"
  echo 'maxUsedSpace = "3GB"' >"$config"
  wait_build_worker() { :; }
  docker() { echo "$*" >>"$tmp/restarts"; [[ -z "${restart_fails:-}" ]]; }
  if (restart_fails=1 refresh_build_cache_limits) 2>/dev/null; then exit 1; fi
  [[ "$(<"$config")" == 'maxUsedSpace = "3GB"' ]]
  refresh_build_cache_limits
  refresh_build_cache_limits
  cmp installer/templates/buildkitd.toml "$config"
  [[ "$(sort -u "$tmp/restarts")" == 'service update --force ploydok_buildkitd' && "$(wc -l <"$tmp/restarts")" == 2 ]]
)
echo 'Build cache limits refresh OK'
