#!/usr/bin/env bash
# Validates an assembled (ad-hoc or Developer ID signed) Usine.app bundle
# against the desktop packaging and code-signing contract.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: validate-macos-app.sh \
  --bundle <Usine.app> \
  --version <version> \
  --channel <stable|next|dev> \
  --arch <arm64|x64> \
  [--mode signed|ad-hoc] \
  [--team-id <TEAM_ID>] \
  [--require-bundled] \
  [--skip-spctl]

Options:
  --bundle <path>     Path to Usine.app bundle.
  --version <version> Expected CFBundleShortVersionString.
  --channel <channel> Expected UsineBuildChannel (stable, next, or dev).
  --arch <arch>       Expected binary architecture (arm64 or x64).
  --mode <mode>       Signature mode to verify: signed (default) or ad-hoc.
  --team-id <id>      Apple Developer Team ID (required when --mode signed).
  --require-bundled   Require bundled Node.js and @usine/server payloads inside Resources.
  --skip-spctl        Skip spctl Gatekeeper assessment in signed mode.
  -h, --help          Show this help message.
EOF
}

BUNDLE=""
VERSION=""
CHANNEL=""
ARCH=""
MODE="signed"
TEAM_ID=""
REQUIRE_BUNDLED=false
SKIP_SPCTL=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle)
      [[ $# -ge 2 ]] || { echo "error: --bundle requires a value" >&2; exit 64; }
      BUNDLE="$2"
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
    --mode)
      [[ $# -ge 2 ]] || { echo "error: --mode requires a value" >&2; exit 64; }
      MODE="$2"
      shift 2
      ;;
    --team-id)
      [[ $# -ge 2 ]] || { echo "error: --team-id requires a value" >&2; exit 64; }
      TEAM_ID="$2"
      shift 2
      ;;
    --require-bundled)
      REQUIRE_BUNDLED=true
      shift
      ;;
    --skip-spctl)
      SKIP_SPCTL=true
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

if [[ -z "$BUNDLE" || -z "$VERSION" || -z "$CHANNEL" || -z "$ARCH" ]]; then
  echo "error: --bundle, --version, --channel, and --arch are required" >&2
  usage >&2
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

case "$MODE" in
  signed|ad-hoc) ;;
  *)
    echo "error: --mode must be signed or ad-hoc (got '$MODE')" >&2
    exit 64
    ;;
esac

if [[ "$MODE" == "signed" ]]; then
  if [[ -z "$TEAM_ID" ]]; then
    echo "error: --team-id is required when --mode signed" >&2
    exit 64
  fi
  if [[ ! "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
    echo "error: --team-id must be a 10-character uppercase alphanumeric Apple Team ID (got '$TEAM_ID')" >&2
    exit 64
  fi
fi

# Strip trailing slashes so basename checks work cleanly.
while [[ "$BUNDLE" == */ && "$BUNDLE" != "/" ]]; do
  BUNDLE="${BUNDLE%/}"
done

if [[ ! -d "$BUNDLE" ]]; then
  echo "error: bundle directory not found: $BUNDLE" >&2
  exit 1
fi

BUNDLE_BASENAME=$(basename "$BUNDLE")
if [[ "$BUNDLE_BASENAME" != "Usine.app" ]]; then
  echo "error: bundle name must be Usine.app (got '$BUNDLE_BASENAME')" >&2
  exit 1
fi

for cmd in plutil lipo codesign; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required macOS tool not found: $cmd" >&2
    exit 1
  fi
done

if [[ ! -x /usr/libexec/PlistBuddy ]]; then
  echo "error: required macOS tool not found: /usr/libexec/PlistBuddy" >&2
  exit 1
fi

PLIST="$BUNDLE/Contents/Info.plist"
if [[ ! -f "$PLIST" ]]; then
  echo "error: Info.plist not found: $PLIST" >&2
  exit 1
fi

plutil -lint "$PLIST" >/dev/null

if grep -qE '@[A-Z0-9_]+@' "$PLIST"; then
  echo "error: unreplaced template placeholders found in $PLIST" >&2
  exit 1
fi

assert_plist_eq() {
  local key="$1"
  local expected="$2"
  local actual
  if ! actual=$(/usr/libexec/PlistBuddy -c "Print :${key}" "$PLIST" 2>/dev/null); then
    echo "error: missing Info.plist key '$key'" >&2
    exit 1
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo "error: Info.plist key '$key' mismatch: expected '$expected', got '$actual'" >&2
    exit 1
  fi
}

assert_plist_eq "CFBundleDisplayName" "Usine"
assert_plist_eq "CFBundleName" "Usine"
assert_plist_eq "CFBundleIdentifier" "dev.usine.desktop"
assert_plist_eq "CFBundleExecutable" "usine-rune"
assert_plist_eq "CFBundleIconFile" "AppIcon"
assert_plist_eq "CFBundlePackageType" "APPL"
assert_plist_eq "CFBundleShortVersionString" "$VERSION"
assert_plist_eq "UsineBuildChannel" "$CHANNEL"
assert_plist_eq "LSMinimumSystemVersion" "14.0"
assert_plist_eq "CFBundleURLTypes:0:CFBundleURLName" "dev.usine.desktop"
assert_plist_eq "CFBundleURLTypes:0:CFBundleURLSchemes:0" "usine-desktop"

BUNDLE_VERSION=$(/usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$PLIST" 2>/dev/null || true)
if [[ ! "$BUNDLE_VERSION" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
  echo "error: Info.plist CFBundleVersion must be 1 to 3 dot-separated integers (got '$BUNDLE_VERSION')" >&2
  exit 1
fi

ICON_FILE="$BUNDLE/Contents/Resources/AppIcon.icns"
if [[ ! -s "$ICON_FILE" ]]; then
  echo "error: missing or empty bundle icon: $ICON_FILE" >&2
  exit 1
fi

BIN_FILE="$BUNDLE/Contents/MacOS/usine-rune"
if [[ ! -f "$BIN_FILE" || ! -x "$BIN_FILE" ]]; then
  echo "error: missing or non-executable binary: $BIN_FILE" >&2
  exit 1
fi

ACTUAL_ARCHS=$(lipo -archs "$BIN_FILE")
if [[ "$ACTUAL_ARCHS" != "$EXPECTED_MACHO_ARCH" ]]; then
  echo "error: binary architecture mismatch: expected '$EXPECTED_MACHO_ARCH', got '$ACTUAL_ARCHS'" >&2
  exit 1
fi

BUNDLE_SYMLINKS=$(find "$BUNDLE" -type l)
if [[ -n "$BUNDLE_SYMLINKS" ]]; then
  echo "error: unexpected symlink inside Usine.app: $BUNDLE_SYMLINKS" >&2
  exit 1
fi

NODE_BIN="$BUNDLE/Contents/Resources/node/bin/node"
SERVER_DIR="$BUNDLE/Contents/Resources/server"
HAS_BUNDLED=false
if [[ -e "$BUNDLE/Contents/Resources/node" || -e "$SERVER_DIR" || "$REQUIRE_BUNDLED" == "true" ]]; then
  HAS_BUNDLED=true
  if [[ ! -f "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
    echo "error: missing or non-executable bundled node binary: $NODE_BIN" >&2
    exit 1
  fi
  NODE_ARCHS=$(lipo -archs "$NODE_BIN")
  if [[ "$NODE_ARCHS" != "$EXPECTED_MACHO_ARCH" ]]; then
    echo "error: bundled node architecture mismatch: expected '$EXPECTED_MACHO_ARCH', got '$NODE_ARCHS'" >&2
    exit 1
  fi
  if [[ ! -f "$SERVER_DIR/node_modules/@usine/server/dist/main.js" && ! -f "$SERVER_DIR/dist/main.js" ]]; then
    echo "error: bundled @usine/server entry point missing in $SERVER_DIR" >&2
    exit 1
  fi
fi

codesign --verify --deep --strict --verbose=2 "$BUNDLE"

ENTITLEMENTS_XML=$(codesign --display --entitlements - --xml "$BUNDLE" 2>/dev/null || true)
if grep -q "com.apple.security.app-sandbox" <<< "$ENTITLEMENTS_XML"; then
  echo "error: bundle must not carry com.apple.security.app-sandbox entitlement" >&2
  exit 1
fi

CODESIGN_INFO=$(codesign --display --verbose=2 "$BUNDLE" 2>&1)

if ! grep -qx "Identifier=dev.usine.desktop" <<< "$CODESIGN_INFO"; then
  echo "error: codesign Identifier is not dev.usine.desktop" >&2
  echo "$CODESIGN_INFO" >&2
  exit 1
fi

if [[ "$MODE" == "ad-hoc" ]]; then
  if ! grep -qx "Signature=adhoc" <<< "$CODESIGN_INFO"; then
    echo "error: expected ad-hoc signature in --mode ad-hoc" >&2
    echo "$CODESIGN_INFO" >&2
    exit 1
  fi
else
  if ! grep -q "^Authority=Developer ID Application:" <<< "$CODESIGN_INFO"; then
    echo "error: missing Developer ID Application signing authority" >&2
    echo "$CODESIGN_INFO" >&2
    exit 1
  fi

  if ! grep -qx "TeamIdentifier=${TEAM_ID}" <<< "$CODESIGN_INFO"; then
    echo "error: TeamIdentifier does not match expected '$TEAM_ID'" >&2
    echo "$CODESIGN_INFO" >&2
    exit 1
  fi

  if ! grep -qE "flags=.*\(.*runtime.*\)" <<< "$CODESIGN_INFO"; then
    echo "error: Hardened Runtime flag (runtime) is not enabled on signed bundle" >&2
    echo "$CODESIGN_INFO" >&2
    exit 1
  fi

  SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  RUNE_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
  REQ_TEMPLATE="$RUNE_DIR/packaging/macos/update-requirement.txt.in"
  if [[ ! -f "$REQ_TEMPLATE" ]]; then
    echo "error: update requirement template not found: $REQ_TEMPLATE" >&2
    exit 1
  fi

  RENDERED_REQ=$(TPL_TEAM_ID="$TEAM_ID" awk '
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
      print replace_all($0, "@TEAM_ID@", ENVIRON["TPL_TEAM_ID"])
    }
  ' "$REQ_TEMPLATE")

  if grep -qE '@[A-Z0-9_]+@' <<< "$RENDERED_REQ"; then
    echo "error: unreplaced placeholder in rendered update requirement" >&2
    exit 1
  fi

  codesign --verify --strict -R "=${RENDERED_REQ}" "$BUNDLE"

  if [[ "$SKIP_SPCTL" != "true" ]]; then
    if ! command -v spctl >/dev/null 2>&1; then
      echo "error: spctl not found (pass --skip-spctl to bypass Gatekeeper assessment)" >&2
      exit 1
    fi
    spctl --assess --type execute --verbose=4 "$BUNDLE"
  fi
fi

if [[ "$HAS_BUNDLED" == "true" ]]; then
  codesign --verify --strict --verbose=2 "$NODE_BIN"
  NODE_ENTITLEMENTS=$(codesign --display --entitlements - --xml "$NODE_BIN" 2>/dev/null || true)
  if ! grep -q "com.apple.security.cs.allow-jit" <<< "$NODE_ENTITLEMENTS"; then
    echo "error: bundled node binary is missing com.apple.security.cs.allow-jit entitlement" >&2
    exit 1
  fi
  if grep -q "com.apple.security.get-task-allow" <<< "$NODE_ENTITLEMENTS"; then
    echo "error: bundled node binary must not carry com.apple.security.get-task-allow" >&2
    exit 1
  fi
  if grep -q "com.apple.security.app-sandbox" <<< "$NODE_ENTITLEMENTS"; then
    echo "error: bundled node binary must not carry com.apple.security.app-sandbox" >&2
    exit 1
  fi

  NODE_CODESIGN_INFO=$(codesign --display --verbose=2 "$NODE_BIN" 2>&1)
  if ! grep -qx "Identifier=dev.usine.desktop.node" <<< "$NODE_CODESIGN_INFO"; then
    echo "error: bundled node codesign Identifier is not dev.usine.desktop.node" >&2
    echo "$NODE_CODESIGN_INFO" >&2
    exit 1
  fi
  if [[ "$MODE" == "ad-hoc" ]]; then
    if ! grep -qx "Signature=adhoc" <<< "$NODE_CODESIGN_INFO"; then
      echo "error: expected ad-hoc signature on bundled node in --mode ad-hoc" >&2
      echo "$NODE_CODESIGN_INFO" >&2
      exit 1
    fi
  else
    if ! grep -q "^Authority=Developer ID Application:" <<< "$NODE_CODESIGN_INFO"; then
      echo "error: bundled node missing Developer ID Application signing authority" >&2
      echo "$NODE_CODESIGN_INFO" >&2
      exit 1
    fi
    if ! grep -qx "TeamIdentifier=${TEAM_ID}" <<< "$NODE_CODESIGN_INFO"; then
      echo "error: bundled node TeamIdentifier does not match expected '$TEAM_ID'" >&2
      echo "$NODE_CODESIGN_INFO" >&2
      exit 1
    fi
    if ! grep -qE "flags=.*\(.*runtime.*\)" <<< "$NODE_CODESIGN_INFO"; then
      echo "error: bundled node missing Hardened Runtime flag (runtime)" >&2
      echo "$NODE_CODESIGN_INFO" >&2
      exit 1
    fi
  fi
fi

echo "Validated $BUNDLE (version=$VERSION, build=$BUNDLE_VERSION, channel=$CHANNEL, arch=$ARCH, mode=$MODE, bundled=$HAS_BUNDLED)"
