//! Diff parsing, unified patch reconstruction, inline word-diff highlights, context gap
//! expansion, and FIPS 180-4 SHA-256 anchors for `@balade/viewer` parity.

use std::collections::{HashMap, HashSet};

use super::types::{
    CodeBlock, ContentOmission, FileStatus, WalkthroughFile, WalkthroughFileDiff,
};

/// Reason a file's full content is unavailable for context expansion around hunks.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum OmissionReason {
    Generated,
    Large,
    Referenced,
    Unavailable,
}

impl From<ContentOmission> for OmissionReason {
    fn from(value: ContentOmission) -> Self {
        match value {
            ContentOmission::Generated => Self::Generated,
            ContentOmission::Large => Self::Large,
            ContentOmission::Referenced => Self::Referenced,
        }
    }
}

/// Resolution state of a walkthrough file's full before/after contents.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileContentResolution {
    /// Both sides are available (`None` where the file does not exist, e.g. added/deleted).
    Whole {
        old: Option<String>,
        new: Option<String>,
    },
    /// The file content was omitted from the payload, but can be fetched by git blob SHA.
    Loadable {
        blob: String,
        fallback: OmissionReason,
    },
    /// Only the hunks are available (binary, failed patch, failed fetch, or omitted without blob).
    LeftOut(OmissionReason),
}

/// Where a [`HunkGap`] sits relative to the file's diff hunks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GapPosition {
    Leading,
    Between,
    Trailing,
}

/// Collapsed range of unchanged lines between, before, or after diff hunks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HunkGap {
    pub gap_index: usize,
    pub position: GapPosition,
    pub old_start: u64,
    pub old_end: u64,
    pub new_start: u64,
    pub new_end: u64,
    pub hidden_lines: usize,
    pub can_expand: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UnifiedDiffRow {
    HunkGap(HunkGap),
    HunkHeader(String),
    Context {
        old_line: u64,
        new_line: u64,
        text: String,
    },
    Added {
        new_line: u64,
        text: String,
        highlights: Vec<(usize, usize)>,
    },
    Removed {
        old_line: u64,
        text: String,
        highlights: Vec<(usize, usize)>,
    },
    Meta(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SplitCellKind {
    Context,
    Added,
    Removed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SplitCell {
    pub line: u64,
    pub kind: SplitCellKind,
    pub text: String,
    pub highlights: Vec<(usize, usize)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SplitDiffRow {
    HunkGap(HunkGap),
    HunkHeader(String),
    Pair {
        left: Option<SplitCell>,
        right: Option<SplitCell>,
    },
    Meta(String),
}

/// Expansion state for a single [`HunkGap`] identified by `gap_index`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GapExpansion {
    /// Number of lines expanded downward from the top of the gap (below the preceding hunk).
    pub top: usize,
    /// Number of lines expanded upward from the bottom of the gap (above the following hunk).
    pub bottom: usize,
    /// Expand every hidden line in the gap.
    pub all: bool,
}

// ---------------------------------------------------------------------------
// FIPS 180-4 SHA-256 (zero-dependency pure Rust)
// ---------------------------------------------------------------------------

const SHA256_K: [u32; 64] = [
    0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4,
    0xab1c_5ed5, 0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe,
    0x9bdc_06a7, 0xc19b_f174, 0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f,
    0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da, 0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7,
    0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967, 0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc,
    0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85, 0xa2bf_e8a1, 0xa81a_664b,
    0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070, 0x19a4_c116,
    0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
    0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7,
    0xc671_78f2,
];

const SHA256_H0: [u32; 8] = [
    0x6a09_e667, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a, 0x510e_527f, 0x9b05_688c, 0x1f83_d9ab,
    0x5be0_cd19,
];

/// Computes the FIPS 180-4 SHA-256 digest of `input` as 64 lowercase ASCII hex characters
/// (used for GitHub pull-request `#diff-<sha256>R<line>` anchors).
pub fn sha256_hex(input: &str) -> String {
    let bytes = input.as_bytes();
    let bit_len = (bytes.len() as u64).wrapping_mul(8);

    let mut padded = Vec::with_capacity(bytes.len() + 72);
    padded.extend_from_slice(bytes);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut h = SHA256_H0;

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            let offset = i * 4;
            *word = u32::from_be_bytes([
                chunk[offset],
                chunk[offset + 1],
                chunk[offset + 2],
                chunk[offset + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for word in h {
        for byte in word.to_be_bytes() {
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Unified Patch Application & File Content Reconstruction
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HunkRange {
    old_start: u64,
    old_count: u64,
    new_start: u64,
    new_count: u64,
}

fn parse_hunk_header(line: &str) -> Option<HunkRange> {
    let rest = line.strip_prefix("@@ -")?;
    let (old_part, after_old) = rest.split_once(" +")?;
    let (new_part, _) = after_old.split_once(" @@")?;
    let (old_start, old_count) = parse_range_pair(old_part)?;
    let (new_start, new_count) = parse_range_pair(new_part)?;
    Some(HunkRange {
        old_start,
        old_count,
        new_start,
        new_count,
    })
}

const MAX_HUNK_LINE: u64 = 10_000_000;

fn parse_range_pair(part: &str) -> Option<(u64, u64)> {
    let (start, count): (u64, u64) = match part.split_once(',') {
        Some((start, count)) => (start.parse().ok()?, count.parse().ok()?),
        None => (part.parse().ok()?, 1),
    };
    if start > MAX_HUNK_LINE || count > MAX_HUNK_LINE || start.checked_add(count).is_none() {
        return None;
    }
    Some((start, count))
}

/// Splits `content` after each `\n`, keeping the final line without `\n` if there is no trailing
/// newline, and returning an empty vector for `""`.
fn lines_with_terminators(content: &str) -> Vec<String> {
    if content.is_empty() {
        return Vec::new();
    }
    let mut parts: Vec<&str> = content.split('\n').collect();
    let last = parts.pop().unwrap_or("");
    let mut lines: Vec<String> = parts.into_iter().map(|p| format!("{p}\n")).collect();
    if !last.is_empty() {
        lines.push(last.to_owned());
    }
    lines
}

/// Applies `unified` hunks to `base` (`reverse = false` converts base -> pin; `reverse = true`
/// converts pin -> base). Verifies every context and removed line against `base` and honors
/// `\ No newline at end of file` markers.
pub fn apply_unified_patch(base: &str, unified: &str, reverse: bool) -> Result<String, String> {
    let source = lines_with_terminators(base);
    let diff: Vec<&str> = unified.split('\n').collect();
    let taken = if reverse { b'+' } else { b'-' };
    let given = if reverse { b'-' } else { b'+' };

    let mut out: Vec<String> = Vec::with_capacity(source.len());
    let mut cursor: usize = 0;

    let Some(mut index) = diff.iter().position(|line| line.starts_with("@@ ")) else {
        return Ok(base.to_owned());
    };

    while index < diff.len() {
        let header = diff[index];
        if header.is_empty() && index + 1 == diff.len() {
            break;
        }
        let Some(range) = parse_hunk_header(header) else {
            return Err(format!(
                "patch mismatch at line {}: malformed hunk header",
                index + 1
            ));
        };

        let (from_start, from_count, to_start, to_count) = if reverse {
            (
                range.new_start,
                range.new_count,
                range.old_start,
                range.old_count,
            )
        } else {
            (
                range.old_start,
                range.old_count,
                range.new_start,
                range.new_count,
            )
        };

        let before = if from_count == 0 {
            usize::try_from(from_start).map_err(|_| {
                format!(
                    "patch mismatch at line {}: hunk start out of bounds",
                    index + 1
                )
            })?
        } else {
            let Some(prev) = from_start.checked_sub(1) else {
                return Err(format!(
                    "patch mismatch at line {}: zero hunk start with non-zero count",
                    index + 1
                ));
            };
            usize::try_from(prev).map_err(|_| {
                format!(
                    "patch mismatch at line {}: hunk start out of bounds",
                    index + 1
                )
            })?
        };

        if before < cursor || before > source.len() {
            return Err(format!(
                "patch mismatch at line {}: hunk start out of bounds",
                index + 1
            ));
        }

        while cursor < before {
            out.push(source[cursor].clone());
            cursor += 1;
        }

        let expected_out_len = if to_count == 0 {
            usize::try_from(to_start).map_err(|_| {
                format!(
                    "patch mismatch at line {}: target start out of bounds",
                    index + 1
                )
            })?
        } else {
            let Some(prev) = to_start.checked_sub(1) else {
                return Err(format!(
                    "patch mismatch at line {}: zero target start with non-zero count",
                    index + 1
                ));
            };
            usize::try_from(prev).map_err(|_| {
                format!(
                    "patch mismatch at line {}: target start out of bounds",
                    index + 1
                )
            })?
        };

        if out.len() != expected_out_len {
            return Err(format!(
                "patch mismatch at line {}: output offset mismatch",
                index + 1
            ));
        }

        let mut from_seen: u64 = 0;
        let mut to_seen: u64 = 0;
        index += 1;

        while from_seen < from_count || to_seen < to_count {
            let Some(&line) = diff.get(index) else {
                return Err(format!(
                    "patch mismatch at line {}: unexpected end of hunk",
                    index + 1
                ));
            };
            let no_newline = diff
                .get(index + 1)
                .is_some_and(|next| next.starts_with('\\'));
            let make_value = |body: &str| {
                if no_newline {
                    body.to_owned()
                } else {
                    format!("{body}\n")
                }
            };

            match line.as_bytes().first().copied() {
                None => {
                    let value = make_value("");
                    if source.get(cursor).map(String::as_str) != Some(value.as_str()) {
                        return Err(format!(
                            "patch mismatch at line {}: context line differs from base",
                            index + 1
                        ));
                    }
                    out.push(value);
                    cursor += 1;
                    from_seen = from_seen.saturating_add(1);
                    to_seen = to_seen.saturating_add(1);
                }
                Some(b' ') => {
                    let value = make_value(&line[1..]);
                    if source.get(cursor).map(String::as_str) != Some(value.as_str()) {
                        return Err(format!(
                            "patch mismatch at line {}: context line differs from base",
                            index + 1
                        ));
                    }
                    out.push(value);
                    cursor += 1;
                    from_seen = from_seen.saturating_add(1);
                    to_seen = to_seen.saturating_add(1);
                }
                Some(marker) if marker == taken => {
                    let value = make_value(&line[1..]);
                    if source.get(cursor).map(String::as_str) != Some(value.as_str()) {
                        return Err(format!(
                            "patch mismatch at line {}: removed line differs from base",
                            index + 1
                        ));
                    }
                    cursor += 1;
                    from_seen = from_seen.saturating_add(1);
                }
                Some(marker) if marker == given => {
                    let value = make_value(&line[1..]);
                    out.push(value);
                    to_seen = to_seen.saturating_add(1);
                }
                Some(_) => {
                    return Err(format!(
                        "patch mismatch at line {}: unexpected hunk line marker",
                        index + 1
                    ));
                }
            }

            index += if no_newline { 2 } else { 1 };
        }

        if from_seen != from_count || to_seen != to_count {
            return Err(format!(
                "patch mismatch at line {}: hunk line counts do not match header",
                index
            ));
        }
    }

    while cursor < source.len() {
        out.push(source[cursor].clone());
        cursor += 1;
    }

    Ok(out.concat())
}

/// Resolves both sides of a walkthrough file's content from its payload entry and an optionally
/// loaded pin blob (for `contentOmitted: "referenced"` / `"large"` / `"generated"` files).
pub fn resolve_file_contents(
    entry: &WalkthroughFile,
    loaded_blob: Option<&str>,
    blob_failed: bool,
) -> FileContentResolution {
    let Some(diff) = &entry.diff else {
        return FileContentResolution::LeftOut(OmissionReason::Unavailable);
    };

    match diff {
        WalkthroughFileDiff::Embedded {
            unified,
            new_content,
            old_content,
        } => {
            if let Some(old) = old_content {
                return FileContentResolution::Whole {
                    old: old.clone(),
                    new: new_content.clone(),
                };
            }
            contents_from_pin(entry.status, unified, new_content.as_deref())
        }
        WalkthroughFileDiff::Omitted {
            unified,
            content_omitted,
            new_blob,
            ..
        } => match entry.status {
            FileStatus::A => match apply_unified_patch("", unified, false) {
                Ok(pin) => FileContentResolution::Whole {
                    old: None,
                    new: Some(pin),
                },
                Err(_) => FileContentResolution::LeftOut(OmissionReason::Unavailable),
            },
            FileStatus::D => contents_from_pin(FileStatus::D, unified, None),
            FileStatus::M | FileStatus::R => {
                if let Some(pin) = loaded_blob {
                    return contents_from_pin(entry.status, unified, Some(pin));
                }
                if blob_failed {
                    return FileContentResolution::LeftOut(OmissionReason::Unavailable);
                }
                let fallback = OmissionReason::from(*content_omitted);
                match new_blob {
                    Some(blob) => FileContentResolution::Loadable {
                        blob: blob.clone(),
                        fallback,
                    },
                    None => FileContentResolution::LeftOut(fallback),
                }
            }
        },
    }
}

fn contents_from_pin(
    status: FileStatus,
    unified: &str,
    pin: Option<&str>,
) -> FileContentResolution {
    if status == FileStatus::A {
        return FileContentResolution::Whole {
            old: None,
            new: pin.map(ToOwned::to_owned),
        };
    }
    match apply_unified_patch(pin.unwrap_or(""), unified, true) {
        Ok(old) => FileContentResolution::Whole {
            old: Some(old),
            new: pin.map(ToOwned::to_owned),
        },
        Err(_) => FileContentResolution::LeftOut(OmissionReason::Unavailable),
    }
}

// ---------------------------------------------------------------------------
// Diff Row Construction, Context Gap Expansion & Word-Diff Highlights
// ---------------------------------------------------------------------------

enum RawHunkLine {
    Context(String),
    Added(String),
    Removed(String),
    Meta(String),
}

struct ParsedHunk {
    header: String,
    range: HunkRange,
    lines: Vec<RawHunkLine>,
}

fn parse_unified_hunks(unified: &str) -> (Vec<ParsedHunk>, Vec<String>) {
    let raw_lines: Vec<&str> = unified
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let Some(first_hunk) = raw_lines
        .iter()
        .position(|line| parse_hunk_header(line).is_some())
    else {
        let meta = raw_lines
            .into_iter()
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        return (Vec::new(), meta);
    };

    let mut hunks = Vec::new();
    let mut i = first_hunk;

    while i < raw_lines.len() {
        let line = raw_lines[i];
        if line.is_empty() && i + 1 == raw_lines.len() {
            break;
        }
        let Some(range) = parse_hunk_header(line) else {
            i += 1;
            continue;
        };
        let header = line.to_owned();
        i += 1;

        let mut lines = Vec::new();
        let mut old_seen: u64 = 0;
        let mut new_seen: u64 = 0;

        while i < raw_lines.len() {
            let entry = raw_lines[i];
            if parse_hunk_header(entry).is_some() {
                break;
            }
            if entry.is_empty()
                && i + 1 == raw_lines.len()
                && old_seen >= range.old_count
                && new_seen >= range.new_count
            {
                i += 1;
                break;
            }
            if entry.starts_with('\\') {
                lines.push(RawHunkLine::Meta(entry.to_owned()));
                i += 1;
                continue;
            }
            if old_seen >= range.old_count && new_seen >= range.new_count {
                break;
            }
            match entry.as_bytes().first().copied() {
                Some(b'+') => {
                    lines.push(RawHunkLine::Added(entry[1..].to_owned()));
                    new_seen = new_seen.saturating_add(1);
                }
                Some(b'-') => {
                    lines.push(RawHunkLine::Removed(entry[1..].to_owned()));
                    old_seen = old_seen.saturating_add(1);
                }
                Some(b' ') => {
                    lines.push(RawHunkLine::Context(entry[1..].to_owned()));
                    old_seen = old_seen.saturating_add(1);
                    new_seen = new_seen.saturating_add(1);
                }
                None => {
                    lines.push(RawHunkLine::Context(String::new()));
                    old_seen = old_seen.saturating_add(1);
                    new_seen = new_seen.saturating_add(1);
                }
                _ => {
                    lines.push(RawHunkLine::Meta(entry.to_owned()));
                }
            }
            i += 1;
        }

        hunks.push(ParsedHunk {
            header,
            range,
            lines,
        });
    }

    (hunks, Vec::new())
}

fn content_lines(content: &str) -> Vec<&str> {
    if content.is_empty() {
        return Vec::new();
    }
    let trimmed = content.strip_suffix('\n').unwrap_or(content);
    trimmed
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// Builds synchronized unified and split diff rows from `unified`, computing UTF-8-safe inline
/// word-diff highlight spans on paired removed/added lines and expanding hidden context lines
/// from `resolution` according to `expansions`.
pub fn build_file_diff_rows(
    unified: &str,
    resolution: &FileContentResolution,
    expansions: &HashMap<usize, GapExpansion>,
) -> (Vec<UnifiedDiffRow>, Vec<SplitDiffRow>) {
    let (hunks, orphan_meta) = parse_unified_hunks(unified);
    if hunks.is_empty() {
        let u = orphan_meta
            .iter()
            .cloned()
            .map(UnifiedDiffRow::Meta)
            .collect();
        let s = orphan_meta.into_iter().map(SplitDiffRow::Meta).collect();
        return (u, s);
    }

    let (whole_old, whole_new) = match resolution {
        FileContentResolution::Whole { old, new } => (
            old.as_deref().map(content_lines),
            new.as_deref().map(content_lines),
        ),
        FileContentResolution::Loadable { .. } | FileContentResolution::LeftOut(_) => (None, None),
    };

    let mut unified_rows = Vec::new();
    let mut split_rows = Vec::new();
    let mut next_gap_index: usize = 0;

    let mut prev_after_old: u64 = 1;
    let mut prev_after_new: u64 = 1;

    for (hunk_idx, hunk) in hunks.iter().enumerate() {
        let before_old_end = if hunk.range.old_count == 0 {
            hunk.range.old_start
        } else {
            hunk.range.old_start.saturating_sub(1)
        };
        let before_new_end = if hunk.range.new_count == 0 {
            hunk.range.new_start
        } else {
            hunk.range.new_start.saturating_sub(1)
        };

        if hunk_idx == 0 {
            let leading = usize::try_from(before_old_end.min(before_new_end)).unwrap_or(usize::MAX);
            if leading > 0 {
                emit_gap(
                    &mut next_gap_index,
                    GapPosition::Leading,
                    1,
                    1,
                    leading,
                    whole_old.as_deref(),
                    whole_new.as_deref(),
                    expansions,
                    &mut unified_rows,
                    &mut split_rows,
                );
            }
        } else if before_old_end >= prev_after_old && before_new_end >= prev_after_new {
            let old_hidden = before_old_end
                .saturating_sub(prev_after_old)
                .saturating_add(1);
            let new_hidden = before_new_end
                .saturating_sub(prev_after_new)
                .saturating_add(1);
            let hidden = usize::try_from(old_hidden.min(new_hidden)).unwrap_or(usize::MAX);
            if hidden > 0 {
                emit_gap(
                    &mut next_gap_index,
                    GapPosition::Between,
                    prev_after_old,
                    prev_after_new,
                    hidden,
                    whole_old.as_deref(),
                    whole_new.as_deref(),
                    expansions,
                    &mut unified_rows,
                    &mut split_rows,
                );
            }
        }

        unified_rows.push(UnifiedDiffRow::HunkHeader(hunk.header.clone()));
        split_rows.push(SplitDiffRow::HunkHeader(hunk.header.clone()));

        let mut old_line = hunk.range.old_start;
        let mut new_line = hunk.range.new_start;
        let mut pending_removed: Vec<(u64, String)> = Vec::new();
        let mut pending_added: Vec<(u64, String)> = Vec::new();

        for raw_line in &hunk.lines {
            match raw_line {
                RawHunkLine::Removed(text) => {
                    if !pending_added.is_empty() {
                        flush_change_run(
                            &mut pending_removed,
                            &mut pending_added,
                            &mut unified_rows,
                            &mut split_rows,
                        );
                    }
                    pending_removed.push((old_line, text.clone()));
                    old_line = old_line.saturating_add(1);
                }
                RawHunkLine::Added(text) => {
                    pending_added.push((new_line, text.clone()));
                    new_line = new_line.saturating_add(1);
                }
                RawHunkLine::Context(text) => {
                    flush_change_run(
                        &mut pending_removed,
                        &mut pending_added,
                        &mut unified_rows,
                        &mut split_rows,
                    );
                    unified_rows.push(UnifiedDiffRow::Context {
                        old_line,
                        new_line,
                        text: text.clone(),
                    });
                    split_rows.push(SplitDiffRow::Pair {
                        left: Some(SplitCell {
                            line: old_line,
                            kind: SplitCellKind::Context,
                            text: text.clone(),
                            highlights: Vec::new(),
                        }),
                        right: Some(SplitCell {
                            line: new_line,
                            kind: SplitCellKind::Context,
                            text: text.clone(),
                            highlights: Vec::new(),
                        }),
                    });
                    old_line = old_line.saturating_add(1);
                    new_line = new_line.saturating_add(1);
                }
                RawHunkLine::Meta(text) => {
                    flush_change_run(
                        &mut pending_removed,
                        &mut pending_added,
                        &mut unified_rows,
                        &mut split_rows,
                    );
                    unified_rows.push(UnifiedDiffRow::Meta(text.clone()));
                    split_rows.push(SplitDiffRow::Meta(text.clone()));
                }
            }
        }

        flush_change_run(
            &mut pending_removed,
            &mut pending_added,
            &mut unified_rows,
            &mut split_rows,
        );

        prev_after_old = if hunk.range.old_count == 0 {
            hunk.range.old_start.saturating_add(1)
        } else {
            hunk.range.old_start.saturating_add(hunk.range.old_count)
        };
        prev_after_new = if hunk.range.new_count == 0 {
            hunk.range.new_start.saturating_add(1)
        } else {
            hunk.range.new_start.saturating_add(hunk.range.new_count)
        };
    }

    // Trailing context lines after the last hunk (only knowable when whole file contents exist).
    let trailing = match (whole_new.as_deref(), whole_old.as_deref()) {
        (Some(new_lines), _) => {
            let total = new_lines.len() as u64;
            if prev_after_new <= total {
                usize::try_from(total.saturating_sub(prev_after_new).saturating_add(1))
                    .unwrap_or(usize::MAX)
            } else {
                0
            }
        }
        (None, Some(old_lines)) => {
            let total = old_lines.len() as u64;
            if prev_after_old <= total {
                usize::try_from(total.saturating_sub(prev_after_old).saturating_add(1))
                    .unwrap_or(usize::MAX)
            } else {
                0
            }
        }
        (None, None) => 0,
    };

    if trailing > 0 {
        emit_gap(
            &mut next_gap_index,
            GapPosition::Trailing,
            prev_after_old,
            prev_after_new,
            trailing,
            whole_old.as_deref(),
            whole_new.as_deref(),
            expansions,
            &mut unified_rows,
            &mut split_rows,
        );
    }

    (unified_rows, split_rows)
}

#[allow(clippy::too_many_arguments)]
fn emit_gap(
    next_gap_index: &mut usize,
    position: GapPosition,
    old_start: u64,
    new_start: u64,
    count: usize,
    whole_old: Option<&[&str]>,
    whole_new: Option<&[&str]>,
    expansions: &HashMap<usize, GapExpansion>,
    unified_rows: &mut Vec<UnifiedDiffRow>,
    split_rows: &mut Vec<SplitDiffRow>,
) {
    let gap_index = *next_gap_index;
    *next_gap_index += 1;

    let new_covers = whole_new.is_some_and(|lines| {
        new_start
            .checked_sub(1)
            .and_then(|idx| usize::try_from(idx).ok())
            .is_some_and(|idx| idx.saturating_add(count) <= lines.len())
    });
    let old_covers = whole_old.is_some_and(|lines| {
        old_start
            .checked_sub(1)
            .and_then(|idx| usize::try_from(idx).ok())
            .is_some_and(|idx| idx.saturating_add(count) <= lines.len())
    });
    let can_expand = new_covers || old_covers;

    let exp = expansions.get(&gap_index).copied().unwrap_or_default();

    let push_context = |offset: usize,
                        u_rows: &mut Vec<UnifiedDiffRow>,
                        s_rows: &mut Vec<SplitDiffRow>| {
        let old_line = old_start.saturating_add(offset as u64);
        let new_line = new_start.saturating_add(offset as u64);
        let text = whole_new
            .and_then(|lines| {
                new_line
                    .checked_sub(1)
                    .and_then(|idx| usize::try_from(idx).ok())
                    .and_then(|idx| lines.get(idx).copied())
            })
            .or_else(|| {
                whole_old.and_then(|lines| {
                    old_line
                        .checked_sub(1)
                        .and_then(|idx| usize::try_from(idx).ok())
                        .and_then(|idx| lines.get(idx).copied())
                })
            })
            .unwrap_or("")
            .to_owned();
        u_rows.push(UnifiedDiffRow::Context {
            old_line,
            new_line,
            text: text.clone(),
        });
        s_rows.push(SplitDiffRow::Pair {
            left: Some(SplitCell {
                line: old_line,
                kind: SplitCellKind::Context,
                text: text.clone(),
                highlights: Vec::new(),
            }),
            right: Some(SplitCell {
                line: new_line,
                kind: SplitCellKind::Context,
                text,
                highlights: Vec::new(),
            }),
        });
    };

    if !can_expand {
        let gap = HunkGap {
            gap_index,
            position,
            old_start,
            old_end: old_start.saturating_add(count.saturating_sub(1) as u64),
            new_start,
            new_end: new_start.saturating_add(count.saturating_sub(1) as u64),
            hidden_lines: count,
            can_expand: false,
        };
        unified_rows.push(UnifiedDiffRow::HunkGap(gap.clone()));
        split_rows.push(SplitDiffRow::HunkGap(gap));
        return;
    }

    if exp.all || exp.top.saturating_add(exp.bottom) >= count {
        for offset in 0..count {
            push_context(offset, unified_rows, split_rows);
        }
        return;
    }

    for offset in 0..exp.top {
        push_context(offset, unified_rows, split_rows);
    }

    let rem_start = exp.top;
    let rem_count = count.saturating_sub(exp.top).saturating_sub(exp.bottom);
    let gap = HunkGap {
        gap_index,
        position,
        old_start: old_start.saturating_add(rem_start as u64),
        old_end: old_start
            .saturating_add(rem_start.saturating_add(rem_count).saturating_sub(1) as u64),
        new_start: new_start.saturating_add(rem_start as u64),
        new_end: new_start
            .saturating_add(rem_start.saturating_add(rem_count).saturating_sub(1) as u64),
        hidden_lines: rem_count,
        can_expand: true,
    };
    unified_rows.push(UnifiedDiffRow::HunkGap(gap.clone()));
    split_rows.push(SplitDiffRow::HunkGap(gap));

    for offset in count.saturating_sub(exp.bottom)..count {
        push_context(offset, unified_rows, split_rows);
    }
}

fn flush_change_run(
    removed: &mut Vec<(u64, String)>,
    added: &mut Vec<(u64, String)>,
    unified_rows: &mut Vec<UnifiedDiffRow>,
    split_rows: &mut Vec<SplitDiffRow>,
) {
    if removed.is_empty() && added.is_empty() {
        return;
    }

    let pair_count = removed.len().min(added.len());
    let mut rem_highlights: Vec<Vec<(usize, usize)>> = vec![Vec::new(); removed.len()];
    let mut add_highlights: Vec<Vec<(usize, usize)>> = vec![Vec::new(); added.len()];

    for idx in 0..pair_count {
        let (r_hl, a_hl) = compute_word_diff(&removed[idx].1, &added[idx].1);
        rem_highlights[idx] = r_hl;
        add_highlights[idx] = a_hl;
    }

    for (idx, (old_line, text)) in removed.iter().enumerate() {
        unified_rows.push(UnifiedDiffRow::Removed {
            old_line: *old_line,
            text: text.clone(),
            highlights: rem_highlights[idx].clone(),
        });
    }
    for (idx, (new_line, text)) in added.iter().enumerate() {
        unified_rows.push(UnifiedDiffRow::Added {
            new_line: *new_line,
            text: text.clone(),
            highlights: add_highlights[idx].clone(),
        });
    }

    let total_pairs = removed.len().max(added.len());
    for idx in 0..total_pairs {
        let left = removed.get(idx).map(|(line, text)| SplitCell {
            line: *line,
            kind: SplitCellKind::Removed,
            text: text.clone(),
            highlights: rem_highlights[idx].clone(),
        });
        let right = added.get(idx).map(|(line, text)| SplitCell {
            line: *line,
            kind: SplitCellKind::Added,
            text: text.clone(),
            highlights: add_highlights[idx].clone(),
        });
        split_rows.push(SplitDiffRow::Pair { left, right });
    }

    removed.clear();
    added.clear();
}

#[derive(Clone, Copy)]
struct WordToken<'a> {
    start: usize,
    end: usize,
    text: &'a str,
}

fn tokenize_for_diff(s: &str) -> Vec<WordToken<'_>> {
    let mut tokens = Vec::new();
    let mut iter = s.char_indices().peekable();
    while let Some((start, ch)) = iter.next() {
        let mut end = start + ch.len_utf8();
        if ch.is_alphanumeric() {
            while let Some(&(next_i, next_ch)) = iter.peek() {
                if next_ch.is_alphanumeric() {
                    end = next_i + next_ch.len_utf8();
                    let _ = iter.next();
                } else {
                    break;
                }
            }
        } else if ch.is_whitespace() {
            while let Some(&(next_i, next_ch)) = iter.peek() {
                if next_ch.is_whitespace() {
                    end = next_i + next_ch.len_utf8();
                    let _ = iter.next();
                } else {
                    break;
                }
            }
        }
        tokens.push(WordToken {
            start,
            end,
            text: &s[start..end],
        });
    }
    tokens
}

type HighlightPair = (Vec<(usize, usize)>, Vec<(usize, usize)>);

/// Computes UTF-8 char-boundary-safe inline diff highlight byte ranges `(start, end)` for a pair
/// of removed and added lines.
fn compute_word_diff(old: &str, new: &str) -> HighlightPair {
    if old == new || old.is_empty() || new.is_empty() {
        return (Vec::new(), Vec::new());
    }

    let old_tokens = tokenize_for_diff(old);
    let new_tokens = tokenize_for_diff(new);

    let mut prefix = 0;
    while prefix < old_tokens.len()
        && prefix < new_tokens.len()
        && old_tokens[prefix].text == new_tokens[prefix].text
    {
        prefix += 1;
    }

    let mut suffix = 0;
    while suffix + prefix < old_tokens.len()
        && suffix + prefix < new_tokens.len()
        && old_tokens[old_tokens.len() - 1 - suffix].text
            == new_tokens[new_tokens.len() - 1 - suffix].text
    {
        suffix += 1;
    }

    let old_mid = &old_tokens[prefix..old_tokens.len() - suffix];
    let new_mid = &new_tokens[prefix..new_tokens.len() - suffix];

    if old_mid.is_empty() && new_mid.is_empty() {
        return (Vec::new(), Vec::new());
    }

    // Bound DP table size to avoid quadratic slowdown on huge/minified lines.
    const MAX_LCS_TOKENS: usize = 256;
    if old_mid.len() > MAX_LCS_TOKENS || new_mid.len() > MAX_LCS_TOKENS {
        return char_prefix_suffix_diff(old, new);
    }

    let m = old_mid.len();
    let n = new_mid.len();
    let mut dp = vec![vec![0u16; n + 1]; m + 1];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i][j] = if old_mid[i].text == new_mid[j].text {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }

    let mut old_matched = vec![false; m];
    let mut new_matched = vec![false; n];
    let mut i = 0;
    let mut j = 0;
    let mut common_mid = 0usize;
    while i < m && j < n {
        if old_mid[i].text == new_mid[j].text {
            old_matched[i] = true;
            new_matched[j] = true;
            common_mid += 1;
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }

    if prefix == 0 && suffix == 0 && common_mid == 0 {
        return char_prefix_suffix_diff(old, new);
    }

    let old_ranges = coalesce_unmatched(old_mid, &old_matched);
    let new_ranges = coalesce_unmatched(new_mid, &new_matched);

    // Refine single-token replacements (e.g. `line15` vs `line16`) to the differing char span
    // only when they share a meaningful prefix/suffix.
    if old_ranges.len() == 1
        && new_ranges.len() == 1
        && old_mid.len() == 1
        && new_mid.len() == 1
    {
        let (os, oe) = old_ranges[0];
        let (ns, ne) = new_ranges[0];
        let (sub_o, sub_n) = char_prefix_suffix_diff(&old[os..oe], &new[ns..ne]);
        if !sub_o.is_empty() || !sub_n.is_empty() {
            return (
                sub_o.into_iter().map(|(s, e)| (os + s, os + e)).collect(),
                sub_n.into_iter().map(|(s, e)| (ns + s, ns + e)).collect(),
            );
        }
    }

    (old_ranges, new_ranges)
}

fn coalesce_unmatched(tokens: &[WordToken<'_>], matched: &[bool]) -> Vec<(usize, usize)> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for (tok, &is_match) in tokens.iter().zip(matched.iter()) {
        if is_match {
            continue;
        }
        if let Some(last) = ranges.last_mut()
            && last.1 == tok.start
        {
            last.1 = tok.end;
        } else {
            ranges.push((tok.start, tok.end));
        }
    }
    ranges
}

fn char_prefix_suffix_diff(old: &str, new: &str) -> HighlightPair {
    let old_chars: Vec<(usize, char)> = old.char_indices().collect();
    let new_chars: Vec<(usize, char)> = new.char_indices().collect();

    let mut pre = 0;
    while pre < old_chars.len()
        && pre < new_chars.len()
        && old_chars[pre].1 == new_chars[pre].1
    {
        pre += 1;
    }

    let mut suf = 0;
    while suf + pre < old_chars.len()
        && suf + pre < new_chars.len()
        && old_chars[old_chars.len() - 1 - suf].1 == new_chars[new_chars.len() - 1 - suf].1
    {
        suf += 1;
    }

    // Avoid highlighting two completely unrelated lines end-to-end.
    if pre == 0 && suf == 0 {
        return (Vec::new(), Vec::new());
    }

    let old_start = old_chars.get(pre).map_or(old.len(), |(idx, _)| *idx);
    let old_end = if suf == 0 {
        old.len()
    } else {
        old_chars[old_chars.len() - suf].0
    };

    let new_start = new_chars.get(pre).map_or(new.len(), |(idx, _)| *idx);
    let new_end = if suf == 0 {
        new.len()
    } else {
        new_chars[new_chars.len() - suf].0
    };

    let old_hl = if old_start < old_end {
        vec![(old_start, old_end)]
    } else {
        Vec::new()
    };
    let new_hl = if new_start < new_end {
        vec![(new_start, new_end)]
    } else {
        Vec::new()
    };
    (old_hl, new_hl)
}

// ---------------------------------------------------------------------------
// CodeBlock Excerpt Diff Synthesis
// ---------------------------------------------------------------------------

/// Synthesizes a unified diff hunk for a [`CodeBlock`]'s `diff` view, matching `@balade/viewer`'s
/// `codeExcerptHunk`. Returns an empty string when no lines in the excerpt are marked changed.
pub fn build_code_excerpt_unified(block: &CodeBlock) -> String {
    if block.lines.is_empty() {
        return String::new();
    }
    let added: HashSet<u64> = block.changed.iter().copied().collect();
    let mut old_count: usize = 0;
    let mut body = Vec::with_capacity(block.lines.len());

    for (idx, line) in block.lines.iter().enumerate() {
        let abs_line = block.from.saturating_add(idx as u64);
        if added.contains(&abs_line) {
            body.push(format!("+{line}"));
        } else {
            old_count += 1;
            body.push(format!(" {line}"));
        }
    }

    if old_count == block.lines.len() {
        return String::new();
    }

    let old_start = if old_count == 0 { 0 } else { block.from };
    format!(
        "--- a/{file}\n+++ b/{file}\n@@ -{old_start},{old_count} +{from},{new_count} @@\n{body}",
        file = block.file,
        from = block.from,
        new_count = block.lines.len(),
        body = body.join("\n"),
    )
}
