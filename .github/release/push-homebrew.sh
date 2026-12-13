#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

cask_file="${1:-}"
version="${2:-}"

if [ -z "$cask_file" ] || [ -z "$version" ]; then
  die "Usage: push-homebrew.sh <cask-file> <version>"
fi

[ -f "$cask_file" ] && [ -s "$cask_file" ] || die "cask file not found or empty: $cask_file"
is_valid_version "$version" || die "invalid version: $version"

require_env HOMEBREW_TAP_DEPLOY_KEY

tap_repo="${HOMEBREW_TAP_REPO:-git@github.com:basaltbytes/homebrew-tap.git}"
tap_branch="${HOMEBREW_TAP_BRANCH:-main}"

tmp_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/usine-homebrew-push.XXXXXX")
chmod 700 "$tmp_dir"
trap 'rm -rf "$tmp_dir"' EXIT

key_file="$tmp_dir/deploy_key"
known_hosts="$tmp_dir/known_hosts"
(
  umask 077
  printf '%s\n' "$HOMEBREW_TAP_DEPLOY_KEY" > "$key_file"
)
chmod 600 "$key_file"

export GIT_SSH_COMMAND="ssh -i ${key_file} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${known_hosts}"

tap_dir="$tmp_dir/tap"
git clone --depth 1 --branch "$tap_branch" "$tap_repo" "$tap_dir"

mkdir -p "$tap_dir/Casks"
cp "$cask_file" "$tap_dir/Casks/usine.rb"

if [ -z "$(git -C "$tap_dir" status --porcelain -- Casks/usine.rb)" ]; then
  printf 'Homebrew cask Casks/usine.rb is already up to date for %s.\n' "$version"
  exit 0
fi

git -C "$tap_dir" config user.name "usine-release[bot]"
git -C "$tap_dir" config user.email "release@usine.dev"
git -C "$tap_dir" add Casks/usine.rb
git -C "$tap_dir" commit -m "usine ${version}"
git -C "$tap_dir" push origin "$tap_branch"

printf 'Pushed Casks/usine.rb (%s) to %s (%s).\n' "$version" "$tap_repo" "$tap_branch"
