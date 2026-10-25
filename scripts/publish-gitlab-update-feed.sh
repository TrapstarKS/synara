#!/usr/bin/env bash
# Publishes local desktop build output to the GitLab Generic Package Registry
# feed that packaged apps read (see DEFAULT_DESKTOP_UPDATE_URL in
# build-desktop-artifact.ts). Usage:
#   scripts/publish-gitlab-update-feed.sh <assets-dir> [synara|beta]
# Uses the glab login for gitlab.com; the token is never printed.
set -euo pipefail

assets_dir="${1:?usage: publish-gitlab-update-feed.sh <assets-dir> [synara|beta]}"
channel="${2:-synara}"
feed_url="${SYNARA_DESKTOP_UPDATE_URL:-https://gitlab.com/api/v4/projects/87841179/packages/generic/synara-desktop/latest/}"
feed_url="${feed_url%/}"

token="$(glab config get token --host gitlab.com)"
if [[ -z "$token" ]]; then
  echo "No gitlab.com token; run 'glab auth login' first." >&2
  exit 1
fi

shopt -s nullglob
payloads=("$assets_dir"/*.dmg "$assets_dir"/*.zip "$assets_dir"/*.exe "$assets_dir"/*.AppImage "$assets_dir"/*.blockmap)
if [[ "${#payloads[@]}" -eq 0 ]]; then
  echo "No desktop payloads in $assets_dir." >&2
  exit 1
fi

# The app requests <channel>*.yml; electron-builder writes latest*.yml.
manifests=()
for suffix in "-mac.yml" ".yml" "-linux.yml"; do
  if [[ -f "$assets_dir/latest$suffix" ]]; then
    cp "$assets_dir/latest$suffix" "$assets_dir/$channel$suffix"
    manifests+=("$assets_dir/$channel$suffix")
  fi
done
if [[ "${#manifests[@]}" -eq 0 ]]; then
  echo "No latest*.yml manifests in $assets_dir." >&2
  exit 1
fi

upload() {
  local file="$1" name
  name="$(basename "$file")"
  echo "Uploading $name"
  curl --fail --silent --show-error --retry 3 \
    -H @<(printf 'Authorization: Bearer %s\n' "$token") \
    --upload-file "$file" "$feed_url/$name" >/dev/null
}

# Payloads must exist before a manifest is visible, otherwise an updater can
# observe a version whose installer is not uploaded yet.
for file in "${payloads[@]}"; do upload "$file"; done
for file in "${manifests[@]}"; do upload "$file"; done
echo "Published ${#payloads[@]} payload(s) and ${#manifests[@]} manifest(s) to channel '$channel'."
