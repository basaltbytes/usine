#!/usr/bin/env bash
# Assembles a macOS Usine.app bundle and unsigned ditto zip archive from a
# compiled usine-rune binary.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bundle-macos.sh \
  --binary <path> \
  --version <version> \
  --channel <stable|next|dev> \
  --arch <arm64|x64> \
  --out-dir <dir> \
  [--node-dir <dir> --server-dir <dir>] \
  [--build-number <n>] \
  [--ad-hoc]

Options:
  --binary <path>       Path to compiled usine-rune Mach-O executable.
  --version <version>   SemVer release version (e.g. 0.1.0 or 0.1.1-next.42.gabcdef0.1.1).
  --channel <channel>   Release channel: stable, next, or dev.
  --arch <arch>         Target architecture: arm64 or x64.
  --out-dir <dir>       Output directory for Usine.app and unsigned zip archive.
  --node-dir <dir>      Staged Node.js runtime directory (containing bin/node).
  --server-dir <dir>    Staged @usine/server payload directory.
  --build-number <n>    Explicit numeric CFBundleVersion (1-3 dot-separated integers).
  --ad-hoc              Ad-hoc sign Usine.app (and bundled node) with identifier dev.usine.desktop.
  -h, --help            Show this help message.
EOF
}

BINARY=""
VERSION=""
CHANNEL=""
ARCH=""
OUT_DIR=""
NODE_DIR=""
SERVER_DIR=""
BUILD_NUMBER=""
AD_HOC=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --binary)
      [[ $# -ge 2 ]] || { echo "error: --binary requires a value" >&2; exit 64; }
      BINARY="$2"
      shift 2
      ;;
    --version)
      [[ $# -ge 2 ]] || { echo "error: --version requires a value" >&2; exit 64; }
      VERSION="$2"
      shift 2
      ;;
    --channel)
      [[ $# -ge 2 ]] || { echo "error: --channel requires a value" >&2; exit 64; }
      CHANNEL="$2"
      shift 2
      ;;
    --arch)
      [[ $# -ge 2 ]] || { echo "error: --arch requires a value" >&2; exit 64; }
      ARCH="$2"
      shift 2
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || { echo "error: --out-dir requires a value" >&2; exit 64; }
      OUT_DIR="$2"
      shift 2
      ;;
    --node-dir)
      [[ $# -ge 2 ]] || { echo "error: --node-dir requires a value" >&2; exit 64; }
      NODE_DIR="$2"
      shift 2
      ;;
    --server-dir)
      [[ $# -ge 2 ]] || { echo "error: --server-dir requires a value" >&2; exit 64; }
      SERVER_DIR="$2"
      shift 2
      ;;
    --build-number)
      [[ $# -ge 2 ]] || { echo "error: --build-number requires a value" >&2; exit 64; }
      BUILD_NUMBER="$2"
      shift 2
      ;;
    --ad-hoc)
      AD_HOC=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 64
      ;;
  esac
done

if [[ -z "$BINARY" || -z "$VERSION" || -z "$CHANNEL" || -z "$ARCH" || -z "$OUT_DIR" ]]; then
  echo "error: --binary, --version, --channel, --arch, and --out-dir are required" >&2
  usage >&2
  exit 64
fi

if [[ ! -f "$BINARY" || ! -r "$BINARY" ]]; then
  echo "error: binary not found or unreadable: $BINARY" >&2
  exit 1
fi

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]]; then
  echo "error: --version must be a valid SemVer string (got '$VERSION')" >&2
  exit 64
fi

case "$CHANNEL" in
  stable|next|dev) ;;
  *)
    echo "error: --channel must be stable, next, or dev (got '$CHANNEL')" >&2
    exit 64
    ;;
esac

case "$ARCH" in
  arm64) EXPECTED_MACHO_ARCH="arm64" ;;
  x64)   EXPECTED_MACHO_ARCH="x86_64" ;;
  *)
    echo "error: --arch must be arm64 or x64 (got '$ARCH')" >&2
    exit 64
    ;;
esac

# Computes a monotonic 3-part numeric CFBundleVersion (all components fit in
# signed 32-bit integers) so macOS LaunchServices orders prereleases before
# stable releases and accepts every update monotonically.
compute_build_number() {
  local ver="$1"
  local no_build="${ver%%+*}"
  local core="${no_build%%-*}"
  local prerelease=""
  if [[ "$no_build" == *-* ]]; then
    prerelease="${no_build#*-}"
  fi

  local major minor patch
  IFS='.' read -r major minor patch <<< "$core"
  major=$((10#$major))
  minor=$((10#$minor))
  patch=$((10#$patch))

  if (( minor >= 10000 )); then
    echo "error: minor version $minor exceeds monotonic CFBundleVersion encoding limit (9999)" >&2
    exit 1
  fi

  local comp1=$(( major * 10000 + minor ))
  local comp2="$patch"
  local comp3

  if [[ -z "$prerelease" ]]; then
    # Stable releases sort strictly after all prereleases of the same core version.
    comp3=2000000000
  else
    local -a nums=()
    local -a parts=()
    local part
    IFS='.' read -r -a parts <<< "$prerelease"
    for part in "${parts[@]}"; do
      if [[ "$part" =~ ^[0-9]+$ ]]; then
        nums+=( "$((10#$part))" )
      fi
    done

    local n1="${nums[0]:-0}"
    local n2="${nums[1]:-0}"
    local n3="${nums[2]:-0}"
    (( n2 > 9 )) && n2=9
    (( n3 > 9 )) && n3=9

    if (( n1 <= 9999999 )); then
      comp3=$(( n1 * 100 + n2 * 10 + n3 ))
    elif (( n1 <= 99999999 )); then
      comp3=$(( 1000000000 + (n1 - 10000000) * 10 + n2 ))
    else
      comp3=1999999999
    fi
  fi

  printf '%s.%s.%s\n' "$comp1" "$comp2" "$comp3"
}

if [[ -z "$BUILD_NUMBER" ]]; then
  BUILD_NUMBER=$(compute_build_number "$VERSION")
fi

if [[ ! "$BUILD_NUMBER" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
  echo "error: --build-number must be 1 to 3 dot-separated integers (got '$BUILD_NUMBER')" >&2
  exit 64
fi

if [[ -n "$NODE_DIR" && -z "$SERVER_DIR" ]] || [[ -z "$NODE_DIR" && -n "$SERVER_DIR" ]]; then
  echo "error: --node-dir and --server-dir must be supplied together" >&2
  exit 64
fi

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUNE_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
PLIST_TEMPLATE="$RUNE_DIR/packaging/macos/Info.plist.in"
ICON_ICNS="$RUNE_DIR/packaging/macos/AppIcon.icns"
NODE_ENTITLEMENTS="$RUNE_DIR/packaging/macos/Node.entitlements"

if [[ ! -f "$PLIST_TEMPLATE" ]]; then
  echo "error: Info.plist template not found: $PLIST_TEMPLATE" >&2
  exit 1
fi

if [[ ! -s "$ICON_ICNS" ]]; then
  echo "error: AppIcon.icns not found or empty: $ICON_ICNS (run apps/rune/scripts/generate-icons.sh)" >&2
  exit 1
fi

for cmd in plutil lipo; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required macOS tool not found: $cmd" >&2
    exit 1
  fi
done

if [[ ! -x /usr/bin/ditto ]]; then
  echo "error: required macOS tool not found: /usr/bin/ditto" >&2
  exit 1
fi

ACTUAL_ARCHS=$(lipo -archs "$BINARY")
if [[ "$ACTUAL_ARCHS" != "$EXPECTED_MACHO_ARCH" ]]; then
  echo "error: binary architecture mismatch: expected '$EXPECTED_MACHO_ARCH' for --arch $ARCH, got '$ACTUAL_ARCHS'" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
APP_DIR="$OUT_DIR/Usine.app"
ZIP_PATH="$OUT_DIR/usine-${VERSION}-macos-${ARCH}-unsigned.zip"

rm -rf "$APP_DIR" "$ZIP_PATH"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

install -m 0755 "$BINARY" "$APP_DIR/Contents/MacOS/usine-rune"
install -m 0644 "$ICON_ICNS" "$APP_DIR/Contents/Resources/AppIcon.icns"

BUNDLED_RUNTIME=false
if [[ -n "$NODE_DIR" ]]; then
  BUNDLED_RUNTIME=true
  NODE_SRC="$NODE_DIR/bin/node"
  if [[ ! -f "$NODE_SRC" || ! -r "$NODE_SRC" ]]; then
    echo "error: bundled node binary not found: $NODE_SRC" >&2
    exit 1
  fi
  NODE_ARCHS=$(lipo -archs "$NODE_SRC")
  if [[ "$NODE_ARCHS" != "$EXPECTED_MACHO_ARCH" ]]; then
    echo "error: bundled node architecture mismatch: expected '$EXPECTED_MACHO_ARCH' for --arch $ARCH, got '$NODE_ARCHS'" >&2
    exit 1
  fi
  if [[ ! -f "$SERVER_DIR/node_modules/@usine/server/dist/main.js" && ! -f "$SERVER_DIR/dist/main.js" ]]; then
    echo "error: bundled server entry not found inside $SERVER_DIR" >&2
    exit 1
  fi

  mkdir -p "$APP_DIR/Contents/Resources/node/bin"
  install -m 0755 "$NODE_SRC" "$APP_DIR/Contents/Resources/node/bin/node"
  if [[ -f "$NODE_DIR/LICENSE" ]]; then
    install -m 0644 "$NODE_DIR/LICENSE" "$APP_DIR/Contents/Resources/node/LICENSE"
  fi
  cp -R "$SERVER_DIR" "$APP_DIR/Contents/Resources/server"
fi

BUNDLE_SYMLINKS=$(find "$APP_DIR" -type l)
if [[ -n "$BUNDLE_SYMLINKS" ]]; then
  echo "error: unexpected symlink inside assembled Usine.app: $BUNDLE_SYMLINKS" >&2
  exit 1
fi

PLIST_OUT="$APP_DIR/Contents/Info.plist"
TPL_VERSION="$VERSION" TPL_BUILD_NUMBER="$BUILD_NUMBER" TPL_CHANNEL="$CHANNEL" \
  awk '
    function replace_all(str, target, replacement,    idx, out, tlen) {
      out = ""
      tlen = length(target)
      while ((idx = index(str, target)) > 0) {
        out = out substr(str, 1, idx - 1) replacement
        str = substr(str, idx + tlen)
      }
      return out str
    }
    {
      line = $0
      line = replace_all(line, "@VERSION@", ENVIRON["TPL_VERSION"])
      line = replace_all(line, "@BUILD_NUMBER@", ENVIRON["TPL_BUILD_NUMBER"])
      line = replace_all(line, "@CHANNEL@", ENVIRON["TPL_CHANNEL"])
      print line
    }
  ' "$PLIST_TEMPLATE" > "$PLIST_OUT"
chmod 0644 "$PLIST_OUT"

if grep -qE '@[A-Z0-9_]+@' "$PLIST_OUT"; then
  echo "error: unreplaced placeholders remain in $PLIST_OUT" >&2
  exit 1
fi

plutil -lint "$PLIST_OUT" >/dev/null

if command -v xattr >/dev/null 2>&1; then
  xattr -cr "$APP_DIR"
fi

if [[ "$AD_HOC" == "true" ]]; then
  if ! command -v codesign >/dev/null 2>&1; then
    echo "error: codesign is required when --ad-hoc is set" >&2
    exit 1
  fi
  if [[ -f "$APP_DIR/Contents/Resources/node/bin/node" ]]; then
    if [[ ! -f "$NODE_ENTITLEMENTS" ]]; then
      echo "error: Node entitlements plist not found: $NODE_ENTITLEMENTS" >&2
      exit 1
    fi
    codesign --force --sign - \
      --identifier dev.usine.desktop.node \
      --entitlements "$NODE_ENTITLEMENTS" \
      "$APP_DIR/Contents/Resources/node/bin/node"
  fi
  codesign --force --sign - --identifier dev.usine.desktop "$APP_DIR"
fi

/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$APP_DIR" "$ZIP_PATH"

echo "Assembled macOS bundle:"
echo "  Bundle:       $APP_DIR"
echo "  Version:      $VERSION (CFBundleVersion=$BUILD_NUMBER)"
echo "  Channel:      $CHANNEL"
echo "  Arch:         $ARCH ($EXPECTED_MACHO_ARCH)"
echo "  Bundled srv:  $BUNDLED_RUNTIME"
echo "  Ad-hoc sign:  $AD_HOC"
echo "  Archive:      $ZIP_PATH"
