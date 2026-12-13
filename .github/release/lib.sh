#!/usr/bin/env bash
# Shared helpers for .github/release security-boundary scripts.
# Keep compatible with macOS bash 3.2 and Linux bash 5.x.

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

sha256() {
  local file="${1:-}"
  [ -f "$file" ] || die "sha256: file not found: $file"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    die "neither sha256sum nor shasum is available"
  fi
}

file_size() {
  local file="${1:-}"
  [ -f "$file" ] || die "file_size: file not found: $file"
  wc -c < "$file" | tr -d '[:space:]'
}

require_env() {
  local name
  for name in "$@"; do
    [ -n "${!name:-}" ] || die "missing required environment variable: $name"
  done
}

is_hex64() {
  [[ "${1:-}" =~ ^[0-9a-f]{64}$ ]]
}

is_hex40() {
  [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]]
}

is_valid_version() {
  [[ "${1:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$ ]]
}

decode_base64() {
  if command -v openssl >/dev/null 2>&1; then
    tr -d '\r\n ' | openssl base64 -d -A
  elif printf 'QQ==' | base64 --decode >/dev/null 2>&1; then
    tr -d '\r\n ' | base64 --decode
  else
    tr -d '\r\n ' | base64 -D
  fi
}

write_github_output() {
  local key="$1"
  local value="$2"
  case "$value" in
    *$'\n'*|*$'\r'*)
      die "output value for $key must not contain newlines"
      ;;
  esac
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s=%s\n' "$key" "$value" >> "$GITHUB_OUTPUT"
  fi
}
