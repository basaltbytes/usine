#!/bin/sh
# Installs the Antigravity CLI (`agy`) into /usr/local/bin/agy using the
# official installer script when HARNESS_BINARIES includes antigravity@<version>,
# and verifies the installed release is at least <version>.
set -eu

binaries=${HARNESS_BINARIES:-}
install_dir=${AGY_INSTALL_DIR:-/usr/local/bin}
installer_url=${AGY_INSTALLER_URL:-https://antigravity.google/cli/install.sh}

version=
for entry in $binaries; do
  case "$entry" in
    antigravity@*) version=${entry#antigravity@} ;;
  esac
done

if [ -z "$version" ]; then
  exit 0
fi

meets_minimum() {
  installed_ver=$(printf '%s' "$1" | sed -n 's/.*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)
  if [ -z "$installed_ver" ]; then
    return 1
  fi
  i_maj=${installed_ver%%.*}
  i_rest=${installed_ver#*.}
  i_min=${i_rest%%.*}
  i_pat=${i_rest#*.}
  m_maj=${2%%.*}
  m_rest=${2#*.}
  m_min=${m_rest%%.*}
  m_pat=${m_rest#*.}
  if [ "$i_maj" -ne "$m_maj" ]; then [ "$i_maj" -gt "$m_maj" ]; return; fi
  if [ "$i_min" -ne "$m_min" ]; then [ "$i_min" -gt "$m_min" ]; return; fi
  [ "$i_pat" -ge "$m_pat" ]
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -fsSL "$installer_url" -o "$work/install.sh"
HOME="$work" bash "$work/install.sh"
bin="$work/.local/bin/agy"
if [ ! -x "$bin" ]; then
  echo "error: Antigravity installer did not produce $bin" >&2
  exit 1
fi
reported=$("$bin" --version)
if ! meets_minimum "$reported" "$version"; then
  echo "error: Antigravity CLI $reported is older than required $version" >&2
  exit 1
fi
install -m 0755 "$bin" "$install_dir/agy"
echo "Antigravity CLI $reported installed as $install_dir/agy (minimum $version)"
