#!/usr/bin/env bash
# Sourced inside the macOS signing step to provision an ephemeral keychain and
# App Store Connect notary key inside a private 0700 directory.
# Secrets stay in this shell's memory/temp dir and are never written to $GITHUB_ENV.

macos_credentials_cleanup() {
  if [ -n "${USINE_KEYCHAIN:-}" ] && command -v security >/dev/null 2>&1; then
    security delete-keychain "$USINE_KEYCHAIN" >/dev/null 2>&1 || true
  fi
  if [ -n "${USINE_CRED_DIR:-}" ] && [ -d "${USINE_CRED_DIR}" ]; then
    rm -rf "$USINE_CRED_DIR"
  fi
  unset USINE_KEYCHAIN USINE_NOTARY_KEY USINE_SIGNING_IDENTITY USINE_CRED_DIR
}

macos_credentials_setup() {
  local script_dir
  script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  # shellcheck source=lib.sh
  source "$script_dir/lib.sh"

  require_env \
    APPLE_SIGNING_CERTIFICATE_BASE64 \
    APPLE_SIGNING_PASSWORD \
    APPLE_NOTARY_KEY_BASE64 \
    APPLE_NOTARY_KEY_ID \
    APPLE_NOTARY_ISSUER \
    APPLE_TEAM_ID

  [[ "$APPLE_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] || die "APPLE_TEAM_ID must be a 10-character alphanumeric team ID"

  USINE_CRED_DIR=$(mktemp -d "${RUNNER_TEMP:-/tmp}/usine-macos-cred.XXXXXX")
  chmod 700 "$USINE_CRED_DIR"

  USINE_KEYCHAIN="$USINE_CRED_DIR/signing.keychain-db"
  USINE_NOTARY_KEY="$USINE_CRED_DIR/AuthKey.p8"
  local p12_path="$USINE_CRED_DIR/certificate.p12"

  (
    umask 077
    printf '%s' "$APPLE_SIGNING_CERTIFICATE_BASE64" | decode_base64 > "$p12_path"
    printf '%s' "$APPLE_NOTARY_KEY_BASE64" | decode_base64 > "$USINE_NOTARY_KEY"
  )
  [ -s "$p12_path" ] || die "decoded APPLE_SIGNING_CERTIFICATE_BASE64 is empty"
  [ -s "$USINE_NOTARY_KEY" ] || die "decoded APPLE_NOTARY_KEY_BASE64 is empty"

  local keychain_pw
  keychain_pw=$(openssl rand -hex 32)

  security create-keychain -p "$keychain_pw" "$USINE_KEYCHAIN"
  security set-keychain-settings -lut 21600 "$USINE_KEYCHAIN"
  security unlock-keychain -p "$keychain_pw" "$USINE_KEYCHAIN"

  # Preserve existing user keychains so Apple intermediate CAs remain discoverable.
  local existing_keychains=()
  local line
  while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%\"}"
    line="${line#\"}"
    if [ -n "$line" ]; then
      existing_keychains+=("$line")
    fi
  done < <(security list-keychains -d user)

  if [ "${#existing_keychains[@]}" -gt 0 ]; then
    security list-keychains -d user -s "$USINE_KEYCHAIN" "${existing_keychains[@]}"
  else
    security list-keychains -d user -s "$USINE_KEYCHAIN"
  fi

  security import "$p12_path" \
    -P "$APPLE_SIGNING_PASSWORD" \
    -A \
    -t cert \
    -f pkcs12 \
    -k "$USINE_KEYCHAIN" >/dev/null
  rm -f "$p12_path"

  security set-key-partition-list \
    -S apple-tool:,apple:,codesign: \
    -k "$keychain_pw" \
    "$USINE_KEYCHAIN" >/dev/null
  unset keychain_pw

  local identities count
  identities=$(security find-identity -v -p codesigning "$USINE_KEYCHAIN" \
    | grep "Developer ID Application:" \
    | grep "(${APPLE_TEAM_ID})" || true)
  count=$(printf '%s\n' "$identities" | grep -c "Developer ID Application:" || true)
  if [ "$count" -ne 1 ]; then
    die "expected exactly 1 Developer ID Application identity for team ${APPLE_TEAM_ID} in ephemeral keychain, found ${count}"
  fi

  USINE_SIGNING_IDENTITY=$(printf '%s\n' "$identities" | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p')
  [ -n "$USINE_SIGNING_IDENTITY" ] || die "failed to parse Developer ID Application identity"

  export USINE_CRED_DIR USINE_KEYCHAIN USINE_NOTARY_KEY USINE_SIGNING_IDENTITY
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  printf 'error: source macos-credentials.sh inside the signing step instead of executing it directly\n' >&2
  exit 64
fi
