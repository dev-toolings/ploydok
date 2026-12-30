#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# One file, two uses: `curl .../install.sh | bash` on a new server, then the
# `ploydok` command that the installation leaves on the host.
# Run as the operator. Only the checksum-pinned launcher needs root.
set -Eeuo pipefail
umask 077

die() { printf 'Ploydok: %s\n' "$*" >&2; exit 2; }

install_server() {
  local repo=https://github.com/dev-toolings/ploydok
  local sha=743ea40c94dbb396a9b4f9bda40c4d1f7f831f2874ba354c3c12f2fbc15015ca
  local host='' latest version='' option
  local -a options=() elevate=()
  for option in "$@"; do
    case "$option" in
      --public-host=*) host="${option#*=}" ;;
      --version=*) version="${option#*=}"; [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'expected --version=X.Y.Z' ;;
      --mode=coexist) options+=("$option") ;;
      *) die 'usage: ploydok install [--version=X.Y.Z] [--public-host=dashboard.example.org] [--mode=coexist]' ;;
    esac
  done
  for cmd in curl sha256sum tar flock; do
    command -v "$cmd" >/dev/null || die "install $cmd first"
  done
  [[ "$(uname -s)" == Linux ]] || die 'use a Linux server with systemd'
  if (( EUID != 0 )); then
    command -v sudo >/dev/null || die 'install sudo or run as root'
    elevate=(sudo)
  fi

  echo '[1/3] Selecting a stable Ploydok release'
  if [[ -z "$version" ]]; then
    latest="$(curl -q --proto '=https' -fsS -o /dev/null -w '%{redirect_url}' "$repo/releases/latest")" ||
      die "could not query $repo/releases"
    version="${latest#"$repo/releases/tag/v"}"
    [[ "$latest" != "$version" && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
      die "no stable release found. Check $repo/releases for version-specific instructions."
  fi
  latest="$repo/releases/tag/v$version"
  # The first published launcher predates the signed package cache.
  if [[ "$version" == 0.1.0 ]]; then
    sha=6a9a0f217fac93d8cbcead20dd73203bc26068fdd7011add21983af5d6b92333
  fi

  if [[ -z "$host" ]]; then
    # stdin may contain this script when invoked with curl | bash.
    read -r -p 'Dashboard DNS name (e.g. dashboard.example.org): ' host </dev/tty ||
      die 'pass --public-host=dashboard.example.org when no terminal is available'
  fi
  [[ "$host" =~ ^[[:alnum:]]([[:alnum:]-]*[[:alnum:]])?(\.[[:alnum:]]([[:alnum:]-]*[[:alnum:]])?)+$ ]] ||
    die 'enter a dashboard hostname without the scheme, port or path'

  echo "[2/3] Checking the v$version installer"
  launcher="$(mktemp)"
  trap 'rm -f -- "$launcher"' EXIT
  curl -q --proto '=https' --proto-redir '=https' -fsSL \
    "$repo/releases/download/v$version/get-ploydok.sh" -o "$launcher" ||
    die "launcher unavailable. See $latest"
  printf '%s  %s\n' "$sha" "$launcher" | sha256sum -c - >/dev/null ||
    die "launcher checksum mismatch. Stop and check $latest"

  # Say it now rather than after downloading the package.
  if "${elevate[@]}" test -s /opt/ploydok/updates/release; then
    die 'already installed on this server. Use ploydok status or ploydok upgrade'
  fi

  echo "[3/3] Verifying the server package and installing Ploydok on $host"
  "${elevate[@]}" bash "$launcher" install "--version=$version" "--public-host=$host" "${options[@]}"
}

usage() {
  cat <<'HELP'
ploydok install [--public-host=dashboard.example.org] [--mode=coexist] [--version=X.Y.Z]
ploydok version | status [--json] | doctor
ploydok update                          Check and prepare the latest stable package
ploydok upgrade [--version=X.Y.Z]       Verify and apply a newer release
ploydok rollback                        Reinstall the previous signed version
ploydok auto on|off                     Allow or disable installation when idle
ploydok security                        Check the firewall, SSH and updates of this server
ploydok security apply [--ssh-port=N]   Fix them. Reverts unless confirmed: ploydok security confirm
ploydok uninstall --yes                 Stop Ploydok and archive its data in /var/backups
ploydok check-agent-pki | rotate-agent-pki
ploydok configure-control-plane-backups | backup-control-plane
ploydok verify-control-plane-backup | restore-control-plane
ploydok docker status                   Compare Docker with the version tested with Ploydok
ploydok docker upgrade [--yes]          Upgrade Docker. No password for the docker group
HELP
}

case "${1:-}" in
  help|-h|--help) usage ;;
  install) shift; install_server "$@" ;;
  version|status|doctor|update|upgrade|rollback|auto)
    [[ -x /usr/local/lib/ploydok/server-updates ]] || die 'run ploydok install first'
    if (( EUID != 0 )); then exec sudo /usr/local/lib/ploydok/server-updates "$@"; fi
    exec /usr/local/lib/ploydok/server-updates "$@"
    ;;
  security)
    shift
    [[ -x /usr/local/lib/ploydok/server-security ]] || die 'run ploydok install first'
    if (( EUID != 0 )); then exec sudo /usr/local/lib/ploydok/server-security "$@"; fi
    exec /usr/local/lib/ploydok/server-security "$@"
    ;;
  uninstall|check-agent-pki|rotate-agent-pki|configure-control-plane-backups|backup-control-plane|verify-control-plane-backup|restore-control-plane)
    [[ -x /usr/local/bin/ploydok-cli ]] || die 'run ploydok install first'
    if (( EUID != 0 )); then exec sudo /usr/local/bin/ploydok-cli "$@"; fi
    exec /usr/local/bin/ploydok-cli "$@"
    ;;
  docker)
    shift
    [[ -x /usr/local/lib/ploydok/docker-engine ]] || die 'Docker upgrades are not set up. Run once: sudo bash installer/docker-engine setup'
    exec /usr/local/lib/ploydok/docker-engine "${@:-status}"
    ;;
  '') if [[ "${0##*/}" == ploydok ]]; then usage; else install_server; fi ;;
  --*) install_server "$@" ;;
  *) usage >&2; exit 2 ;;
esac
