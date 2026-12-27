#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Run as the operator. Only the checksum-pinned launcher needs root.
set -Eeuo pipefail
umask 077

die() { printf 'Ploydok: %s\n' "$*" >&2; exit 2; }

quickstart() {
  local repo=https://github.com/dev-toolings/ploydok
  local sha=6a9a0f217fac93d8cbcead20dd73203bc26068fdd7011add21983af5d6b92333
  local host='' latest version option
  local -a options=() elevate=()
  for option in "$@"; do
    case "$option" in
      --public-host=*) host="${option#*=}" ;;
      --mode=coexist) options+=("$option") ;;
      *) die 'usage: quickstart.sh [--public-host=dashboard.example.org] [--mode=coexist]' ;;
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

  echo '[1/3] Finding the latest stable Ploydok release'
  # Resolve once. Never follow a moving alias for individual package files.
  latest="$(curl -q --proto '=https' -fsS -o /dev/null -w '%{redirect_url}' "$repo/releases/latest")" ||
    die "could not query $repo/releases"
  version="${latest#"$repo/releases/tag/v"}"
  [[ "$latest" != "$version" && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    die "no stable release found. Check $repo/releases for version-specific instructions."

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

  echo "[3/3] Verifying the server package and installing Ploydok on $host"
  "${elevate[@]}" bash "$launcher" install "--version=$version" "--public-host=$host" "${options[@]}"
}

quickstart "$@"
