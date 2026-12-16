#!/usr/bin/env bash
# Renders apps/rune/packaging/homebrew/usine.rb.in into a validated Homebrew
# cask definition for basaltbytes/homebrew-tap.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: render-homebrew-cask.sh \
  --version <version> \
  --arm64-sha256 <hex> \
  --x64-sha256 <hex> \
  --out <path> \
  [--repo <owner/name>] \
  [--arm64-url <url>] \
  [--x64-url <url>]

Options:
  --version <version>   Stable SemVer release version (e.g. 0.1.0).
  --repo <owner/name>   GitHub repository slug (default: basaltbytes/usine).
  --arm64-url <url>     Optional HTTPS download URL for macOS arm64 DMG (validated against repo/version).
  --arm64-sha256 <hex>  64-character lowercase SHA-256 hex digest for arm64 DMG.
  --x64-url <url>       Optional HTTPS download URL for macOS x64 DMG (validated against repo/version).
  --x64-sha256 <hex>    64-character lowercase SHA-256 hex digest for x64 DMG.
  --out <path>          Output path for rendered usine.rb cask file.
  -h, --help            Show this help message.
EOF
}

VERSION=""
REPO=""
ARM64_URL=""
ARM64_SHA256=""
X64_URL=""
X64_SHA256=""
OUT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || { echo "error: --version requires a value" >&2; exit 64; }
      VERSION="$2"
      shift 2
      ;;
    --repo)
      [[ $# -ge 2 ]] || { echo "error: --repo requires a value" >&2; exit 64; }
      REPO="$2"
      shift 2
      ;;
    --arm64-url)
      [[ $# -ge 2 ]] || { echo "error: --arm64-url requires a value" >&2; exit 64; }
      ARM64_URL="$2"
      shift 2
      ;;
    --arm64-sha256)
      [[ $# -ge 2 ]] || { echo "error: --arm64-sha256 requires a value" >&2; exit 64; }
      ARM64_SHA256="$2"
      shift 2
      ;;
    --x64-url)
      [[ $# -ge 2 ]] || { echo "error: --x64-url requires a value" >&2; exit 64; }
      X64_URL="$2"
      shift 2
      ;;
    --x64-sha256)
      [[ $# -ge 2 ]] || { echo "error: --x64-sha256 requires a value" >&2; exit 64; }
      X64_SHA256="$2"
      shift 2
      ;;
    --out)
      [[ $# -ge 2 ]] || { echo "error: --out requires a value" >&2; exit 64; }
      OUT="$2"
      shift 2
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

if [[ -z "$VERSION" || -z "$ARM64_SHA256" || -z "$X64_SHA256" || -z "$OUT" ]]; then
  echo "error: --version, --arm64-sha256, --x64-sha256, and --out are required" >&2
  usage >&2
  exit 64
fi

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]]; then
  echo "error: --version must be a valid SemVer string (got '$VERSION')" >&2
  exit 64
fi

validate_sha256() {
  local flag="$1"
  local sha="$2"
  if [[ ! "$sha" =~ ^[0-9a-f]{64}$ ]]; then
    echo "error: $flag must be a 64-character lowercase hexadecimal SHA-256 digest (got '$sha')" >&2
    exit 64
  fi
}

extract_repo_from_url() {
  local flag="$1"
  local url="$2"
  local arch="$3"
  if [[ "$url" =~ ^https://github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)/releases/download/desktop-v([^/]+)/usine-([^/]+)-macos-([a-z0-9]+)\.dmg$ ]]; then
    local url_repo="${BASH_REMATCH[1]}"
    local tag_ver="${BASH_REMATCH[2]}"
    local file_ver="${BASH_REMATCH[3]}"
    local file_arch="${BASH_REMATCH[4]}"
    if [[ "$tag_ver" != "$VERSION" || "$file_ver" != "$VERSION" || "$file_arch" != "$arch" ]]; then
      echo "error: $flag does not match version '$VERSION' and arch '$arch' (got '$url')" >&2
      exit 64
    fi
    printf '%s' "$url_repo"
  else
    echo "error: $flag must match https://github.com/<owner>/<repo>/releases/download/desktop-v<version>/usine-<version>-macos-${arch}.dmg (got '$url')" >&2
    exit 64
  fi
}

if [[ -n "$ARM64_URL" ]]; then
  arm64_repo=$(extract_repo_from_url "--arm64-url" "$ARM64_URL" "arm64")
  if [[ -z "$REPO" ]]; then
    REPO="$arm64_repo"
  elif [[ "$REPO" != "$arm64_repo" ]]; then
    echo "error: --arm64-url repository '$arm64_repo' does not match --repo '$REPO'" >&2
    exit 64
  fi
fi

if [[ -n "$X64_URL" ]]; then
  x64_repo=$(extract_repo_from_url "--x64-url" "$X64_URL" "x64")
  if [[ -z "$REPO" ]]; then
    REPO="$x64_repo"
  elif [[ "$REPO" != "$x64_repo" ]]; then
    echo "error: --x64-url repository '$x64_repo' does not match '$REPO'" >&2
    exit 64
  fi
fi

if [[ -z "$REPO" ]]; then
  REPO="basaltbytes/usine"
fi

if [[ ! "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
  echo "error: --repo must be a valid GitHub <owner>/<repo> slug (got '$REPO')" >&2
  exit 64
fi

validate_sha256 "--arm64-sha256" "$ARM64_SHA256"
validate_sha256 "--x64-sha256" "$X64_SHA256"

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUNE_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
TEMPLATE="$RUNE_DIR/packaging/homebrew/usine.rb.in"

if [[ ! -f "$TEMPLATE" ]]; then
  echo "error: Homebrew cask template not found: $TEMPLATE" >&2
  exit 1
fi

TMP_DIR=""
cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/usine-cask-XXXXXX")
RENDERED="$TMP_DIR/usine.rb"

TPL_VERSION="$VERSION" \
TPL_REPO="$REPO" \
TPL_ARM64_SHA256="$ARM64_SHA256" \
TPL_X64_SHA256="$X64_SHA256" \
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
      line = replace_all(line, "@REPO@", ENVIRON["TPL_REPO"])
      line = replace_all(line, "@ARM64_SHA256@", ENVIRON["TPL_ARM64_SHA256"])
      line = replace_all(line, "@X64_SHA256@", ENVIRON["TPL_X64_SHA256"])
      print line
    }
  ' "$TEMPLATE" > "$RENDERED"

if grep -qE '@[A-Z0-9_]+@' "$RENDERED"; then
  echo "error: unreplaced template placeholders remain in rendered cask" >&2
  exit 1
fi

if command -v ruby >/dev/null 2>&1; then
  ruby -c "$RENDERED" >/dev/null
fi

mkdir -p "$(dirname "$OUT")"
cp "$RENDERED" "$OUT"
echo "Rendered Homebrew cask: $OUT"
