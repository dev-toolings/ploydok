#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -Eeuo pipefail

tested_ref=${1:?expected a browser-tested image digest}
version=${2:?expected an immutable version}
alias_tag=${3:-}
image=${tested_ref%@*}
digest=${tested_ref##*@}
[[ "$tested_ref" == "$image@$digest" && "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 2
if [[ "$version" == edge || "$version" == latest || ! "$alias_tag" =~ ^(edge|latest)?$ ]]; then
  echo "Invalid version or mutable alias" >&2
  exit 2
fi

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

# Read the exact manifest bytes. Shell substitution would strip trailing newlines.
manifest_digest() {
  local ref=$1 error hash
  if ! docker buildx imagetools inspect --raw "$ref" >"$tmp/manifest" 2>"$tmp/error"; then
    error="$(<"$tmp/error")"
    case "$error" in
      "ERROR: $ref: not found"|"ERROR: $ref: manifest unknown")
        echo absent
        return ;;
      *unauthorized*|*denied*|*"401 Unauthorized"*|*"403 Forbidden"*)
        echo "GHCR denied access to $ref. Check login and packages permissions." >&2 ;;
      *)
        echo "GHCR lookup failed for $ref. Cannot establish tag existence." >&2 ;;
    esac
    exit 3
  fi
  jq -e '.schemaVersion == 2 and ((.manifests // .layers) | type == "array")' "$tmp/manifest" >/dev/null || {
    echo "Invalid registry manifest for $ref" >&2
    exit 3
  }
  hash="$(sha256sum <"$tmp/manifest")"
  echo "sha256:${hash%% *}"
}

promote() {
  local target="$image:$1" current published delay
  current="$(manifest_digest "$target")"
  if [[ "$current" == "$digest" ]]; then
    echo "Verified $target@$digest (already published)"
    return
  fi
  if [[ "$current" != absent && "$1" != "$alias_tag" ]]; then
    echo "Refusing to reuse immutable release tag $target ($current != $digest)" >&2
    exit 4
  fi

  docker buildx imagetools create --tag "$target" "$tested_ref" || {
    echo "Promotion of $target failed. Check the registry before retrying." >&2
    exit 1
  }
  # GHCR can still serve the old alias or a missing tag just after a write.
  # Only repeat reads. A different new digest is a conflict, not propagation.
  for delay in 0 1 2 4 8; do
    if ((delay)); then sleep "$delay"; fi
    published="$(manifest_digest "$target")"
    if [[ "$published" == "$digest" ]]; then
      echo "Verified $target@$published"
      return
    fi
    if [[ "$published" != absent && "$published" != "$current" ]]; then
      echo "Published digest mismatch for $target (got $published, expected $digest)" >&2
      exit 5
    fi
    echo "Waiting for GHCR visibility of $target (observed $published)" >&2
  done
  echo "Could not verify $target@$digest after 5 reads (last observed $published)" >&2
  exit 5
}

# Confirm authenticated access to this repository before trusting a missing tag.
source_digest="$(manifest_digest "$tested_ref")"
if [[ "$source_digest" != "$digest" ]]; then
  echo "Cannot verify tested candidate $tested_ref (observed $source_digest)" >&2
  exit 3
fi
promote "$version"
if [[ -n "$alias_tag" ]]; then promote "$alias_tag"; fi
