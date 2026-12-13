#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

binary="${1:-}"
max_glibc="${2:-2.36}"

[ -n "$binary" ] || die "Usage: check-glibc-floor.sh <binary> [max-glibc=2.36]"
[ -f "$binary" ] || die "binary not found: $binary"
[[ "$max_glibc" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || die "invalid max-glibc version: $max_glibc"

version_gt() {
  local a="$1"
  local b="$2"
  local a1 a2 a3 b1 b2 b3
  IFS='.' read -r a1 a2 a3 <<< "$a"
  IFS='.' read -r b1 b2 b3 <<< "$b"
  a3="${a3:-0}"
  b3="${b3:-0}"
  if [ "$a1" -ne "$b1" ]; then
    [ "$a1" -gt "$b1" ]
    return
  fi
  if [ "$a2" -ne "$b2" ]; then
    [ "$a2" -gt "$b2" ]
    return
  fi
  [ "$a3" -gt "$b3" ]
}

if command -v objdump >/dev/null 2>&1; then
  sym_output=$(objdump -T "$binary")
elif command -v readelf >/dev/null 2>&1; then
  sym_output=$(readelf --version-info "$binary")
else
  die "neither objdump nor readelf is available to inspect glibc symbol versions"
fi

versions=$(printf '%s\n' "$sym_output" | grep -Eo 'GLIBC_[0-9]+\.[0-9]+(\.[0-9]+)?' | sed 's/^GLIBC_//' | LC_ALL=C sort -u || true)

if [ -z "$versions" ]; then
  printf 'No GLIBC_* symbol versions found in %s (floor <= %s OK)\n' "$binary" "$max_glibc"
  exit 0
fi

highest="0.0.0"
offending=()
while IFS= read -r ver; do
  [ -n "$ver" ] || continue
  if version_gt "$ver" "$highest"; then
    highest="$ver"
  fi
  if version_gt "$ver" "$max_glibc"; then
    offending+=("GLIBC_${ver}")
  fi
done <<< "$versions"

if [ "${#offending[@]}" -gt 0 ]; then
  die "$binary exceeds glibc floor ${max_glibc}: found ${offending[*]}"
fi

printf '%s max GLIBC version is %s (floor <= %s OK)\n' "$binary" "$highest" "$max_glibc"
