#!/usr/bin/env bash
# Renders apps/rune/packaging/linux/usine.svg into:
#   - apps/rune/packaging/linux/usine-512.png (512x512 PNG for Linux packages)
#   - apps/rune/packaging/windows/AppIcon.ico (multi-size Windows icon)
#   - apps/rune/packaging/macos/AppIcon.icns (multi-size macOS icon bundle)
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: generate-icons.sh [--linux-only | --skip-macos]

Generates Linux PNG, Windows ICO, and macOS ICNS application icons from
apps/rune/packaging/linux/usine.svg.

Options:
  --linux-only  Only generate apps/rune/packaging/linux/usine-512.png (skip iconutil).
  --skip-macos  Generate only Linux and Windows icons.
  -h, --help    Show this help message.
EOF
}

SKIP_MACOS=false
LINUX_ONLY=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --linux-only)
      LINUX_ONLY=true
      shift
      ;;
    --skip-macos)
      SKIP_MACOS=true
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

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUNE_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
SVG_SOURCE="$RUNE_DIR/packaging/linux/usine.svg"
LINUX_PNG_OUT="$RUNE_DIR/packaging/linux/usine-512.png"
WINDOWS_ICO_OUT="$RUNE_DIR/packaging/windows/AppIcon.ico"
MACOS_ICNS_OUT="$RUNE_DIR/packaging/macos/AppIcon.icns"

if [[ ! -f "$SVG_SOURCE" ]]; then
  echo "error: SVG icon source not found: $SVG_SOURCE" >&2
  exit 1
fi

TMP_DIR=""
cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/usine-icons-XXXXXX")
MASTER_PNG="$TMP_DIR/usine-1024.png"

SVG_RENDERER=""
if command -v rsvg-convert >/dev/null 2>&1; then
  SVG_RENDERER="rsvg-convert"
elif command -v inkscape >/dev/null 2>&1; then
  SVG_RENDERER="inkscape"
elif command -v magick >/dev/null 2>&1; then
  SVG_RENDERER="magick"
elif command -v qlmanage >/dev/null 2>&1 && command -v sips >/dev/null 2>&1; then
  SVG_RENDERER="qlmanage"
else
  echo "error: no SVG rasterizer found (install librsvg/rsvg-convert, inkscape, imagemagick, or run on macOS)" >&2
  exit 1
fi

render_svg() {
  local size="$1"
  local out="$2"
  case "$SVG_RENDERER" in
    rsvg-convert)
      rsvg-convert -w "$size" -h "$size" "$SVG_SOURCE" -o "$out"
      ;;
    inkscape)
      inkscape --export-type=png --export-filename="$out" -w "$size" -h "$size" "$SVG_SOURCE" >/dev/null 2>&1
      ;;
    magick)
      magick -background none -density 1024 "$SVG_SOURCE" -resize "${size}x${size}" "$out"
      ;;
    qlmanage)
      local ql_dir="$TMP_DIR/ql-${size}"
      mkdir -p "$ql_dir"
      qlmanage -t -s "$size" -o "$ql_dir" "$SVG_SOURCE" >/dev/null 2>&1
      local svg_name
      svg_name=$(basename "$SVG_SOURCE")
      local rendered="$ql_dir/${svg_name}.png"
      if [[ ! -s "$rendered" ]]; then
        echo "error: qlmanage failed to render $SVG_SOURCE" >&2
        exit 1
      fi
      sips -z "$size" "$size" "$rendered" --out "$out" >/dev/null
      ;;
  esac
}

resize_from_master() {
  local size="$1"
  local out="$2"
  if [[ "$size" -eq 1024 ]]; then
    cp "$MASTER_PNG" "$out"
  elif [[ "$SVG_RENDERER" == "rsvg-convert" ]]; then
    # Rasterizing directly from vector source keeps small icon sizes crisp.
    rsvg-convert -w "$size" -h "$size" "$SVG_SOURCE" -o "$out"
  elif command -v sips >/dev/null 2>&1; then
    sips -z "$size" "$size" "$MASTER_PNG" --out "$out" >/dev/null
  elif command -v magick >/dev/null 2>&1; then
    magick "$MASTER_PNG" -resize "${size}x${size}" "$out"
  else
    render_svg "$size" "$out"
  fi
}

echo "Rendering 1024x1024 master PNG via $SVG_RENDERER..."
render_svg 1024 "$MASTER_PNG"
if [[ ! -s "$MASTER_PNG" ]]; then
  echo "error: failed to generate 1024x1024 master PNG" >&2
  exit 1
fi

mkdir -p "$(dirname "$LINUX_PNG_OUT")"
resize_from_master 512 "$LINUX_PNG_OUT"
if [[ ! -s "$LINUX_PNG_OUT" ]]; then
  echo "error: failed to generate $LINUX_PNG_OUT" >&2
  exit 1
fi
echo "Generated $LINUX_PNG_OUT"

if [[ "$LINUX_ONLY" == "true" ]]; then
  exit 0
fi

mkdir -p "$(dirname "$WINDOWS_ICO_OUT")"
sizes=(16 24 32 48 64 128 256)
for size in "${sizes[@]}"; do
  resize_from_master "$size" "$TMP_DIR/$size.png"
done
# ICO stores a directory of offsets followed by the original PNG images.
python3 - "$TMP_DIR" "$WINDOWS_ICO_OUT" "${sizes[@]}" <<'PYTHON'
import struct
import sys
from pathlib import Path

source, output, *sizes = sys.argv[1:]
images = [Path(source, f"{size}.png").read_bytes() for size in sizes]
offset = 6 + 16 * len(images)
with open(output, "wb") as icon:
    icon.write(struct.pack("<HHH", 0, 1, len(images)))
    for size, image in zip(sizes, images):
        dimension = int(size) % 256
        icon.write(struct.pack("<BBBBHHII", dimension, dimension, 0, 0, 1, 32, len(image), offset))
        offset += len(image)
    icon.writelines(images)
PYTHON
echo "Generated $WINDOWS_ICO_OUT"

if [[ "$SKIP_MACOS" == "true" ]]; then
  exit 0
fi

if ! command -v iconutil >/dev/null 2>&1; then
  echo "error: iconutil is required to build $MACOS_ICNS_OUT (run on macOS or pass --linux-only)" >&2
  exit 1
fi

ICONSET_DIR="$TMP_DIR/AppIcon.iconset"
mkdir -p "$ICONSET_DIR"

resize_from_master 16   "$ICONSET_DIR/icon_16x16.png"
resize_from_master 32   "$ICONSET_DIR/icon_16x16@2x.png"
resize_from_master 32   "$ICONSET_DIR/icon_32x32.png"
resize_from_master 64   "$ICONSET_DIR/icon_32x32@2x.png"
resize_from_master 128  "$ICONSET_DIR/icon_128x128.png"
resize_from_master 256  "$ICONSET_DIR/icon_128x128@2x.png"
resize_from_master 256  "$ICONSET_DIR/icon_256x256.png"
resize_from_master 512  "$ICONSET_DIR/icon_256x256@2x.png"
resize_from_master 512  "$ICONSET_DIR/icon_512x512.png"
resize_from_master 1024 "$ICONSET_DIR/icon_512x512@2x.png"

mkdir -p "$(dirname "$MACOS_ICNS_OUT")"
iconutil -c icns "$ICONSET_DIR" -o "$MACOS_ICNS_OUT"
if [[ ! -s "$MACOS_ICNS_OUT" ]]; then
  echo "error: failed to generate $MACOS_ICNS_OUT" >&2
  exit 1
fi
echo "Generated $MACOS_ICNS_OUT"
