#!/usr/bin/env python3
"""Writes a Finder .DS_Store file for a mounted macOS DMG volume without Finder GUI or pip deps.

Usage:
  write-dmg-dsstore.py <mount-dir> <volume-name> <background-relpath>

Example:
  write-dmg-dsstore.py /Volumes/Usine Usine .background/background.tiff
"""

from __future__ import annotations

import os
import plistlib
import struct
import sys
from pathlib import Path

MAC_EPOCH_OFFSET = 2082844800  # Seconds between 1904-01-01 and 1970-01-01.

# Installer window geometry (600x380 content area + 28px Finder titlebar).
WINDOW_X = 200
WINDOW_Y = 160
WINDOW_WIDTH = 600
WINDOW_CONTENT_HEIGHT = 380
WINDOW_TITLEBAR_HEIGHT = 28

ICON_SIZE = 112.0
APP_POS = (175, 178)
APPLICATIONS_POS = (425, 178)

# Match the label background in dmg-background.svg when Finder can't load the image.
BG_RGB = (0x70 / 255.0, 0x74 / 255.0, 0x8D / 255.0)


def _mac_timestamp(unix_ts: float) -> int:
    val = int(unix_ts) + MAC_EPOCH_OFFSET
    return max(0, min(0xFFFFFFFF, val))


def _alias_tag(tag: int, payload: bytes) -> bytes:
    pad = b"\x00" if (len(payload) % 2) == 1 else b""
    return struct.pack(">hH", tag, len(payload)) + payload + pad


def build_carbon_alias_v2(mount_dir: Path, volume_name: str, bg_relpath: str) -> bytes:
    """Builds a Carbon Alias v2 record pointing at a file inside the mounted volume."""
    rel = Path(bg_relpath)
    target_path = mount_dir / rel
    if not target_path.is_file():
        raise FileNotFoundError(f"background image not found on volume: {target_path}")

    vol_stat = os.stat(mount_dir)
    target_stat = os.stat(target_path)

    vol_bytes = volume_name.encode("utf-8")[:27]
    vol_padded = bytes([len(vol_bytes)]) + vol_bytes.ljust(27, b"\x00")

    name = target_path.name
    name_bytes = name.encode("utf-8")[:63]
    name_padded = bytes([len(name_bytes)]) + name_bytes.ljust(63, b"\x00")

    carbon_path = ("/:Volumes:" + ":".join([volume_name, *rel.parts])).encode("utf-8")
    posix_rel = ("/" + "/".join(rel.parts)).encode("utf-8")
    mount_posix = f"/Volumes/{volume_name}".encode("utf-8")

    name_u16 = name.encode("utf-16-be")
    vol_u16 = volume_name.encode("utf-16-be")

    tags = b"".join(
        [
            _alias_tag(0, target_path.parent.name.encode("utf-8")),
            _alias_tag(2, carbon_path),
            _alias_tag(14, struct.pack(">H", len(name)) + name_u16),
            _alias_tag(15, struct.pack(">H", len(volume_name)) + vol_u16),
            _alias_tag(18, posix_rel),
            _alias_tag(19, mount_posix),
            struct.pack(">hH", -1, 0),
        ]
    )

    total_len = 150 + len(tags)
    header = (
        struct.pack(">IHHH", 0, total_len, 2, 0)
        + vol_padded
        + struct.pack(
            ">I2sHI",
            _mac_timestamp(vol_stat.st_ctime),
            b"BD",
            1,
            0xFFFFFFFF,
        )
        + name_padded
        + struct.pack(
            ">II4s4shhIH",
            0xFFFFFFFF,
            _mac_timestamp(target_stat.st_ctime),
            b"\x00\x00\x00\x00",
            b"\x00\x00\x00\x00",
            -1,
            -1,
            0x00000E02,
            0,
        )
        + (b"\x00" * 10)
    )
    assert len(header) == 150
    return header + tags


def _encode_record(filename: str, code: bytes, dtype: bytes, payload: bytes) -> bytes:
    assert len(code) == 4 and len(dtype) == 4
    name_u16 = filename.encode("utf-16-be")
    header = struct.pack(">I", len(filename)) + name_u16 + code + dtype
    if dtype == b"blob":
        return header + struct.pack(">I", len(payload)) + payload
    return header + payload


def _encode_iloc(x: int, y: int) -> bytes:
    return struct.pack(">IIHHHH", x, y, 0xFFFF, 0xFFFF, 0xFFFF, 0x0000)


def build_dsstore_bytes(records: list[tuple[str, bytes, bytes, bytes]]) -> bytes:
    """Packs sorted DS_Store records into a valid Bud1 buddy-allocator B-tree file."""
    sorted_records = sorted(records, key=lambda r: (r[0].lower(), r[1]))
    leaf_body = struct.pack(">II", 0, len(sorted_records)) + b"".join(
        _encode_record(name, code, dtype, payload) for name, code, dtype, payload in sorted_records
    )

    # Heap layout (16 KiB = 0x4000 bytes starting at file offset 4):
    #   [0x0000, 0x0020): reserved header area (32 B)
    #   [0x0020, 0x0040): free (32 B, bucket 5)
    #   [0x0040, 0x0060): Block 1 = DSDB superblock (32 B, addr 0x0045)
    #   [0x0060, 0x0080): free (32 B, bucket 5)
    #   [0x0080, 0x0100): free (128 B, bucket 7)
    #   [0x0100, 0x0200): free (256 B, bucket 8)
    #   [0x0200, 0x0400): free (512 B, bucket 9)
    #   [0x0400, 0x0800): free (1024 B, bucket 10)
    #   [0x0800, 0x1000): Block 0 = buddy allocator root (2048 B, addr 0x080B)
    #   [0x1000, 0x2000): free (4096 B, bucket 12)
    #   [0x2000, 0x4000): Block 2 = B-tree root leaf node (8192 B, addr 0x200D)
    leaf_capacity = 0x2000
    if len(leaf_body) > leaf_capacity:
        raise ValueError(f"DS_Store leaf exceeds {leaf_capacity} bytes ({len(leaf_body)})")

    dsdb = struct.pack(">IIIII", 2, 0, len(sorted_records), 1, leaf_capacity)

    block_addrs = [0x0800 | 11, 0x0040 | 5, 0x2000 | 13]
    allocator = bytearray()
    allocator += struct.pack(">II", len(block_addrs), 0)
    for addr in block_addrs:
        allocator += struct.pack(">I", addr)
    allocator += struct.pack(">I", 0) * (256 - len(block_addrs))

    # Directory table of contents: 1 entry ("DSDB" -> block 1).
    allocator += struct.pack(">IB", 1, 4) + b"DSDB" + struct.pack(">I", 1)

    free_lists: dict[int, list[int]] = {
        5: [0x0020, 0x0060],
        7: [0x0080],
        8: [0x0100],
        9: [0x0200],
        10: [0x0400],
        12: [0x1000],
    }
    for bucket in range(32):
        offsets = free_lists.get(bucket, [])
        allocator += struct.pack(">I", len(offsets))
        for off in offsets:
            allocator += struct.pack(">I", off)

    if len(allocator) > 0x0800:
        raise ValueError(f"allocator block exceeds 2048 bytes ({len(allocator)})")

    buf = bytearray(4 + 0x4000)
    # 36-byte Bud1 header.
    struct.pack_into(">I4sIII", buf, 0, 1, b"Bud1", 0x0800, len(allocator), 0x0800)
    buf[4 + 0x0040 : 4 + 0x0040 + len(dsdb)] = dsdb
    buf[4 + 0x0800 : 4 + 0x0800 + len(allocator)] = allocator
    buf[4 + 0x2000 : 4 + 0x2000 + len(leaf_body)] = leaf_body
    return bytes(buf)


def write_dmg_dsstore(
    mount_dir: Path,
    volume_name: str,
    bg_relpath: str,
    bookmark_bytes: bytes | None = None,
) -> Path:
    alias_bytes = build_carbon_alias_v2(mount_dir, volume_name, bg_relpath)

    bwsp = plistlib.dumps(
        {
            "ContainerShowSidebar": False,
            "ShowPathbar": False,
            "ShowSidebar": False,
            "ShowStatusBar": False,
            "ShowTabView": False,
            "ShowToolbar": False,
            "WindowBounds": (
                f"{{{{{WINDOW_X}, {WINDOW_Y}}}, "
                f"{{{WINDOW_WIDTH}, {WINDOW_CONTENT_HEIGHT + WINDOW_TITLEBAR_HEIGHT}}}}}"
            ),
        },
        fmt=plistlib.FMT_BINARY,
    )

    icvp = plistlib.dumps(
        {
            "arrangeBy": "none",
            "backgroundColorBlue": BG_RGB[2],
            "backgroundColorGreen": BG_RGB[1],
            "backgroundColorRed": BG_RGB[0],
            "backgroundImageAlias": alias_bytes,
            "backgroundType": 2,
            "gridOffsetX": 0.0,
            "gridOffsetY": 0.0,
            "gridSpacing": 100.0,
            "iconSize": ICON_SIZE,
            "labelOnBottom": True,
            "showIconPreview": True,
            "showItemInfo": False,
            "textSize": 13.0,
            "viewOptionsVersion": 1,
        },
        fmt=plistlib.FMT_BINARY,
    )

    records: list[tuple[str, bytes, bytes, bytes]] = [
        (".", b"vSrn", b"long", struct.pack(">I", 1)),
        (".", b"vstl", b"type", b"icnv"),
        (".", b"bwsp", b"blob", bwsp),
        (".", b"icvp", b"blob", icvp),
        ("Usine.app", b"Iloc", b"blob", _encode_iloc(*APP_POS)),
        ("Applications", b"Iloc", b"blob", _encode_iloc(*APPLICATIONS_POS)),
    ]
    if bookmark_bytes:
        records.append((".", b"pBBk", b"blob", bookmark_bytes))

    dsstore_path = mount_dir / ".DS_Store"
    dsstore_path.write_bytes(build_dsstore_bytes(records))
    return dsstore_path


def main(argv: list[str]) -> int:
    if len(argv) not in (4, 5):
        print(
            "Usage: write-dmg-dsstore.py <mount-dir> <volume-name> <background-relpath> [bookmark-file]",
            file=sys.stderr,
        )
        return 64
    mount_dir = Path(argv[1])
    volume_name = argv[2]
    bg_relpath = argv[3]
    bookmark_bytes = Path(argv[4]).read_bytes() if len(argv) == 5 and argv[4] else None
    if not mount_dir.is_dir():
        print(f"error: mount directory not found: {mount_dir}", file=sys.stderr)
        return 1
    out = write_dmg_dsstore(mount_dir, volume_name, bg_relpath, bookmark_bytes)
    print(f"Wrote {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
