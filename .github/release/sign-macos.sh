#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

unsigned_zip="${1:-}"
arch="${2:-}"
out_dir="${3:-}"

if [ -z "$unsigned_zip" ] || [ -z "$arch" ] || [ -z "$out_dir" ]; then
  die "Usage: sign-macos.sh <unsigned-zip> <arch> <out-dir>"
fi

[ -f "$unsigned_zip" ] || die "unsigned zip not found: $unsigned_zip"
case "$arch" in
  arm64) expected_macho_arch="arm64" ;;
  x64) expected_macho_arch="x86_64" ;;
  *) die "unsupported macOS arch (expected arm64 or x64): $arch" ;;
esac

require_env \
  USINE_VERSION \
  USINE_KEYCHAIN \
  USINE_SIGNING_IDENTITY \
  USINE_NOTARY_KEY \
  APPLE_NOTARY_KEY_ID \
  APPLE_NOTARY_ISSUER \
  APPLE_TEAM_ID

is_valid_version "$USINE_VERSION" || die "invalid USINE_VERSION: $USINE_VERSION"
[ -f "$script_dir/Usine.entitlements" ] || die "missing entitlements plist: $script_dir/Usine.entitlements"
plutil -lint "$script_dir/Usine.entitlements" >/dev/null || die "invalid entitlements plist"
[ -f "$script_dir/Node.entitlements" ] || die "missing Node entitlements plist: $script_dir/Node.entitlements"
plutil -lint "$script_dir/Node.entitlements" >/dev/null || die "invalid Node entitlements plist"

mkdir -p "$out_dir"

workdir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/usine-sign-macos.XXXXXX")
trap 'rm -rf "$workdir"' EXIT

unpack_dir="$workdir/unpack"
mkdir -p "$unpack_dir"
/usr/bin/ditto -x -k "$unsigned_zip" "$unpack_dir"

# Fail closed if anything other than Usine.app is at the top level of the archive.
top_entries=()
while IFS= read -r entry; do
  [ -n "$entry" ] && top_entries+=("$entry")
done < <(cd "$unpack_dir" && find . -mindepth 1 -maxdepth 1 | sed 's|^\./||' | LC_ALL=C sort)

if [ "${#top_entries[@]}" -ne 1 ] || [ "${top_entries[0]}" != "Usine.app" ]; then
  die "unsigned archive must contain only Usine.app at top level, found: ${top_entries[*]:-none}"
fi

app="$unpack_dir/Usine.app"
[ -d "$app" ] && [ ! -L "$app" ] || die "Usine.app must be a real directory"

plist="$app/Contents/Info.plist"
[ -f "$plist" ] && [ ! -L "$plist" ] || die "missing Contents/Info.plist"
plutil -lint "$plist" >/dev/null || die "Contents/Info.plist failed plutil -lint"

bundle_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")
bundle_version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")
bundle_exec=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$plist")

[ "$bundle_id" = "dev.usine.desktop" ] || die "unexpected CFBundleIdentifier: $bundle_id"
[ "$bundle_version" = "$USINE_VERSION" ] || die "CFBundleShortVersionString mismatch: expected $USINE_VERSION, got $bundle_version"
[ "$bundle_exec" = "usine-rune" ] || die "unexpected CFBundleExecutable: $bundle_exec"

# Reject any symlinks inside the app bundle.
symlinks=$(find "$app" -type l)
if [ -n "$symlinks" ]; then
  die "unexpected symlink inside Usine.app: $symlinks"
fi

# Reject half-bundled payloads (bundled node without server, or server without node).
has_node_dir=0
has_server_dir=0
[ -e "$app/Contents/Resources/node" ] && has_node_dir=1
[ -e "$app/Contents/Resources/server" ] && has_server_dir=1
if [ "$has_node_dir" -ne "$has_server_dir" ]; then
  die "Usine.app must include both Contents/Resources/node and Contents/Resources/server, or neither"
fi

# Strict Mach-O allowlist: only Contents/MacOS/usine-rune and (when bundled)
# Contents/Resources/node/bin/node may be Mach-O binaries. Scan via magic bytes
# in one pass so bundles containing ~12k @usine/server files verify in <1s.
seen_main_exec=0
seen_node_exec=0
while IFS= read -r relpath; do
  [ -n "$relpath" ] || continue
  file_desc=$(file -b "$app/$relpath")
  if printf '%s\n' "$file_desc" | grep -q "Mach-O"; then
    case "$relpath" in
      Contents/MacOS/usine-rune)
        seen_main_exec=1
        ;;
      Contents/Resources/node/bin/node)
        seen_node_exec=1
        ;;
      *)
        die "unexpected Mach-O binary inside Usine.app: $relpath ($file_desc)"
        ;;
    esac
  fi
done < <(python3 - "$app" <<'PY'
import os, sys

root = sys.argv[1]
MACHO_MAGICS = {
    b"\xfe\xed\xfa\xce",
    b"\xce\xfa\xed\xfe",
    b"\xfe\xed\xfa\xcf",
    b"\xcf\xfa\xed\xfe",
    b"\xca\xfe\xba\xbe",
    b"\xbe\xba\xfe\xca",
}
matches = []
for dirpath, _, filenames in os.walk(root):
    for name in filenames:
        full = os.path.join(dirpath, name)
        with open(full, "rb") as fh:
            magic = fh.read(4)
        if magic in MACHO_MAGICS:
            matches.append(os.path.relpath(full, root))
for rel in sorted(matches):
    print(rel)
PY
)

[ "$seen_main_exec" -eq 1 ] || die "Contents/MacOS/usine-rune is missing or not a Mach-O binary"
[ -x "$app/Contents/MacOS/usine-rune" ] || die "Contents/MacOS/usine-rune is not executable"

actual_archs=$(lipo -archs "$app/Contents/MacOS/usine-rune")
[ "$actual_archs" = "$expected_macho_arch" ] || die "Mach-O arch mismatch for $arch: expected $expected_macho_arch, got $actual_archs"

if [ "$has_node_dir" -eq 1 ]; then
  [ "$seen_node_exec" -eq 1 ] || die "Contents/Resources/node/bin/node is missing or not a Mach-O binary"
  [ -x "$app/Contents/Resources/node/bin/node" ] || die "Contents/Resources/node/bin/node is not executable"
  node_archs=$(lipo -archs "$app/Contents/Resources/node/bin/node")
  [ "$node_archs" = "$expected_macho_arch" ] || die "Bundled node arch mismatch for $arch: expected $expected_macho_arch, got $node_archs"
  if [ ! -f "$app/Contents/Resources/server/node_modules/@usine/server/dist/main.js" ] && [ ! -f "$app/Contents/Resources/server/dist/main.js" ]; then
    die "Bundled @usine/server entry point is missing inside Contents/Resources/server"
  fi
fi

# Strip any extended attributes that would cause codesign to fail.
xattr -cr "$app"

# Sign inside-out with Developer ID + Hardened Runtime + secure timestamp.
if [ "$seen_node_exec" -eq 1 ]; then
  codesign \
    --force \
    --timestamp \
    --options runtime \
    --identifier dev.usine.desktop.node \
    --keychain "$USINE_KEYCHAIN" \
    --sign "$USINE_SIGNING_IDENTITY" \
    --entitlements "$script_dir/Node.entitlements" \
    "$app/Contents/Resources/node/bin/node"
fi

codesign \
  --force \
  --timestamp \
  --options runtime \
  --keychain "$USINE_KEYCHAIN" \
  --sign "$USINE_SIGNING_IDENTITY" \
  --entitlements "$script_dir/Usine.entitlements" \
  "$app/Contents/MacOS/usine-rune"

codesign \
  --force \
  --timestamp \
  --options runtime \
  --keychain "$USINE_KEYCHAIN" \
  --sign "$USINE_SIGNING_IDENTITY" \
  --entitlements "$script_dir/Usine.entitlements" \
  "$app"

codesign --verify --deep --strict --verbose=2 "$app"

sig_info=$(codesign -dvv "$app" 2>&1)
printf '%s\n' "$sig_info" | grep -q "TeamIdentifier=${APPLE_TEAM_ID}" || die "signed app missing TeamIdentifier=${APPLE_TEAM_ID}"
printf '%s\n' "$sig_info" | grep -q "runtime" || die "signed app missing Hardened Runtime flag"

if [ "$seen_node_exec" -eq 1 ]; then
  codesign --verify --strict --verbose=2 "$app/Contents/Resources/node/bin/node"
  node_sig_info=$(codesign -dvv "$app/Contents/Resources/node/bin/node" 2>&1)
  printf '%s\n' "$node_sig_info" | grep -q "Identifier=dev.usine.desktop.node" || die "signed node missing Identifier=dev.usine.desktop.node"
  printf '%s\n' "$node_sig_info" | grep -q "TeamIdentifier=${APPLE_TEAM_ID}" || die "signed node missing TeamIdentifier=${APPLE_TEAM_ID}"
  printf '%s\n' "$node_sig_info" | grep -q "runtime" || die "signed node missing Hardened Runtime flag"
  node_entitlements=$(codesign --display --entitlements - --xml "$app/Contents/Resources/node/bin/node" 2>/dev/null || true)
  printf '%s\n' "$node_entitlements" | grep -q "com.apple.security.cs.allow-jit" || die "signed node missing allow-jit entitlement"
  if printf '%s\n' "$node_entitlements" | grep -q "com.apple.security.get-task-allow"; then
    die "signed node must not carry com.apple.security.get-task-allow"
  fi
  if printf '%s\n' "$node_entitlements" | grep -q "com.apple.security.app-sandbox"; then
    die "signed node must not carry com.apple.security.app-sandbox"
  fi
fi

# Submit Usine.app for Apple notarization, then staple and validate.
notary_app_zip="$workdir/notary-app.zip"
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$app" "$notary_app_zip"

xcrun notarytool submit "$notary_app_zip" \
  --key "$USINE_NOTARY_KEY" \
  --key-id "$APPLE_NOTARY_KEY_ID" \
  --issuer "$APPLE_NOTARY_ISSUER" \
  --wait \
  --timeout 45m

xcrun stapler staple -v "$app"
xcrun stapler validate -v "$app"

# Produce the signed, notarized, stapled update zip.
out_zip="$out_dir/usine-${USINE_VERSION}-macos-${arch}.zip"
rm -f "$out_zip"
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$app" "$out_zip"

# Produce, sign, notarize, staple, and validate the styled distributable DMG.
out_dmg="$out_dir/usine-${USINE_VERSION}-macos-${arch}.dmg"
rm -f "$out_dmg"
"$script_dir/build-macos-dmg.sh" "$app" "$out_dmg" "Usine"

codesign \
  --force \
  --timestamp \
  --keychain "$USINE_KEYCHAIN" \
  --sign "$USINE_SIGNING_IDENTITY" \
  "$out_dmg"
codesign --verify --strict --verbose=2 "$out_dmg"

xcrun notarytool submit "$out_dmg" \
  --key "$USINE_NOTARY_KEY" \
  --key-id "$APPLE_NOTARY_KEY_ID" \
  --issuer "$APPLE_NOTARY_ISSUER" \
  --wait \
  --timeout 45m

xcrun stapler staple -v "$out_dmg"
xcrun stapler validate -v "$out_dmg"
