#!/usr/bin/env bash
# Builds a styled, Retina-background, read-only APFS ULFO macOS DMG installer
# headlessly (no Finder GUI automation, no third-party dependencies).
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

app_bundle="${1:-}"
out_dmg="${2:-}"
volume_name="${3:-Usine}"

if [ -z "$app_bundle" ] || [ -z "$out_dmg" ]; then
  die "Usage: build-macos-dmg.sh <Usine.app> <out-dmg> [volume-name]"
fi

[ -d "$app_bundle" ] || die "app bundle not found: $app_bundle"
[ -f "$script_dir/dmg-background.tiff" ] || die "missing DMG background image: $script_dir/dmg-background.tiff"
[ -f "$script_dir/write-dmg-dsstore.py" ] || die "missing DS_Store writer: $script_dir/write-dmg-dsstore.py"

workdir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/usine-dmg.XXXXXX")
mount_dir="$workdir/mnt"
rw_dmg="$workdir/rw.dmg"
mounted=0

cleanup() {
  if [ "$mounted" -eq 1 ] && [ -d "$mount_dir" ]; then
    hdiutil detach "$mount_dir" -quiet >/dev/null 2>&1 || hdiutil detach -force "$mount_dir" -quiet >/dev/null 2>&1 || true
  fi
  rm -rf "$workdir"
}
trap cleanup EXIT

mkdir -p "$mount_dir" "$(dirname "$out_dmg")"

# Compute generous read-write APFS image size (app size + 33% + 128 MB headroom)
# to absorb APFS metadata/inode overhead when bundling Node.js and @usine/server.
app_mb=$(du -sm "$app_bundle" | awk '{print $1}')
image_mb=$((app_mb + app_mb / 3 + 128))
if [ "$image_mb" -lt 128 ]; then
  image_mb=128
fi

created_rw=0
for attempt in 1 2 3 4 5; do
  rm -f "$rw_dmg"
  if hdiutil create \
    -fs APFS \
    -type UDIF \
    -size "${image_mb}m" \
    -volname "$volume_name" \
    -ov \
    "$rw_dmg" >/dev/null; then
    created_rw=1
    break
  fi
  if [ "$attempt" -lt 5 ]; then
    sleep $((attempt * 3))
  fi
done
[ "$created_rw" -eq 1 ] || die "hdiutil create (UDRW) failed after 5 attempts"

hdiutil attach \
  -readwrite \
  -noverify \
  -noautoopen \
  -nobrowse \
  -mountpoint "$mount_dir" \
  "$rw_dmg" >/dev/null
mounted=1

# Copy Usine.app preserving resource forks and stapled notarization tickets.
/usr/bin/ditto "$app_bundle" "$mount_dir/Usine.app"
ln -s /Applications "$mount_dir/Applications"

# Stage Retina background artwork in hidden .background directory.
mkdir -p "$mount_dir/.background"
cp "$script_dir/dmg-background.tiff" "$mount_dir/.background/background.tiff"
chflags hidden "$mount_dir/.background"

# Apply custom volume icon from the bundle's AppIcon.icns.
icon_icns="$app_bundle/Contents/Resources/AppIcon.icns"
if [ -f "$icon_icns" ]; then
  cp "$icon_icns" "$mount_dir/.VolumeIcon.icns"
  chflags hidden "$mount_dir/.VolumeIcon.icns"
  # Set kHasCustomIcon (0x0400) in the volume root's FinderInfo flags.
  xattr -wx com.apple.FinderInfo \
    0000000000000000040000000000000000000000000000000000000000000000 \
    "$mount_dir"
fi

# Hide the .app extension in Finder so the label reads "Usine".
xattr -wx com.apple.FinderInfo \
  0000000000000000001000000000000000000000000000000000000000000000 \
  "$mount_dir/Usine.app"

# Generate a native macOS Foundation bookmark (pBBk) for the background image
# so APFS Finder resolves the Retina artwork without GUI scripting.
bg_bookmark="$workdir/bg.bookmark"
/usr/bin/swift - "$mount_dir/.background/background.tiff" "$bg_bookmark" <<'SWIFT'
import Foundation
let src = URL(fileURLWithPath: CommandLine.arguments[1])
let dst = URL(fileURLWithPath: CommandLine.arguments[2])
let data = try src.bookmarkData(
    options: [],
    includingResourceValuesForKeys: nil,
    relativeTo: nil
)
try data.write(to: dst)
SWIFT

# Write deterministic Finder window layout, background image, and icon coordinates.
python3 "$script_dir/write-dmg-dsstore.py" \
  "$mount_dir" \
  "$volume_name" \
  ".background/background.tiff" \
  "$bg_bookmark"

# Remove Spotlight/FSEvents noise so the final read-only volume stays clean.
rm -rf "$mount_dir/.fseventsd" "$mount_dir/.Trashes"
sync

detached=0
for attempt in 1 2 3 4 5; do
  if hdiutil detach "$mount_dir" -quiet >/dev/null 2>&1; then
    detached=1
    mounted=0
    break
  fi
  sleep $((attempt * 2))
done
if [ "$detached" -eq 0 ]; then
  hdiutil detach -force "$mount_dir" -quiet
  mounted=0
fi

# Convert read-write APFS image to compact read-only LZFSE (ULFO) DMG.
rm -f "$out_dmg"
converted=0
for attempt in 1 2 3 4 5; do
  if hdiutil convert \
    "$rw_dmg" \
    -format ULFO \
    -ov \
    -o "$out_dmg" >/dev/null; then
    converted=1
    break
  fi
  rm -f "$out_dmg"
  if [ "$attempt" -lt 5 ]; then
    sleep $((attempt * 5))
  fi
done
[ "$converted" -eq 1 ] || die "hdiutil convert (ULFO) failed after 5 attempts"
