//! Syntax spans for inline code and diffs.

use crate::theme::{TEXT_CONTRAST, UsineTheme, painted};
use rune::{Color, El, Span, rich};
use rune_kit::syntax::{Highlighter, Syntax, SyntaxTheme, known};
use rune_kit::{CodeView, legible_on_all};

/// Rune colors only this many bytes of a source, up to a line end, and leaves the rest plain.
/// Its limits are private: `MAX_SOURCE` and `MAX_TOKENS` in `rune_kit::syntax`.
const COLORED_BYTES: usize = 128 * 1024;
/// Rune colors only this many ranges of a source, and leaves the rest plain.
const COLORED_RANGES: usize = 32 * 1024;

/// The height from which a panel with code scrolls.
pub(crate) const MAX_CODE_PANEL_HEIGHT: f32 = 384.0;

/// The grounds of code: the page, and an added and a removed line on it.
fn code_grounds(theme: &UsineTheme) -> [Color; 4] {
    let c = &theme.colors;
    let changed = |tone: Color| painted(tone.alpha(0.13), c.canvas);
    let [added, removed] = [c.run_succeeded, c.run_failed].map(changed);
    [c.canvas, c.panel, added, removed]
}

pub(crate) fn syntax_theme(theme: &UsineTheme) -> SyntaxTheme {
    let c = &theme.colors;
    let grounds = code_grounds(theme);
    let quiet = |color| legible_on_all(color, &grounds, TEXT_CONTRAST);
    SyntaxTheme::from_kit(&theme.kit)
        .with(Syntax::Keyword, theme.ink(c.accent))
        .with(Syntax::String, theme.ink(c.run_succeeded))
        .with(Syntax::Number, theme.ink(c.needs_you))
        .with(Syntax::Comment, quiet(c.text_faint))
        .with(Syntax::Type, theme.ink(c.warning))
        .with(Syntax::Function, theme.ink(c.run_active))
        .with(Syntax::Property, theme.ink(c.info))
        .with(Syntax::Punctuation, quiet(c.text_muted))
        .with(Syntax::Inserted, theme.ink(c.run_succeeded))
        .with(Syntax::Deleted, theme.ink(c.run_failed))
        .with(Syntax::Parameter, c.text_secondary)
        .with(Syntax::Heading, theme.ink(c.accent))
        .with(Syntax::Link, theme.ink(c.info))
        .with(Syntax::Operator, theme.ink(c.info))
        .with(Syntax::Regex, theme.ink(c.run_failed))
        .with(Syntax::Attribute, theme.ink(c.warning))
        .with(Syntax::Variable, c.text)
}

/// The lines of `source` with their numbers and the colors of `language`, for a card that has the
/// frame.
pub(crate) fn code_view<'a>(
    source: &'a str,
    language: Option<String>,
    theme: &UsineTheme,
) -> CodeView<'a> {
    CodeView::new(source)
        .language_opt(language)
        .syntax_theme(syntax_theme(theme))
        .style(theme.kit.ty.mono)
        .line_numbers(true)
        .selectable(true)
        .plain()
}

/// Keeps the lexer state across lines and returns byte ranges local to each line.
pub(crate) fn line_spans(
    language: Option<&str>,
    lines: &[&str],
    theme: &SyntaxTheme,
) -> Vec<Vec<Span>> {
    let mut result = vec![Vec::new(); lines.len()];
    if lines.is_empty() || !language.is_some_and(known) {
        return result;
    }
    let source = lines.join("\n");
    let highlights = Highlighter::builtin().highlight(language, &source);
    let spans = theme.spans(&highlights, 0);
    let mut spans = spans.into_iter().peekable();
    let mut start = 0;
    for (line, output) in lines.iter().zip(&mut result) {
        let end = start + line.len() as u32;
        while let Some(span) = spans.peek().filter(|s| s.start < end) {
            let from = span.start.saturating_sub(start);
            let to = span.end.min(end).saturating_sub(start);
            if from < to {
                output.push(Span {
                    start: from,
                    end: to,
                    ..span.clone()
                });
            }
            if span.end > end {
                break;
            }
            spans.next();
        }
        start = end + 1;
    }
    result
}

/// Returns the spans of the leading lines that Rune colors in full. The result is shorter than
/// `lines` when a limit of Rune cuts the source.
pub(crate) fn colored_line_spans(
    language: Option<&str>,
    lines: &[&str],
    theme: &SyntaxTheme,
) -> Vec<Vec<Span>> {
    let mut result = line_spans(language, lines, theme);
    let source = lines.join("\n");
    let mut colored = source.len();
    if colored > COLORED_BYTES {
        let head = &source.as_bytes()[..COLORED_BYTES];
        colored = head.iter().rposition(|&b| b == b'\n').unwrap_or(0);
    }
    let ranges = Highlighter::builtin().highlight(language, &source);
    if ranges.len() >= COLORED_RANGES {
        colored = ranges.last().map_or(0, |(range, _)| range.end);
    }
    let mut start = 0;
    let whole = lines.iter().take_while(|line| {
        let end = start + line.len();
        start = end + 1;
        end <= colored
    });
    result.truncate(whole.count());
    result
}

pub(crate) enum HunkLine<'a> {
    Added(&'a str),
    Removed(&'a str),
    Context(&'a str),
    Boundary,
    Meta,
}

/// Highlights a diff whose two sides are in one language.
pub(crate) fn diff_spans<'a>(
    language: Option<&str>,
    lines: impl Iterator<Item = HunkLine<'a>>,
    theme: &UsineTheme,
) -> Vec<Vec<Span>> {
    diff_side_spans([language; 2], lines, theme)
}

/// Highlight each side independently, in the languages of the old and the new side. Context
/// participates in both parses but displays the new side's colors, even when a removed line opened
/// a multiline token.
pub(crate) fn diff_side_spans<'a>(
    [old_language, new_language]: [Option<&str>; 2],
    lines: impl Iterator<Item = HunkLine<'a>>,
    theme: &UsineTheme,
) -> Vec<Vec<Span>> {
    let lines: Vec<_> = lines.collect();
    let mut result = vec![Vec::new(); lines.len()];
    if ![old_language, new_language]
        .into_iter()
        .flatten()
        .any(known)
    {
        return result;
    }
    let syntax = syntax_theme(theme);
    let mut offset = 0;
    for hunk in lines.chunk_by(|_, next| !matches!(next, HunkLine::Boundary)) {
        for (old, language) in [(true, old_language), (false, new_language)] {
            let (indices, source): (Vec<_>, Vec<_>) = hunk
                .iter()
                .enumerate()
                .filter_map(|(i, line)| {
                    let text = match line {
                        HunkLine::Removed(text) if old => text,
                        HunkLine::Added(text) if !old => text,
                        HunkLine::Context(text) => text,
                        _ => return None,
                    };
                    Some((offset + i, *text))
                })
                .unzip();
            for (index, spans) in indices
                .into_iter()
                .zip(line_spans(language, &source, &syntax))
            {
                result[index] = spans;
            }
        }
        offset += hunk.len();
    }
    result
}

/// Merge overlapping styles once when the file opens, before drawing either layout.
pub(crate) fn with_word_changes(
    code: &str,
    mut spans: Vec<Span>,
    changes: &[(usize, usize)],
    background: Color,
) -> Vec<Span> {
    if changes.is_empty() {
        return spans;
    }
    for &(start, end) in changes {
        if start < end && code.get(start..end).is_some() {
            spans.push(Span::new(start, end).bg(background, 0.0));
        }
    }
    rune::text::flatten_spans(&spans)
}

/// Leave the diff marker in the row's base color.
pub(crate) fn prefixed_code(prefix: &str, code: &str, mut spans: Vec<Span>) -> El {
    for span in &mut spans {
        span.start += prefix.len() as u32;
        span.end += prefix.len() as u32;
    }
    rich(format!("{prefix}{code}"), spans)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::{contrast, first_party};

    /// Catches code that is hard to read on a page or on a changed line, such as its comments.
    #[test]
    fn code_reads_in_every_theme() {
        use Syntax::*;
        let kinds = [
            Keyword,
            String,
            Number,
            Comment,
            Type,
            Function,
            Property,
            Punctuation,
            Parameter,
            Heading,
            Link,
            Operator,
            Regex,
            Attribute,
            Variable,
        ];
        for preset in first_party() {
            let theme = UsineTheme::new(&preset);
            let syntax = syntax_theme(&theme);
            for ground in code_grounds(&theme) {
                for kind in kinds {
                    let ratio = contrast(syntax.color(kind), ground);
                    let context = format!("{} {kind:?} {ratio:.2}", preset.id());
                    assert!(ratio >= TEXT_CONTRAST, "{context}");
                }
            }
        }
    }

    #[test]
    fn rust_keyword_uses_the_code_panel_color() {
        let syntax = syntax_theme(&UsineTheme::mocha());
        let spans = line_spans(Some("rust"), &["let x = 1;"], &syntax);
        let keyword = &spans[0][0];
        assert_eq!(keyword.start, 0);
        assert!(keyword.end >= 3 && keyword.end <= 4);
        assert_eq!(keyword.color, Some(syntax.color(Syntax::Keyword)));
    }

    #[test]
    fn text_without_a_language_stays_plain() {
        let syntax = syntax_theme(&UsineTheme::mocha());
        for lang in [None, Some("text")] {
            let spans = line_spans(lang, &["let x = 1;", ""], &syntax);
            assert_eq!(spans, [vec![], vec![]]);
        }
    }

    #[test]
    fn comment_color_continues_across_lines() {
        let syntax = syntax_theme(&UsineTheme::mocha());
        let lines = ["/* start", "middle", "end */"];
        let spans = line_spans(Some("rust"), &lines, &syntax);
        for (line, spans) in lines.iter().zip(spans) {
            assert_eq!(
                spans,
                [Span::new(0, line.len()).color(syntax.color(Syntax::Comment))]
            );
        }
    }

    #[test]
    fn spans_stay_on_utf8_boundaries_after_multibyte_text() {
        let syntax = syntax_theme(&UsineTheme::mocha());
        let lines = ["// 🦀", r#"let café = "☕";"#];
        let spans = line_spans(Some("rust"), &lines, &syntax);
        assert!(
            spans[1]
                .iter()
                .any(|s| s.color == Some(syntax.color(Syntax::String)))
        );
        for (line, spans) in lines.iter().zip(spans) {
            for span in spans {
                assert!(line.get(span.start as usize..span.end as usize).is_some());
            }
        }
    }

    #[test]
    fn word_background_preserves_the_keyword_color() {
        let theme = UsineTheme::mocha();
        let syntax = syntax_theme(&theme);
        let code = "let x = 1;";
        let spans = line_spans(Some("rust"), &[code], &syntax);
        let bg = theme.colors.run_succeeded.alpha(0.26);
        let merged = with_word_changes(code, spans[0].clone(), &[(0, 5)], bg);
        assert!(merged.iter().any(|span| span.start == 0
            && span.end >= 3
            && span.color == Some(syntax.color(Syntax::Keyword))
            && span.bg == Some(bg)));
        assert!(merged.iter().all(|span| span.end <= 5 || span.bg.is_none()));
    }

    #[test]
    fn comments_do_not_leak_between_sides_or_hunks() {
        let theme = UsineTheme::mocha();
        let lines = [
            HunkLine::Removed("/*"),
            HunkLine::Added("let x = 1;"),
            HunkLine::Context("let y = 2;"),
            HunkLine::Removed("still a comment */"),
            HunkLine::Added("/*"),
            HunkLine::Boundary,
            HunkLine::Context("let z = 3;"),
        ];
        let spans = diff_spans(Some("rust"), lines.into_iter(), &theme);
        for i in [1, 2, 6] {
            assert_eq!(spans[i][0].color, Some(theme.colors.accent));
        }
        let comment = syntax_theme(&theme).color(Syntax::Comment);
        assert_eq!(spans[3][0].color, Some(comment));
        assert!(spans[5].is_empty());
    }
}
