#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

require_env CHANNEL VERSION GITHUB_SHA

repo="${GITHUB_REPOSITORY:-basaltbytes/usine}"
[[ "$repo" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "invalid GITHUB_REPOSITORY: $repo"
is_hex40 "$GITHUB_SHA" || die "GITHUB_SHA must be a 40-character lowercase hex commit SHA, got: $GITHUB_SHA"
is_valid_version "$VERSION" || die "VERSION is not a valid safe semver string: $VERSION"

case "$CHANNEL" in
  stable)
    case "$VERSION" in
      *-next.*|*-check.*)
        die "stable channel cannot publish prerelease version: $VERSION"
        ;;
    esac
    channel_tag="desktop-stable"
    prerelease="false"
    ;;
  next)
    case "$VERSION" in
      *-next.*)
        ;;
      *)
        die "next channel requires a -next. prerelease version, got: $VERSION"
        ;;
    esac
    channel_tag="desktop-next"
    prerelease="true"
    ;;
  check)
    channel_tag=""
    prerelease="true"
    ;;
  *)
    die "CHANNEL must be one of stable, next, or check; got: $CHANNEL"
    ;;
esac

release_tag="desktop-v${VERSION}"
notes_url="https://github.com/${repo}/releases/tag/${release_tag}"

emit() {
  local key="$1"
  local value="$2"
  write_github_output "$key" "$value"
  printf '%s=%s\n' "$key" "$value"
}

emit version "$VERSION"
emit channel "$CHANNEL"
emit commit_sha "$GITHUB_SHA"
emit release_tag "$release_tag"
emit channel_tag "$channel_tag"
emit prerelease "$prerelease"
emit notes_url "$notes_url"
