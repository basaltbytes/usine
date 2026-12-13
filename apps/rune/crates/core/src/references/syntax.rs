//! Pure UTF-8-safe syntax scanner for inline references in Markdown prose and code spans,
//! matching `apps/web/src/lib/references/syntax.ts`.

/// Where an inline reference appears in Markdown (`heading`, `cell`, or normal `text`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ReferencePlace {
    Heading,
    Cell,
    Text,
}

/// Unresolved reference syntax recognized from prose or a single-line inline code span.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum RawReference {
    /// `#<number>` or `<owner>/<name>#<number>`.
    Task {
        repository: Option<String>,
        number: u64,
    },
    /// A 32-character lowercase hexadecimal run ID.
    Run { id: String },
    /// `<path>:<line>` or `<path>:<line>-<end>` inside a code span.
    Source {
        path: String,
        start_line: u64,
        end_line: Option<u64>,
    },
    /// Any other candidate single-line code-span identifier (loop, label, or run ID/prefix).
    Name { value: String },
}

/// One matched inline reference inside a prose slice, with guaranteed UTF-8 byte bounds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextReferenceMatch {
    pub start: usize,
    pub end: usize,
    pub raw: String,
    pub reference: RawReference,
}

/// Fast-path O(n) zero-allocation check indicating whether `body` might contain any inline
/// reference (a code span `` ` ``, `#<1-9>`, or a 32-char lowercase hex run).
pub fn has_reference_candidate(body: &str) -> bool {
    let bytes = body.as_bytes();
    let mut hex_run = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'`' {
            return true;
        }
        if b == b'#' && i + 1 < bytes.len() && matches!(bytes[i + 1], b'1'..=b'9') {
            return true;
        }
        if is_lower_hex_byte(b) {
            hex_run += 1;
            if hex_run == 32 {
                return true;
            }
        } else {
            hex_run = 0;
        }
        i += 1;
    }
    false
}

/// Scans plain prose `text` for task numbers (`#123`, `owner/repo#123`) and 32-hex run IDs,
/// obeying the left/right boundary rules `(?<![\w/#&.-])` and `(?![\w-])`.
pub fn scan_text_references(text: &str) -> Vec<TextReferenceMatch> {
    scan_text_references_with_bounds(text, None, None)
}

/// Like [`scan_text_references`], seeding boundary checks with the real character immediately
/// preceding and/or following `text` across excluded inline spans (such as `` `foo`#12 ``).
pub fn scan_text_references_with_bounds(
    text: &str,
    initial_prev: Option<char>,
    trailing_next: Option<char>,
) -> Vec<TextReferenceMatch> {
    let bytes = text.as_bytes();
    let mut matches = Vec::new();
    let mut prev_char: Option<char> = initial_prev;
    let mut skip_until: usize = 0;

    for (idx, ch) in text.char_indices() {
        if idx < skip_until {
            prev_char = Some(ch);
            continue;
        }
        if prev_char.is_some_and(is_left_boundary_blocker) {
            prev_char = Some(ch);
            continue;
        }

        if ch == '#'
            && let Some((end, number)) = parse_hash_number(bytes, idx)
            && right_boundary_ok(text, end, trailing_next)
        {
            matches.push(TextReferenceMatch {
                start: idx,
                end,
                raw: text[idx..end].to_owned(),
                reference: RawReference::Task {
                    repository: None,
                    number,
                },
            });
            skip_until = end;
            prev_char = Some(ch);
            continue;
        }

        if is_repo_byte(bytes[idx])
            && let Some((end, repo, number)) = parse_repo_hash_number(text, idx)
            && right_boundary_ok(text, end, trailing_next)
        {
            matches.push(TextReferenceMatch {
                start: idx,
                end,
                raw: text[idx..end].to_owned(),
                reference: RawReference::Task {
                    repository: Some(repo.to_owned()),
                    number,
                },
            });
            skip_until = end;
            prev_char = Some(ch);
            continue;
        }

        if is_lower_hex_byte(bytes[idx])
            && let Some(end) = parse_run_id_at(bytes, idx)
            && right_boundary_ok(text, end, trailing_next)
        {
            matches.push(TextReferenceMatch {
                start: idx,
                end,
                raw: text[idx..end].to_owned(),
                reference: RawReference::Run {
                    id: text[idx..end].to_owned(),
                },
            });
            skip_until = end;
            prev_char = Some(ch);
            continue;
        }

        prev_char = Some(ch);
    }

    matches
}

/// Parses a single-line inline code span as a task, run ID, source location, or candidate name.
pub fn parse_code_reference(code: &str) -> Option<RawReference> {
    let value = code.trim();
    if value.is_empty() {
        return None;
    }

    if let Some(task) = parse_exact_task(value) {
        return Some(task);
    }

    if value.len() == 32 && value.bytes().all(is_lower_hex_byte) {
        return Some(RawReference::Run {
            id: value.to_owned(),
        });
    }

    if let Some(source) = parse_exact_source(value) {
        return Some(source);
    }

    if is_valid_reference_name(value) {
        return Some(RawReference::Name {
            value: value.to_owned(),
        });
    }

    None
}

fn is_left_boundary_blocker(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '/' | '#' | '&' | '.' | '-')
}

fn is_right_boundary_blocker(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-')
}

fn right_boundary_ok(text: &str, end: usize, trailing_next: Option<char>) -> bool {
    let next = text[end..].chars().next().or(trailing_next);
    next.is_none_or(|ch| !is_right_boundary_blocker(ch))
}

fn is_repo_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

fn is_lower_hex_byte(b: u8) -> bool {
    b.is_ascii_digit() || matches!(b, b'a'..=b'f')
}

/// Parses `#<number>` starting at `hash_idx` where `number` matches `[1-9][0-9]{0,8}`.
fn parse_hash_number(bytes: &[u8], hash_idx: usize) -> Option<(usize, u64)> {
    if bytes.get(hash_idx) != Some(&b'#') {
        return None;
    }
    let start = hash_idx + 1;
    let first = *bytes.get(start)?;
    if !matches!(first, b'1'..=b'9') {
        return None;
    }
    let mut end = start + 1;
    let max_end = (start + 9).min(bytes.len());
    while end < max_end && bytes[end].is_ascii_digit() {
        end += 1;
    }
    let number = parse_ascii_u64(&bytes[start..end])?;
    Some((end, number))
}

/// Parses `<owner>/<repo>#<number>` starting at `start_idx`.
fn parse_repo_hash_number(text: &str, start_idx: usize) -> Option<(usize, &str, u64)> {
    let bytes = text.as_bytes();
    let mut pos = start_idx;
    while pos < bytes.len() && is_repo_byte(bytes[pos]) {
        pos += 1;
    }
    if pos == start_idx || bytes.get(pos) != Some(&b'/') {
        return None;
    }
    pos += 1;
    let repo_start = pos;
    while pos < bytes.len() && is_repo_byte(bytes[pos]) {
        pos += 1;
    }
    if pos == repo_start || bytes.get(pos) != Some(&b'#') {
        return None;
    }
    let repo = &text[start_idx..pos];
    let (end, number) = parse_hash_number(bytes, pos)?;
    Some((end, repo, number))
}

/// Parses a 32-character lowercase hexadecimal run ID starting at `start_idx`.
fn parse_run_id_at(bytes: &[u8], start_idx: usize) -> Option<usize> {
    let end = start_idx.checked_add(32)?;
    if end > bytes.len() {
        return None;
    }
    if bytes[start_idx..end].iter().copied().all(is_lower_hex_byte) {
        Some(end)
    } else {
        None
    }
}

fn parse_exact_number(s: &str) -> Option<u64> {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 9 {
        return None;
    }
    if !matches!(bytes[0], b'1'..=b'9') || !bytes[1..].iter().all(u8::is_ascii_digit) {
        return None;
    }
    parse_ascii_u64(bytes)
}

fn parse_ascii_u64(bytes: &[u8]) -> Option<u64> {
    let mut acc: u64 = 0;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        acc = acc.checked_mul(10)?.checked_add(u64::from(b - b'0'))?;
    }
    Some(acc)
}

fn parse_exact_task(value: &str) -> Option<RawReference> {
    if let Some(rest) = value.strip_prefix('#') {
        let number = parse_exact_number(rest)?;
        return Some(RawReference::Task {
            repository: None,
            number,
        });
    }
    let (repo, num_str) = value.split_once('#')?;
    let (owner, name) = repo.split_once('/')?;
    if owner.is_empty()
        || name.is_empty()
        || name.contains('/')
        || !owner.bytes().all(is_repo_byte)
        || !name.bytes().all(is_repo_byte)
    {
        return None;
    }
    let number = parse_exact_number(num_str)?;
    Some(RawReference::Task {
        repository: Some(repo.to_owned()),
        number,
    })
}

fn parse_exact_source(value: &str) -> Option<RawReference> {
    let (path, lines) = value.split_once(':')?;
    if lines.contains(':') {
        return None;
    }
    if path.chars().any(char::is_whitespace) || !path.contains('/') || path.ends_with('/') {
        return None;
    }
    let (start_line, end_line) = if let Some((start_s, end_s)) = lines.split_once('-') {
        let start = parse_exact_number(start_s)?;
        let end = parse_exact_number(end_s)?;
        (start, (end > start).then_some(end))
    } else {
        let start = parse_exact_number(lines)?;
        (start, None)
    };
    Some(RawReference::Source {
        path: path.to_owned(),
        start_line,
        end_line,
    })
}

fn is_valid_reference_name(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_alphanumeric() {
        return false;
    }
    let mut rest_count = 0usize;
    for ch in chars {
        rest_count += 1;
        if rest_count > 99 {
            return false;
        }
        if !(ch.is_alphanumeric() || matches!(ch, '_' | '.' | ':' | '/' | '@' | ' ' | '-')) {
            return false;
        }
    }
    true
}
