#!/usr/bin/env bash
# Packages a compiled Linux usine-rune binary into:
#   - usine-<version>-linux-<arch>.tar.gz (raw executable tarball)
#   - usine-<version>-linux-<arch>.deb    (Debian/Ubuntu package via nfpm)
#   - usine-<version>-linux-<arch>.rpm    (Fedora/RHEL package via nfpm)
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: package-linux.sh \
  --binary <path> \
  --version <version> \
  --arch <x64|arm64> \
  --out-dir <dir> \
  [--skip-nfpm]

Options:
  --binary <path>      Path to compiled Linux usine-rune executable.
  --version <version>  SemVer release version (e.g. 0.1.0 or 0.1.1-next.42.gabcdef0.1.1).
  --arch <arch>        Target architecture: x64 or arm64.
  --out-dir <dir>      Output directory for release artifacts.
  --skip-nfpm          Only create the .tar.gz tarball (skip .deb and .rpm).
  -h, --help           Show this help message.
EOF
}

BINARY=""
VERSION=""
ARCH=""
OUT_DIR=""
SKIP_NFPM=false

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
    --skip-nfpm)
      SKIP_NFPM=true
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

if [[ -z "$BINARY" || -z "$VERSION" || -z "$ARCH" || -z "$OUT_DIR" ]]; then
  echo "error: --binary, --version, --arch, and --out-dir are required" >&2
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

case "$ARCH" in
  x64)   NFPM_ARCH="amd64" ;;
  arm64) NFPM_ARCH="arm64" ;;
  *)
    echo "error: --arch must be x64 or arm64 (got '$ARCH')" >&2
    exit 64
    ;;
esac

# Normalizes SemVer prereleases with a tilde so dpkg and rpm sort prereleases
# strictly before the matching stable release (RPM also disallows '-' in Version).
normalize_package_version() {
  local ver="$1"
  local no_build="${ver%%+*}"
  local core="${no_build%%-*}"
  if [[ "$no_build" == *-* ]]; then
    local pre="${no_build#*-}"
    pre="${pre//-/.}"
    printf '%s~%s\n' "$core" "$pre"
  else
    printf '%s\n' "$core"
  fi
}

PACKAGE_VERSION=$(normalize_package_version "$VERSION")
if [[ ! "$PACKAGE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(~[0-9A-Za-z.]+)?$ ]]; then
  echo "error: normalized package version '$PACKAGE_VERSION' is invalid" >&2
  exit 1
fi

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUNE_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
LINUX_PKG_DIR="$RUNE_DIR/packaging/linux"
NFPM_TEMPLATE="$LINUX_PKG_DIR/nfpm.yaml.in"
SVG_ICON="$LINUX_PKG_DIR/usine.svg"
PNG_ICON="$LINUX_PKG_DIR/usine-512.png"
DESKTOP_ENTRY="$LINUX_PKG_DIR/dev.usine.desktop.desktop"

for asset in "$NFPM_TEMPLATE" "$SVG_ICON" "$PNG_ICON" "$DESKTOP_ENTRY"; do
  if [[ ! -s "$asset" ]]; then
    echo "error: required Linux packaging asset missing or empty: $asset" >&2
    exit 1
  fi
done

BINARY_ABS="$(cd "$(dirname "$BINARY")" && pwd)/$(basename "$BINARY")"

mkdir -p "$OUT_DIR"
OUT_DIR_ABS=$(cd "$OUT_DIR" && pwd)

TMP_DIR=""
cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/usine-linux-pkg-XXXXXX")

# 1. Raw executable tarball for direct installs and in-app updates.
STAGE_DIR="$TMP_DIR/tarball"
mkdir -p "$STAGE_DIR"
install -m 0755 "$BINARY_ABS" "$STAGE_DIR/usine-rune"

TARBALL_PATH="$OUT_DIR_ABS/usine-${VERSION}-linux-${ARCH}.tar.gz"
rm -f "$TARBALL_PATH"
COPYFILE_DISABLE=1 tar -czf "$TARBALL_PATH" -C "$STAGE_DIR" usine-rune
echo "Created $TARBALL_PATH"

if [[ "$SKIP_NFPM" == "true" ]]; then
  exit 0
fi

if ! command -v nfpm >/dev/null 2>&1; then
  echo "error: nfpm is required to build .deb and .rpm packages (or pass --skip-nfpm)" >&2
  exit 1
fi

# 2. Render nfpm.yaml and build .deb and .rpm packages.
NFPM_CONFIG="$TMP_DIR/nfpm.yaml"
TPL_ARCH="$NFPM_ARCH" \
TPL_PACKAGE_VERSION="$PACKAGE_VERSION" \
TPL_BINARY_PATH="$BINARY_ABS" \
TPL_SVG_ICON_PATH="$SVG_ICON" \
TPL_PNG_ICON_PATH="$PNG_ICON" \
TPL_DESKTOP_ENTRY_PATH="$DESKTOP_ENTRY" \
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
      line = replace_all(line, "@ARCH@", ENVIRON["TPL_ARCH"])
      line = replace_all(line, "@PACKAGE_VERSION@", ENVIRON["TPL_PACKAGE_VERSION"])
      line = replace_all(line, "@BINARY_PATH@", ENVIRON["TPL_BINARY_PATH"])
      line = replace_all(line, "@SVG_ICON_PATH@", ENVIRON["TPL_SVG_ICON_PATH"])
      line = replace_all(line, "@PNG_ICON_PATH@", ENVIRON["TPL_PNG_ICON_PATH"])
      line = replace_all(line, "@DESKTOP_ENTRY_PATH@", ENVIRON["TPL_DESKTOP_ENTRY_PATH"])
      print line
    }
  ' "$NFPM_TEMPLATE" > "$NFPM_CONFIG"

if grep -qE '@[A-Z0-9_]+@' "$NFPM_CONFIG"; then
  echo "error: unreplaced template placeholders remain in $NFPM_CONFIG" >&2
  exit 1
fi

DEB_PATH="$OUT_DIR_ABS/usine-${VERSION}-linux-${ARCH}.deb"
RPM_PATH="$OUT_DIR_ABS/usine-${VERSION}-linux-${ARCH}.rpm"
rm -f "$DEB_PATH" "$RPM_PATH"

nfpm pkg --config "$NFPM_CONFIG" --packager deb --target "$DEB_PATH"
echo "Created $DEB_PATH"

nfpm pkg --config "$NFPM_CONFIG" --packager rpm --target "$RPM_PATH"
echo "Created $RPM_PATH"
