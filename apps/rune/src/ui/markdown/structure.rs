use super::{MarkdownStructure, TaskCheckbox};

pub(super) fn wrap_in_fence(lang: &str, code: &str) -> String {
    let mut max_run = 0usize;
    let mut cur = 0usize;
    for b in code.bytes() {
        if b == b'`' {
            cur += 1;
            max_run = max_run.max(cur);
        } else {
            cur = 0;
        }
    }
    let fence_len = max_run.max(2) + 1;
    let fence = "`".repeat(fence_len);
    if code.ends_with('\n') {
        format!("{fence}{lang}\n{code}{fence}")
    } else {
        format!("{fence}{lang}\n{code}\n{fence}")
    }
}

fn strip_blockquote_markers(mut line: &str) -> &str {
    loop {
        let mut spaces = 0usize;
        let bytes = line.as_bytes();
        while spaces < bytes.len() && spaces < 3 && bytes[spaces] == b' ' {
            spaces += 1;
        }
        if bytes.get(spaces) == Some(&b'>') {
            let mut next = spaces + 1;
            if bytes.get(next) == Some(&b' ') {
                next += 1;
            }
            line = &line[next..];
        } else {
            return line;
        }
    }
}

fn leading_indent_cols(line: &str) -> (usize, &str) {
    let mut cols = 0usize;
    let mut byte_idx = 0usize;
    for (idx, ch) in line.char_indices() {
        match ch {
            ' ' => {
                cols += 1;
                byte_idx = idx + 1;
            }
            '\t' => {
                cols += 4 - (cols % 4);
                byte_idx = idx + 1;
            }
            _ => break,
        }
    }
    (cols, &line[byte_idx..])
}

fn is_thematic_break(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    let Some(&marker) = bytes.first() else {
        return false;
    };
    if !matches!(marker, b'-' | b'*' | b'_') {
        return false;
    }
    let mut count = 0usize;
    for &b in bytes {
        if b == marker {
            count += 1;
        } else if !matches!(b, b' ' | b'\t') {
            return false;
        }
    }
    count >= 3
}

/// Parses a list item marker at the start of `rest` (after leading indentation), returning
/// `(marker_cols, after_marker_slice)` when `rest` begins a bullet or ordered list item.
fn parse_list_marker(rest: &str) -> Option<(usize, &str)> {
    if is_thematic_break(rest) {
        return None;
    }
    let bytes = rest.as_bytes();
    let first = *bytes.first()?;
    if matches!(first, b'-' | b'*' | b'+') {
        return match bytes.get(1) {
            None => Some((1, "")),
            Some(b' ' | b'\t') => Some((1, &rest[1..])),
            _ => None,
        };
    }
    if first.is_ascii_digit() {
        let mut digits = 0usize;
        while digits < bytes.len() && digits < 9 && bytes[digits].is_ascii_digit() {
            digits += 1;
        }
        if matches!(bytes.get(digits), Some(b'.' | b')')) {
            let delim_end = digits + 1;
            return match bytes.get(delim_end) {
                None => Some((delim_end, "")),
                Some(b' ' | b'\t') => Some((delim_end, &rest[delim_end..])),
                _ => None,
            };
        }
    }
    None
}

fn parse_task_checkbox(after_marker: &str) -> Option<TaskCheckbox> {
    let (gap, tail) = leading_indent_cols(after_marker);
    // Five or more columns after a bullet start an indented code block instead of task text.
    if gap == 0 || gap > 4 {
        return None;
    }
    let (kind, rest) = if let Some(r) = tail
        .strip_prefix("[x]")
        .or_else(|| tail.strip_prefix("[X]"))
    {
        (TaskCheckbox::Done, r)
    } else if let Some(r) = tail.strip_prefix("[ ]") {
        (TaskCheckbox::Open, r)
    } else {
        let r = tail.strip_prefix("[~]")?;
        (TaskCheckbox::Active, r)
    };
    let (after_box_gap, after_box_text) = leading_indent_cols(rest);
    if kind == TaskCheckbox::Active {
        // Matches `rune-kit::markdown::task::active_box`: requires whitespace + non-empty text.
        if after_box_gap > 0 && !after_box_text.trim().is_empty() {
            Some(TaskCheckbox::Active)
        } else {
            None
        }
    } else if rest.is_empty() || after_box_gap > 0 {
        Some(kind)
    } else {
        None
    }
}

/// Scans `body` in CommonMark block order to extract:
/// 1. Language labels for every `Block::Code` (fenced code blocks indented `<= 3` spaces plus
///    `None` entries for 4-space indented code blocks so indices never drift off-by-one).
/// 2. GFM task list checkbox states (`[ ]`, `[x]`, `[~]`) in document order of list items.
pub(super) fn scan_markdown_structure(body: &str) -> MarkdownStructure {
    let mut code_langs: Vec<Option<String>> = Vec::new();
    let mut list_checkboxes: Vec<Option<TaskCheckbox>> = Vec::new();
    let mut open_fence: Option<(u8, usize)> = None;
    let mut in_indented_code = false;
    let mut prev_line_blank = true;
    let mut list_content_col = 0usize;

    for raw_line in body.lines() {
        let stripped = strip_blockquote_markers(raw_line);
        let (indent, rest) = leading_indent_cols(stripped);
        let is_blank = rest.trim().is_empty();

        if let Some((fence_ch, fence_len)) = open_fence {
            if !is_blank && indent <= list_content_col + 3 {
                let bytes = rest.as_bytes();
                let count = bytes.iter().take_while(|&&b| b == fence_ch).count();
                if count >= fence_len && rest[count..].trim().is_empty() {
                    open_fence = None;
                    prev_line_blank = false;
                }
            }
            continue;
        }

        if in_indented_code {
            if is_blank {
                prev_line_blank = true;
                continue;
            }
            if indent >= list_content_col + 4 {
                prev_line_blank = false;
                continue;
            }
            in_indented_code = false;
        }

        if is_blank {
            prev_line_blank = true;
            continue;
        }

        if indent < list_content_col {
            list_content_col = 0;
        }

        // CommonMark §4.4: 4+ spaces past active list content indent after a blank line starts an
        // indented code block (taking precedence over code fences).
        if prev_line_blank && indent >= list_content_col + 4 {
            code_langs.push(None);
            in_indented_code = true;
            prev_line_blank = false;
            continue;
        }

        // Check for a CommonMark code fence (`<= 3` spaces past list content indent).
        if indent <= list_content_col + 3 {
            let bytes = rest.as_bytes();
            let first = bytes.first().copied();
            if matches!(first, Some(b'`' | b'~')) {
                let ch = first.unwrap_or(b'`');
                let count = bytes.iter().take_while(|&&b| b == ch).count();
                if count >= 3 {
                    let info = rest[count..].trim();
                    // Backtick info strings cannot contain backticks (CommonMark §4.5).
                    if !(ch == b'`' && info.contains('`')) {
                        let lang_word = info
                            .split(|c: char| c.is_whitespace() || c == ',')
                            .next()
                            .unwrap_or("");
                        let is_special = matches!(
                            lang_word.to_ascii_lowercase().as_str(),
                            "diff" | "patch" | "mermaid"
                        );
                        if !is_special {
                            code_langs.push((!lang_word.is_empty()).then(|| lang_word.to_owned()));
                        }
                        open_fence = Some((ch, count));
                        prev_line_blank = false;
                        continue;
                    }
                }
            }
        }

        // Track list items and GFM task checkboxes.
        if indent <= list_content_col + 3
            && let Some((marker_cols, after_marker)) = parse_list_marker(rest)
        {
            list_checkboxes.push(parse_task_checkbox(after_marker));
            let (after_gap, _) = leading_indent_cols(after_marker);
            let content_gap = if after_gap == 0 || after_gap > 4 {
                1
            } else {
                after_gap
            };
            list_content_col = indent + marker_cols + content_gap;
            prev_line_blank = false;
            continue;
        }

        prev_line_blank = false;
    }

    MarkdownStructure {
        code_langs,
        list_checkboxes,
    }
}
