#!/usr/bin/env bash
# Publishes Linux host bundles (BOTN-D03) built by
# scripts/build-linux-host-bundle.ts to the GitLab Generic Package Registry,
# package "synara-host", one package version per Synara version:
#   .../packages/generic/synara-host/<version>/synara-host-<version>-linux-<arch>.tar.gz
#   .../packages/generic/synara-host/<version>/synara-host-<version>-linux-<arch>.tar.gz.sha256
# Usage: scripts/publish-gitlab-host-bundle.sh <out-dir>
# Uses the glab login for gitlab.com; the token is never printed. Publishing is
# a release action: run it only with the owner's release authorization.
set -euo pipefail

out_dir="${1:?usage: publish-gitlab-host-bundle.sh <out-dir>}"
base_url="${SYNARA_HOST_BUNDLE_URL:-https://gitlab.com/api/v4/projects/87841179/packages/generic/synara-host}"
base_url="${base_url%/}"

shopt -s nullglob
archives=("$out_dir"/synara-host-*-linux-*.tar.gz)
if [[ "${#archives[@]}" -eq 0 ]]; then
  echo "No synara-host-*-linux-*.tar.gz in $out_dir." >&2
  exit 1
fi

# Check every archive before uploading any, so one bad bundle aborts the run
# without a partial publish.
version=""
for archive in "${archives[@]}"; do
  name="$(basename "$archive" .tar.gz)"
  if [[ ! "$name" =~ ^synara-host-([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)-linux-(x64|arm64)$ ]]; then
    echo "Refusing to publish $name: proof bundles and unknown names are not publishable." >&2
    exit 1
  fi
  bundle_version="${BASH_REMATCH[1]}"
  if [[ -n "$version" && "$version" != "$bundle_version" ]]; then
    echo "Refusing to publish mixed versions ($version, $bundle_version)." >&2
    exit 1
  fi
  version="$bundle_version"
  if [[ ! -f "$archive.sha256" ]]; then
    echo "Missing $archive.sha256." >&2
    exit 1
  fi
  (cd "$(dirname "$archive")" && shasum -a 256 -c "$(basename "$archive").sha256" >/dev/null) || {
    echo "Refusing to publish $name: archive does not match its .sha256." >&2
    exit 1
  }
  manifest="$(tar -xzOf "$archive" "$name/synara-host-manifest.json")"
  if ! grep -q '"pty": "built"' <<<"$manifest"; then
    echo "Refusing to publish $name: node-pty binding was not built (proof bundle)." >&2
    exit 1
  fi
  if ! grep -q "\"version\": \"$version\"" <<<"$manifest"; then
    echo "Refusing to publish $name: manifest version does not match $version." >&2
    exit 1
  fi
done

token="$(glab config get token --host gitlab.com)"
if [[ -z "$token" ]]; then
  echo "No gitlab.com token; run 'glab auth login' first." >&2
  exit 1
fi

upload() {
  local file="$1" name
  name="$(basename "$file")"
  echo "Uploading $name"
  curl --fail --silent --show-error --retry 3 \
    -H @<(printf 'Authorization: Bearer %s\n' "$token") \
    --upload-file "$file" "$base_url/$version/$name" >/dev/null
}

# The archive goes up before its digest: a host that can read the .sha256 must
# also be able to download what it names.
for archive in "${archives[@]}"; do upload "$archive"; done
for archive in "${archives[@]}"; do upload "$archive.sha256"; done
echo "Published ${#archives[@]} host bundle(s) for $version to $base_url/$version/."
