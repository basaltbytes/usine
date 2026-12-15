#!/usr/bin/env bash
# Renders apps/rune/packaging/macos/dmg-background.svg into the Retina
# multi-resolution TIFF used by .github/release/sign-macos.sh.
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "$script_dir/../../.." && pwd)
svg_source="$repo_root/apps/rune/packaging/macos/dmg-background.svg"
tiff_out="$repo_root/.github/release/dmg-background.tiff"

if [[ ! -f "$svg_source" ]]; then
  echo "error: DMG background SVG not found: $svg_source" >&2
  exit 1
fi

for cmd in rsvg-convert tiffutil; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required tool not found: $cmd" >&2
    exit 1
  fi
done

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/usine-dmg-bg.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

rsvg-convert -w 600 -h 380 "$svg_source" -o "$tmp_dir/background.png"
rsvg-convert -w 1200 -h 760 "$svg_source" -o "$tmp_dir/background@2x.png"
tiffutil -cathidpicheck \
  "$tmp_dir/background.png" \
  "$tmp_dir/background@2x.png" \
  -out "$tiff_out"

echo "Generated $tiff_out"
