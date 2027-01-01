//! The lines of a patch, as a tool call and a plugin show them.

use rune::{Color, El, Span, row, text};
use rune_kit::syntax::lang_for_path;
use usine_rune_core::transcript::DiffLine;

use super::code_lines::{HunkLine, diff_spans, prefixed_code};
use crate::theme::UsineTheme;

pub(crate) struct DiffLines {
    lines: Vec<DiffLine>,
    /// The colors of the code in each line.
    spans: Vec<Vec<Span>>,
}

impl DiffLines {
    /// The lines of a patch of the file `path`, which tells their language.
    pub fn in_file(lines: Vec<DiffLine>, path: Option<&str>, theme: &UsineTheme) -> Self {
        let spans = colors(&lines, path.and_then(lang_for_path), theme);
        Self { lines, spans }
    }

    /// The lines of a patch of any number of files. The headers in it tell their languages.
    pub fn in_files(lines: Vec<DiffLine>, theme: &UsineTheme) -> Self {
        let files = lines.chunk_by(|line, next| is_header(line) || !is_header(next));
        let spans = files.flat_map(|file| colors(file, language(file), theme));
        let spans = spans.collect();
        Self { lines, spans }
    }

    pub fn len(&self) -> usize {
        self.lines.len()
    }

    pub fn row(&self, at: usize, theme: &UsineTheme) -> Option<El> {
        let (line, spans) = (self.lines.get(at)?, self.spans.get(at)?);
        Some(line_row(line, spans.clone(), theme))
    }
}

/// Whether the line is above the hunks of a file, which a line such as `\ No newline at end of file`
/// isn't.
fn is_header(line: &DiffLine) -> bool {
    matches!(line, DiffLine::Meta { text } if !text.starts_with('\\'))
}

/// The language of a file, from its new path, or from its old one when the patch deletes it.
fn language(file: &[DiffLine]) -> Option<&'static str> {
    let path = |mark: &str| {
        file.iter().find_map(|line| match line {
            DiffLine::Meta { text } => {
                let path = text.strip_prefix(mark)?;
                // Git puts a path with special characters in quotes, and `diff -u` adds a time.
                let path = path.split('\t').next()?.trim_matches('"');
                (path != "/dev/null").then_some(path)
            }
            _ => None,
        })
    };
    path("+++ ")
        .or_else(|| path("--- "))
        .and_then(lang_for_path)
}

fn colors(lines: &[DiffLine], language: Option<&str>, theme: &UsineTheme) -> Vec<Vec<Span>> {
    let lines = lines.iter().map(|line| match line {
        DiffLine::Added { text, .. } => HunkLine::Added(text),
        DiffLine::Removed { text, .. } => HunkLine::Removed(text),
        DiffLine::Context { text, .. } => HunkLine::Context(text),
        DiffLine::HunkHeader { .. } => HunkLine::Boundary,
        DiffLine::Meta { .. } => HunkLine::Meta,
    });
    diff_spans(language, lines, theme)
}

fn line_row(line: &DiffLine, spans: Vec<Span>, theme: &UsineTheme) -> El {
    let (bg, gutter_txt, prefix, line_txt, ink) = match line {
        DiffLine::HunkHeader { text: t } => (
            theme.colors.info.alpha(0.10),
            String::new(),
            "",
            t,
            theme.ink(theme.colors.info),
        ),
        DiffLine::Added { new_line, text: t } => (
            theme.colors.run_succeeded.alpha(0.12),
            format!("{new_line:>4}"),
            "+",
            t,
            theme.ink(theme.colors.run_succeeded),
        ),
        DiffLine::Removed { old_line, text: t } => (
            theme.colors.run_failed.alpha(0.12),
            format!("{old_line:>4}"),
            "-",
            t,
            theme.ink(theme.colors.run_failed),
        ),
        DiffLine::Context {
            old_line: _,
            new_line,
            text: t,
        } => (
            Color::TRANSPARENT,
            format!("{new_line:>4}"),
            " ",
            t,
            theme.colors.text_secondary,
        ),
        DiffLine::Meta { text: t } => (
            theme.colors.panel.alpha(0.60),
            String::new(),
            "",
            t,
            theme.detail_ink,
        ),
    };

    let mut line_row = row()
        .w_full()
        .px(8.0)
        .py(2.0)
        .gap(8.0)
        .items_start()
        .fill(bg);
    if !gutter_txt.is_empty() {
        line_row = line_row.child(
            text(gutter_txt)
                .w(36.0)
                .font(theme.mono_sm())
                .color(theme.row_detail_ink(bg != Color::TRANSPARENT)),
        );
    }
    line_row.child(
        prefixed_code(prefix, line_txt, spans)
            .font(theme.kit.ty.mono)
            .color(ink)
            .wrap()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
    )
}

#[cfg(test)]
mod tests {
    use usine_rune_core::transcript::parse_unified_diff;

    use super::*;

    /// Catches a patch that takes the language of its first file for all, and a deleted file without
    /// colors.
    #[test]
    fn each_file_of_a_patch_has_its_own_language() {
        let patch = "diff --git a/notes.txt b/notes.txt
--- a/notes.txt
+++ b/notes.txt
@@ -1 +1 @@
-let old = 1;
+let new = 1;
\\ No newline at end of file
diff --git a/old.rs b/old.rs
--- a/old.rs
+++ /dev/null
@@ -1 +0,0 @@
-let gone = 1;";
        let lines = parse_unified_diff(patch);
        let drawn = DiffLines::in_files(lines, &UsineTheme::mocha());
        let colored = |wanted: &str| {
            let mut lines = drawn.lines.iter().zip(&drawn.spans);
            let found = lines.find(|(line, _)| {
                matches!(line, DiffLine::Added { text, .. } | DiffLine::Removed { text, .. } if text == wanted)
            });
            !found.expect("the line").1.is_empty()
        };
        assert!(!colored("let old = 1;"));
        assert!(!colored("let new = 1;"));
        assert!(colored("let gone = 1;"));
    }
}
