#!/bin/sh
# Lists every ELF file in the tool tree at $1 (default /opt/usine) with its
# kind, interpreter, needed libraries, and the newest glibc symbol version it
# references. Run it in a container with `file` and `binutils`:
#   docker run --rm -v usine-probe-tools:/opt/usine:ro -v "$PWD":/probe:ro \
#     debian:trixie-slim sh -c 'apt-get update -qq && apt-get install -y -qq file binutils >/dev/null && sh /probe/inspect-binaries.sh'
set -eu
root=${1:-/opt/usine}
find "$root" -type f -size +8k | while IFS= read -r path; do
  kind=$(file -b "$path")
  case "$kind" in ELF*) ;; *) continue ;; esac
  linkage=static
  case "$kind" in *"dynamically linked"*) linkage=dynamic ;; esac
  interpreter=$(readelf -l "$path" 2>/dev/null | sed -n 's/.*program interpreter: \(.*\)\]/\1/p')
  needed=$(readelf -d "$path" 2>/dev/null | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | tr '\n' ' ')
  glibc=$(objdump -T "$path" 2>/dev/null | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -n 1)
  size=$(du -h "$path" | cut -f1)
  printf '%s\n  size=%s linkage=%s interpreter=%s\n  needed=%s\n  newest-glibc-symbol=%s\n  file=%s\n' \
    "${path#"$root"/}" "$size" "$linkage" "${interpreter:-none}" "${needed:-none}" "${glibc:-none}" "$kind"
done
