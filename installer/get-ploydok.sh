#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Verify this launcher against the release's pinned checksum before running it.
set -Eeuo pipefail
umask 077

die() { echo "Ploydok: $*" >&2; exit 2; }
[[ ( "${1:-}" == install || "${1:-}" == upgrade || "${1:-}" == prepare ) && "${2:-}" == --version=* ]] ||
  die 'usage: get-ploydok.sh install|prepare|upgrade --version=X.Y.Z [install options]'
version="${2#--version=}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?$ && "$version" != *-rc.local ]] ||
  die 'expected an exact published version'
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die 'unsupported architecture' ;;
esac
for cmd in curl sha256sum tar; do command -v "$cmd" >/dev/null || die "install $cmd first"; done

repo=https://github.com/dev-toolings/ploydok
bundle="ploydok-server-$version-linux-$arch.tar.gz"
cache=/var/cache/ploydok-updates
tmp="$(mktemp -d /var/tmp/ploydok-release.XXXXXXXX)"
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
if ! command -v cosign >/dev/null; then
  # Match bootstrap.sh. Pin the verifier in the reviewed launcher itself.
  case "$arch" in
    amd64) sha=caaad125acef1cb81d58dcdc454a1e429d09a750d1e9e2b3ed1aed8964454708 ;;
    arm64) sha=bd0f9763bca54de88699c3656ade2f39c9a1c7a2916ff35601caf23a79be0629 ;;
  esac
  curl -q --proto '=https' --proto-redir '=https' -fsSL \
    "https://github.com/sigstore/cosign/releases/download/v2.4.3/cosign-linux-$arch" -o cosign
  printf '%s  cosign\n' "$sha" | sha256sum -c -
  chmod 0700 cosign
  export PATH="$tmp:$PATH"
fi
if [[ "$1" == upgrade && -s "$cache/$bundle" && -s "$cache/$bundle.sigstore.json" ]]; then
  # A staged archive is still untrusted. Verify it again before extracting it.
  for file in "$bundle" "$bundle.sigstore.json"; do
    cp -- "$cache/$file" "$file"
  done
else
  for file in "$bundle" "$bundle.sigstore.json"; do
    curl -q --proto '=https' --proto-redir '=https' -fsSL \
      "$repo/releases/download/v$version/$file" -o "$file"
  done
fi
cosign verify-blob "$bundle" --bundle "$bundle.sigstore.json" \
  --certificate-identity "$repo/.github/workflows/release-images.yml@refs/tags/v$version" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
if [[ "$1" == prepare ]]; then
  [[ $EUID == 0 && $# == 2 ]] || die 'prepare requires root and an exact version'
  install -d -m 0700 "$cache"
  for file in "$bundle.sigstore.json" "$bundle"; do
    install -m 0600 "$file" "$cache/.$file.part"
    mv -f "$cache/.$file.part" "$cache/$file"
  done
  exit 0
fi
tar --no-same-owner -xzf "$bundle"
[[ "$(<VERSION)" == "$version" && "$(<ARCH)" == "$arch" ]] || die 'release or architecture mismatch'
bash installer/server-release "$@"
