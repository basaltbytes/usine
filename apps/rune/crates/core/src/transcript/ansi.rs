//! Pure-Rust, UTF-8-safe ANSI SGR parser and escape-sequence stripper for terminal output.

/// Foreground color extracted from ANSI SGR escape sequences.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AnsiColor {
    #[default]
    Default,
    Black,
    Red,
    Green,
    Yellow,
    Blue,
    Magenta,
    Cyan,
    White,
    BrightBlack,
    BrightRed,
    BrightGreen,
    BrightYellow,
    BrightBlue,
    BrightMagenta,
    BrightCyan,
    BrightWhite,
    Rgb(u8, u8, u8),
}

/// Text attributes active for an [`AnsiSpan`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AnsiStyle {
    pub fg: AnsiColor,
    pub bold: bool,
    pub dim: bool,
    pub italic: bool,
    pub underline: bool,
}

/// Contiguous run of UTF-8 text sharing an identical [`AnsiStyle`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnsiSpan {
    pub text: String,
    pub style: AnsiStyle,
}

/// One parsed output line consisting of coalesced [`AnsiSpan`] runs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnsiLine {
    pub spans: Vec<AnsiSpan>,
}

/// Parses ANSI-styled terminal output into styled lines.
///
/// Handles `\r\n` and `\n` line breaks while preserving active [`AnsiStyle`] across lines,
/// overwrites carriage-return progress lines (`foo\rbar`), applies CSI SGR text styling, and
/// strips non-SGR CSI, OSC, DCS/APC/PM/SOS, and 2-byte ESC control sequences cleanly.
pub fn parse_ansi_lines(input: &str) -> Vec<AnsiLine> {
    parse_ansi_internal(input).0
}

/// Removes ANSI escape sequences and resolves carriage-return progress overwrites, returning
/// plain UTF-8 text.
pub fn strip_ansi(input: &str) -> String {
    let (lines, ended_with_newline) = parse_ansi_internal(input);
    let mut out = String::with_capacity(input.len());
    for (idx, line) in lines.iter().enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        for span in &line.spans {
            out.push_str(&span.text);
        }
    }
    if ended_with_newline {
        out.push('\n');
    }
    out
}

fn parse_ansi_internal(input: &str) -> (Vec<AnsiLine>, bool) {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    let mut lines: Vec<AnsiLine> = Vec::new();
    let mut current_spans: Vec<AnsiSpan> = Vec::new();
    let mut style = AnsiStyle::default();
    let mut pending_cr = false;
    let mut has_pending_line = false;
    let mut ended_with_newline = false;

    while i < len {
        match bytes[i] {
            b'\x1b' => {
                i = consume_escape(input, i, &mut style);
            }
            b'\n' => {
                lines.push(AnsiLine {
                    spans: std::mem::take(&mut current_spans),
                });
                pending_cr = false;
                has_pending_line = false;
                ended_with_newline = true;
                i += 1;
            }
            b'\r' => {
                if bytes.get(i + 1) == Some(&b'\n') {
                    lines.push(AnsiLine {
                        spans: std::mem::take(&mut current_spans),
                    });
                    pending_cr = false;
                    has_pending_line = false;
                    ended_with_newline = true;
                    i += 2;
                } else {
                    pending_cr = true;
                    i += 1;
                }
            }
            _ => {
                let start = i;
                // Stopping only on ASCII control bytes (< 0x80) guarantees UTF-8 char boundaries.
                while i < len && !matches!(bytes[i], b'\x1b' | b'\n' | b'\r') {
                    i += 1;
                }
                if let Some(chunk) = input.get(start..i)
                    && !chunk.is_empty()
                {
                    if pending_cr {
                        current_spans.clear();
                        pending_cr = false;
                    }
                    push_styled_text(&mut current_spans, chunk, style);
                    has_pending_line = true;
                    ended_with_newline = false;
                }
            }
        }
    }

    if has_pending_line {
        lines.push(AnsiLine {
            spans: current_spans,
        });
    }

    (lines, ended_with_newline)
}

fn push_styled_text(spans: &mut Vec<AnsiSpan>, chunk: &str, style: AnsiStyle) {
    if let Some(last) = spans.last_mut()
        && last.style == style
    {
        last.text.push_str(chunk);
        return;
    }
    spans.push(AnsiSpan {
        text: chunk.to_owned(),
        style,
    });
}

/// Consumes an escape sequence starting at `esc_idx` (`bytes[esc_idx] == 0x1b`), updating `style`
/// when the sequence is a valid CSI SGR command, and returns the next byte index on a valid UTF-8
/// boundary.
fn consume_escape(input: &str, esc_idx: usize, style: &mut AnsiStyle) -> usize {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let next_idx = esc_idx + 1;
    let Some(&intro) = bytes.get(next_idx) else {
        return len;
    };

    match intro {
        // CSI: ESC [ <param 0x30..=0x3F>* <intermediate 0x20..=0x2F>* <final 0x40..=0x7E>
        b'[' => {
            let param_start = next_idx + 1;
            let mut j = param_start;
            while j < len && (0x30..=0x3F).contains(&bytes[j]) {
                j += 1;
            }
            let param_end = j;
            while j < len && (0x20..=0x2F).contains(&bytes[j]) {
                j += 1;
            }
            let has_intermediates = j > param_end;
            match bytes.get(j).copied() {
                Some(final_byte) if (0x40..=0x7E).contains(&final_byte) => {
                    if final_byte == b'm'
                        && !has_intermediates
                        && let Some(params) = input.get(param_start..param_end)
                        && params
                            .bytes()
                            .all(|b| b.is_ascii_digit() || b == b';' || b == b':')
                    {
                        apply_sgr(params, style);
                    }
                    j + 1
                }
                // Truncated or malformed CSI: stop before any non-CSI byte (never split UTF-8).
                _ => j,
            }
        }
        // OSC: ESC ] ... (BEL | ESC \)
        b']' => consume_string_sequence(bytes, next_idx + 1, true),
        // DCS (P), SOS (X), PM (^), APC (_): ESC <ch> ... (ESC \)
        b'P' | b'X' | b'^' | b'_' => consume_string_sequence(bytes, next_idx + 1, false),
        // Standard ESC with optional intermediate bytes (0x20..=0x2F) + final byte (0x30..=0x7E),
        // e.g. `ESC ( B`, `ESC =`, `ESC >`, `ESC 7`, `ESC M`.
        0x20..=0x2F => {
            let mut j = next_idx + 1;
            while j < len && (0x20..=0x2F).contains(&bytes[j]) {
                j += 1;
            }
            if bytes.get(j).is_some_and(|b| (0x30..=0x7E).contains(b)) {
                j + 1
            } else {
                j
            }
        }
        0x30..=0x7E => next_idx + 1,
        // Unexpected non-ASCII or control byte after ESC: drop only the lone ESC byte so multi-byte
        // UTF-8 characters immediately following it stay intact.
        _ => next_idx,
    }
}

fn consume_string_sequence(bytes: &[u8], start: usize, allow_bel: bool) -> usize {
    let len = bytes.len();
    let mut j = start;
    while j < len {
        let b = bytes[j];
        if allow_bel && b == 0x07 {
            return j + 1;
        }
        if b == b'\x1b' && bytes.get(j + 1) == Some(&b'\\') {
            return j + 2;
        }
        if b == b'\n' {
            return j;
        }
        j += 1;
    }
    len
}

fn apply_sgr(params: &str, style: &mut AnsiStyle) {
    if params.is_empty() {
        *style = AnsiStyle::default();
        return;
    }

    let tokens: Vec<&str> = params.split(';').collect();
    let mut idx = 0usize;
    while idx < tokens.len() {
        let token = tokens[idx];
        if token.contains(':') {
            apply_colon_sgr_token(token, style);
            idx += 1;
            continue;
        }

        let Some(code) = parse_sgr_u16(token) else {
            idx += 1;
            continue;
        };

        match code {
            0 => *style = AnsiStyle::default(),
            1 => style.bold = true,
            2 => style.dim = true,
            3 => style.italic = true,
            4 => style.underline = true,
            22 => {
                style.bold = false;
                style.dim = false;
            }
            23 => style.italic = false,
            24 => style.underline = false,
            30 => style.fg = AnsiColor::Black,
            31 => style.fg = AnsiColor::Red,
            32 => style.fg = AnsiColor::Green,
            33 => style.fg = AnsiColor::Yellow,
            34 => style.fg = AnsiColor::Blue,
            35 => style.fg = AnsiColor::Magenta,
            36 => style.fg = AnsiColor::Cyan,
            37 => style.fg = AnsiColor::White,
            38 => {
                idx = consume_extended_color(&tokens, idx, Some(&mut style.fg));
                continue;
            }
            39 => style.fg = AnsiColor::Default,
            40..=47 | 49 | 100..=107 => {}
            48 | 58 => {
                idx = consume_extended_color(&tokens, idx, None);
                continue;
            }
            90 => style.fg = AnsiColor::BrightBlack,
            91 => style.fg = AnsiColor::BrightRed,
            92 => style.fg = AnsiColor::BrightGreen,
            93 => style.fg = AnsiColor::BrightYellow,
            94 => style.fg = AnsiColor::BrightBlue,
            95 => style.fg = AnsiColor::BrightMagenta,
            96 => style.fg = AnsiColor::BrightCyan,
            97 => style.fg = AnsiColor::BrightWhite,
            _ => {}
        }
        idx += 1;
    }
}

/// Consumes `38`/`48`/`58` semicolon-separated extended color arguments (`;5;N` or `;2;R;G;B`),
/// writing into `target_fg` when `Some` and skipping background/underline color arguments cleanly.
fn consume_extended_color(
    tokens: &[&str],
    idx: usize,
    target_fg: Option<&mut AnsiColor>,
) -> usize {
    let mode = tokens.get(idx + 1).and_then(|t| parse_sgr_u16(t));
    match mode {
        Some(5) => {
            if let Some(color_idx) = tokens.get(idx + 2).and_then(|t| parse_sgr_u8(t))
                && let Some(fg) = target_fg
            {
                *fg = ansi_256_color(color_idx);
            }
            (idx + 3).min(tokens.len())
        }
        Some(2) => {
            if let (Some(r), Some(g), Some(b)) = (
                tokens.get(idx + 2).and_then(|t| parse_sgr_u8(t)),
                tokens.get(idx + 3).and_then(|t| parse_sgr_u8(t)),
                tokens.get(idx + 4).and_then(|t| parse_sgr_u8(t)),
            ) && let Some(fg) = target_fg
            {
                *fg = AnsiColor::Rgb(r, g, b);
            }
            (idx + 5).min(tokens.len())
        }
        _ => idx + 1,
    }
}

/// Handles ITU T.416 colon-separated SGR subparameters (`38:5:N`, `38:2::R:G:B`, `4:0`, `48:...`).
fn apply_colon_sgr_token(token: &str, style: &mut AnsiStyle) {
    let parts: Vec<&str> = token.split(':').collect();
    let Some(first) = parts.first().and_then(|p| parse_sgr_u16(p)) else {
        return;
    };
    match first {
        4 => {
            let sub = parts.get(1).and_then(|p| parse_sgr_u16(p)).unwrap_or(1);
            style.underline = sub != 0;
        }
        38 => match parts.get(1).and_then(|p| parse_sgr_u16(p)) {
            Some(5) => {
                if let Some(n) = parts.get(2).and_then(|p| parse_sgr_u8(p)) {
                    style.fg = ansi_256_color(n);
                }
            }
            Some(2) => {
                // ITU T.416 allows `38:2:<colorspace>:R:G:B` (6 parts) or `38:2:R:G:B` (5 parts).
                let rgb_offset = if parts.len() >= 6 { 3 } else { 2 };
                if let (Some(r), Some(g), Some(b)) = (
                    parts.get(rgb_offset).and_then(|p| parse_sgr_u8(p)),
                    parts.get(rgb_offset + 1).and_then(|p| parse_sgr_u8(p)),
                    parts.get(rgb_offset + 2).and_then(|p| parse_sgr_u8(p)),
                ) {
                    style.fg = AnsiColor::Rgb(r, g, b);
                }
            }
            _ => {}
        },
        // Gracefully ignore background (48) and underline (58) extended colon colors.
        48 | 58 => {}
        _ => {}
    }
}

fn parse_sgr_u16(token: &str) -> Option<u16> {
    if token.is_empty() {
        return Some(0);
    }
    token.parse::<u16>().ok()
}

fn parse_sgr_u8(token: &str) -> Option<u8> {
    if token.is_empty() {
        return Some(0);
    }
    token.parse::<u8>().ok()
}

/// Maps an xterm 256-color palette index (`0..=255`) to an [`AnsiColor`].
fn ansi_256_color(index: u8) -> AnsiColor {
    match index {
        0 => AnsiColor::Black,
        1 => AnsiColor::Red,
        2 => AnsiColor::Green,
        3 => AnsiColor::Yellow,
        4 => AnsiColor::Blue,
        5 => AnsiColor::Magenta,
        6 => AnsiColor::Cyan,
        7 => AnsiColor::White,
        8 => AnsiColor::BrightBlack,
        9 => AnsiColor::BrightRed,
        10 => AnsiColor::BrightGreen,
        11 => AnsiColor::BrightYellow,
        12 => AnsiColor::BrightBlue,
        13 => AnsiColor::BrightMagenta,
        14 => AnsiColor::BrightCyan,
        15 => AnsiColor::BrightWhite,
        16..=231 => {
            const CUBE: [u8; 6] = [0, 95, 135, 175, 215, 255];
            let offset = usize::from(index - 16);
            let r = CUBE[offset / 36];
            let g = CUBE[(offset / 6) % 6];
            let b = CUBE[offset % 6];
            AnsiColor::Rgb(r, g, b)
        }
        232..=255 => {
            let level = 8 + 10 * (index - 232);
            AnsiColor::Rgb(level, level, level)
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_bright_256_and_truecolor_fg_and_skips_background() {
        let input = concat!(
            "\x1b[31mred\x1b[92mbright-green\x1b[39mplain",
            "\x1b[38;5;196m256-red\x1b[38;5;240mgray",
            "\x1b[38;2;12;34;56mrgb",
            "\x1b[48;2;1;2;31mstill-rgb",
            "\x1b[48;5;31;41;104mstill-rgb-2",
            "\x1b[0mreset"
        );
        let lines = parse_ansi_lines(input);
        assert_eq!(lines.len(), 1);
        let spans = &lines[0].spans;
        assert_eq!(
            spans,
            &vec![
                AnsiSpan {
                    text: "red".to_owned(),
                    style: AnsiStyle {
                        fg: AnsiColor::Red,
                        ..AnsiStyle::default()
                    },
                },
                AnsiSpan {
                    text: "bright-green".to_owned(),
                    style: AnsiStyle {
                        fg: AnsiColor::BrightGreen,
                        ..AnsiStyle::default()
                    },
                },
                AnsiSpan {
                    text: "plain".to_owned(),
                    style: AnsiStyle::default(),
                },
                AnsiSpan {
                    text: "256-red".to_owned(),
                    style: AnsiStyle {
                        fg: AnsiColor::Rgb(255, 0, 0),
                        ..AnsiStyle::default()
                    },
                },
                AnsiSpan {
                    text: "gray".to_owned(),
                    style: AnsiStyle {
                        fg: AnsiColor::Rgb(88, 88, 88),
                        ..AnsiStyle::default()
                    },
                },
                AnsiSpan {
                    text: "rgbstill-rgbstill-rgb-2".to_owned(),
                    style: AnsiStyle {
                        fg: AnsiColor::Rgb(12, 34, 56),
                        ..AnsiStyle::default()
                    },
                },
                AnsiSpan {
                    text: "reset".to_owned(),
                    style: AnsiStyle::default(),
                },
            ]
        );
        assert_eq!(
            strip_ansi(input),
            "redbright-greenplain256-redgrayrgbstill-rgbstill-rgb-2reset"
        );
    }

    #[test]
    fn parses_bold_dim_italic_underline_and_reset_codes_plus_colon_subparams() {
        let input = "\x1b[1;2;3;4mall\x1b[22mno-intensity\x1b[23mno-italic\x1b[24mno-underline\x1b[38:5:10;4:3mcolon\x1b[mclear";
        let lines = parse_ansi_lines(input);
        assert_eq!(lines.len(), 1);
        let spans = &lines[0].spans;
        assert_eq!(
            spans[0],
            AnsiSpan {
                text: "all".to_owned(),
                style: AnsiStyle {
                    fg: AnsiColor::Default,
                    bold: true,
                    dim: true,
                    italic: true,
                    underline: true,
                },
            }
        );
        assert_eq!(
            spans[1],
            AnsiSpan {
                text: "no-intensity".to_owned(),
                style: AnsiStyle {
                    fg: AnsiColor::Default,
                    bold: false,
                    dim: false,
                    italic: true,
                    underline: true,
                },
            }
        );
        assert_eq!(
            spans[2],
            AnsiSpan {
                text: "no-italic".to_owned(),
                style: AnsiStyle {
                    fg: AnsiColor::Default,
                    bold: false,
                    dim: false,
                    italic: false,
                    underline: true,
                },
            }
        );
        assert_eq!(
            spans[3],
            AnsiSpan {
                text: "no-underline".to_owned(),
                style: AnsiStyle::default(),
            }
        );
        assert_eq!(
            spans[4],
            AnsiSpan {
                text: "colon".to_owned(),
                style: AnsiStyle {
                    fg: AnsiColor::BrightGreen,
                    underline: true,
                    ..AnsiStyle::default()
                },
            }
        );
        assert_eq!(
            spans[5],
            AnsiSpan {
                text: "clear".to_owned(),
                style: AnsiStyle::default(),
            }
        );
    }

    #[test]
    fn preserves_active_style_across_crlf_and_lf_and_coalesces_adjacent_spans() {
        let input = "\x1b[1;34mline 1\r\nline \x1b[34m2\n\x1b[0mline 3\n";
        let lines = parse_ansi_lines(input);
        assert_eq!(lines.len(), 3);
        let bold_blue = AnsiStyle {
            fg: AnsiColor::Blue,
            bold: true,
            ..AnsiStyle::default()
        };
        assert_eq!(
            lines[0].spans,
            vec![AnsiSpan {
                text: "line 1".to_owned(),
                style: bold_blue,
            }]
        );
        assert_eq!(
            lines[1].spans,
            vec![AnsiSpan {
                text: "line 2".to_owned(),
                style: bold_blue,
            }]
        );
        assert_eq!(
            lines[2].spans,
            vec![AnsiSpan {
                text: "line 3".to_owned(),
                style: AnsiStyle::default(),
            }]
        );
        assert_eq!(strip_ansi(input), "line 1\nline 2\nline 3\n");
    }

    #[test]
    fn handles_utf8_accents_emoji_and_carriage_return_progress_overwrites() {
        let progress = "Compiling café ☕ 10%\r\x1b[32mCompiling café ☕ 100% 🚀\x1b[0m\nDone ✨";
        let lines = parse_ansi_lines(progress);
        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[0].spans,
            vec![AnsiSpan {
                text: "Compiling café ☕ 100% 🚀".to_owned(),
                style: AnsiStyle {
                    fg: AnsiColor::Green,
                    ..AnsiStyle::default()
                },
            }]
        );
        assert_eq!(
            lines[1].spans,
            vec![AnsiSpan {
                text: "Done ✨".to_owned(),
                style: AnsiStyle::default(),
            }]
        );
        assert_eq!(strip_ansi(progress), "Compiling café ☕ 100% 🚀\nDone ✨");

        // Trailing lone CR without following text does not erase the line.
        assert_eq!(strip_ansi("step 1\rstep 2\r"), "step 2");
    }

    #[test]
    fn strips_osc_hyperlinks_titles_non_sgr_csi_and_esc_sequences() {
        let input = concat!(
            "\x1b]0;Window Title café\x07",
            "\x1b[?25l\x1b[2K\x1b(B",
            "\x1b]8;;https://example.com\x07click\x1b]8;;\x07 ",
            "\x1b]8;;https://example.org\x1b\\here\x1b]8;;\x1b\\",
            "\x1b[?25h\x1b=\x1b>"
        );
        assert_eq!(strip_ansi(input), "click here");
        let lines = parse_ansi_lines(input);
        assert_eq!(lines.len(), 1);
        assert_eq!(
            lines[0].spans,
            vec![AnsiSpan {
                text: "click here".to_owned(),
                style: AnsiStyle::default(),
            }]
        );
    }

    #[test]
    fn handles_malformed_and_truncated_escape_sequences_without_panicking() {
        for tricky in [
            "",
            "\x1b",
            "\x1b[",
            "\x1b[31",
            "\x1b[38;5",
            "\x1b[38;2;1;2",
            "\x1b[48;2;1",
            "\x1b]0;unterminated title",
            "\x1bPdcs-unterminated",
            "\x1bé",
            "\x1b[31é",
            "\x1b[31🚀\x1b[0m",
            "\x1b(é",
        ] {
            let lines = parse_ansi_lines(tricky);
            let stripped = strip_ansi(tricky);
            let rejoined: String = lines
                .iter()
                .map(|l| {
                    l.spans
                        .iter()
                        .map(|s| s.text.as_str())
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
                .join("\n");
            assert_eq!(stripped, rejoined);
        }
        assert_eq!(strip_ansi("\x1bé"), "é");
        assert_eq!(strip_ansi("\x1b[31é"), "é");
        assert_eq!(strip_ansi("\x1b[31🚀\x1b[0m"), "🚀");
    }

    #[test]
    fn bounds_unterminated_osc_and_dcs_sequences_at_newline() {
        let osc = "prefix\x1b]0;truncated title\nnext line\nfinal";
        assert_eq!(strip_ansi(osc), "prefix\nnext line\nfinal");
        let osc_lines = parse_ansi_lines(osc);
        assert_eq!(osc_lines.len(), 3);
        assert_eq!(osc_lines[0].spans[0].text, "prefix");
        assert_eq!(osc_lines[1].spans[0].text, "next line");
        assert_eq!(osc_lines[2].spans[0].text, "final");

        let dcs = "\x1bPunterminated-dcs-payload\r\nrecovered line";
        assert_eq!(strip_ansi(dcs), "\nrecovered line");
        let dcs_lines = parse_ansi_lines(dcs);
        assert_eq!(dcs_lines.len(), 2);
        assert!(dcs_lines[0].spans.is_empty());
        assert_eq!(dcs_lines[1].spans[0].text, "recovered line");
    }

    #[test]
    fn maps_all_256_palette_bands_accurately() {
        assert_eq!(ansi_256_color(0), AnsiColor::Black);
        assert_eq!(ansi_256_color(7), AnsiColor::White);
        assert_eq!(ansi_256_color(8), AnsiColor::BrightBlack);
        assert_eq!(ansi_256_color(15), AnsiColor::BrightWhite);
        assert_eq!(ansi_256_color(16), AnsiColor::Rgb(0, 0, 0));
        assert_eq!(ansi_256_color(231), AnsiColor::Rgb(255, 255, 255));
        assert_eq!(ansi_256_color(232), AnsiColor::Rgb(8, 8, 8));
        assert_eq!(ansi_256_color(255), AnsiColor::Rgb(238, 238, 238));
    }
}
