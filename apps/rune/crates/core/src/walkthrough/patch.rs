//! Diff parsing, unified patch reconstruction, inline word-diff highlights, context gap
//! expansion, and FIPS 180-4 SHA-256 anchors for `@balade/viewer` parity.

mod rows;
mod words;

use super::types::{CodeBlock, ContentOmission, FileStatus, WalkthroughFile, WalkthroughFileDiff};
use std::collections::HashSet;

pub use rows::build_file_diff_rows;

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
    /// Index into the unified rows returned by the same call to `build_file_diff_rows`.
    pub unified_index: usize,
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
    0x428a_2f98,
    0x7137_4491,
    0xb5c0_fbcf,
    0xe9b5_dba5,
    0x3956_c25b,
    0x59f1_11f1,
    0x923f_82a4,
    0xab1c_5ed5,
    0xd807_aa98,
    0x1283_5b01,
    0x2431_85be,
    0x550c_7dc3,
    0x72be_5d74,
    0x80de_b1fe,
    0x9bdc_06a7,
    0xc19b_f174,
    0xe49b_69c1,
    0xefbe_4786,
    0x0fc1_9dc6,
    0x240c_a1cc,
    0x2de9_2c6f,
    0x4a74_84aa,
    0x5cb0_a9dc,
    0x76f9_88da,
    0x983e_5152,
    0xa831_c66d,
    0xb003_27c8,
    0xbf59_7fc7,
    0xc6e0_0bf3,
    0xd5a7_9147,
    0x06ca_6351,
    0x1429_2967,
    0x27b7_0a85,
    0x2e1b_2138,
    0x4d2c_6dfc,
    0x5338_0d13,
    0x650a_7354,
    0x766a_0abb,
    0x81c2_c92e,
    0x9272_2c85,
    0xa2bf_e8a1,
    0xa81a_664b,
    0xc24b_8b70,
    0xc76c_51a3,
    0xd192_e819,
    0xd699_0624,
    0xf40e_3585,
    0x106a_a070,
    0x19a4_c116,
    0x1e37_6c08,
    0x2748_774c,
    0x34b0_bcb5,
    0x391c_0cb3,
    0x4ed8_aa4a,
    0x5b9c_ca4f,
    0x682e_6ff3,
    0x748f_82ee,
    0x78a5_636f,
    0x84c8_7814,
    0x8cc7_0208,
    0x90be_fffa,
    0xa450_6ceb,
    0xbef9_a3f7,
    0xc671_78f2,
];

const SHA256_H0: [u32; 8] = [
    0x6a09_e667,
    0xbb67_ae85,
    0x3c6e_f372,
    0xa54f_f53a,
    0x510e_527f,
    0x9b05_688c,
    0x1f83_d9ab,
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
