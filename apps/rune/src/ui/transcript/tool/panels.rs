use super::DisclosureScope;
use crate::state::{AppState, DisclosureState};
use crate::theme::{UsineTheme, icons, rgb, tone_border};
use crate::ui::components::inset_header_corners;
use rune::{Color, El, Span, Tx, col, icon, rich, row, text};
use rune_kit::syntax::{Syntax, SyntaxTheme, lang_for_path};
use rune_kit::{
    Button, ButtonVariant, CodeView, ControlSize, IconButton, IconButtonVariant, ScrollBar,
};
use usine_rune_core::transcript::{
    AnsiColor, AnsiStyle, DiffLine, parse_ansi_lines, parse_unified_diff, strip_ansi,
};

const MAX_DIFF_LINES: usize = 320;
const MAX_CODE_CHARS: usize = 16_000;
const MAX_CODE_PANEL_HEIGHT: f32 = 384.0;

/// Renders a unified diff patch using `parse_unified_diff` with sRGB green/red line tints.
pub(super) fn diff_panel_el(title: &str, patch: &str, key_suffix: &str, theme: &UsineTheme) -> El {
    let lines = parse_unified_diff(patch);
    let copy_text = patch.to_owned();

    let header = row()
        .w_full()
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .corners(inset_header_corners(theme.kit.radius.sm))
        .fill(theme.colors.mantle)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .gap(6.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(icon(&icons::FILE_DIFF, 12.0).color(theme.colors.mauve))
                .child(
                    text(title.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext1)
                        .truncate()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                ),
        )
        .child(
            IconButton::new(&icons::COPY)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Copy diff")
                .help("Copy diff")
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    tx.copy(copy_text.clone());
                    s.push_toast("Copied diff to clipboard", false);
                })
                .build(&theme.kit)
                .key(format!("copy-diff-{key_suffix}")),
        );

    let mut body = col().w_full().py(4.0);
    let total = lines.len();
    for line in lines.into_iter().take(MAX_DIFF_LINES) {
        let (bg, gutter_txt, prefix, line_txt, ink) = match line {
            DiffLine::HunkHeader { text: t } => (
                theme.colors.sapphire.alpha(0.10),
                String::new(),
                "",
                t,
                theme.colors.sapphire,
            ),
            DiffLine::Added { new_line, text: t } => (
                theme.colors.run_succeeded.alpha(0.12),
                format!("{new_line:>4}"),
                "+",
                t,
                theme.colors.run_succeeded,
            ),
            DiffLine::Removed { old_line, text: t } => (
                theme.colors.run_failed.alpha(0.12),
                format!("{old_line:>4}"),
                "-",
                t,
                theme.colors.run_failed,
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
                theme.colors.subtext1,
            ),
            DiffLine::Meta { text: t } => (
                theme.colors.mantle.alpha(0.60),
                String::new(),
                "",
                t,
                theme.colors.overlay0,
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
                    .color(theme.colors.overlay0),
            );
        }
        line_row = line_row.child(
            text(format!("{prefix}{line_txt}"))
                .font(theme.kit.ty.mono)
                .color(ink)
                .wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        );
        body = body.child(line_row);
    }

    if total > MAX_DIFF_LINES {
        body = body.child(
            row().w_full().px(8.0).py(4.0).child(
                text(format!("… {} more diff lines", total - MAX_DIFF_LINES))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.overlay0),
            ),
        );
    }

    col()
        .key(format!("tool-diff-{key_suffix}"))
        .w_full()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.crust)
        .border_layout()
        .border(1.0, theme.colors.border_subtle)
        .child(header)
        .child(body)
}

/// Builds a Catppuccin Mocha [`SyntaxTheme`] without `Color::mix`.
pub fn mocha_syntax_theme(theme: &UsineTheme) -> SyntaxTheme {
    let c = &theme.colors;
    SyntaxTheme::from_kit(&theme.kit)
        .with(Syntax::Keyword, c.mauve)
        .with(Syntax::String, c.run_succeeded)
        .with(Syntax::Number, c.needs_you)
        .with(Syntax::Comment, c.overlay0)
        .with(Syntax::Type, c.warning)
        .with(Syntax::Function, c.run_active)
        .with(Syntax::Property, c.sapphire)
        .with(Syntax::Punctuation, c.subtext0)
        .with(Syntax::Inserted, c.run_succeeded)
        .with(Syntax::Deleted, c.run_failed)
        .with(Syntax::Parameter, c.subtext1)
        .with(Syntax::Heading, c.mauve)
        .with(Syntax::Link, c.sapphire)
        .with(Syntax::Operator, c.sapphire)
        .with(Syntax::Regex, c.run_failed)
        .with(Syntax::Attribute, c.warning)
        .with(Syntax::Variable, c.text)
}

/// Maps an [`AnsiColor`] onto the Catppuccin Mocha terminal palette.
fn mocha_ansi_color(fg: AnsiColor, default_ink: Color, theme: &UsineTheme) -> Color {
    let c = &theme.colors;
    match fg {
        AnsiColor::Default => default_ink,
        AnsiColor::Black => c.surface1,
        AnsiColor::Red | AnsiColor::BrightRed => c.run_failed,
        AnsiColor::Green | AnsiColor::BrightGreen => c.run_succeeded,
        AnsiColor::Yellow | AnsiColor::BrightYellow => c.warning,
        AnsiColor::Blue | AnsiColor::BrightBlue => c.run_active,
        AnsiColor::Magenta | AnsiColor::BrightMagenta => c.mauve,
        AnsiColor::Cyan | AnsiColor::BrightCyan => c.sapphire,
        AnsiColor::White => c.subtext1,
        AnsiColor::BrightBlack => c.overlay0,
        AnsiColor::BrightWhite => c.text,
        AnsiColor::Rgb(r, g, b) => rgb(r, g, b),
    }
}

/// Converts ANSI terminal output into `(plain_text, spans)` using Catppuccin Mocha colors.
pub fn build_ansi_rich_content(
    body: &str,
    default_ink: Color,
    theme: &UsineTheme,
) -> (String, Vec<Span>) {
    let lines = parse_ansi_lines(body);
    let mut plain = String::with_capacity(body.len());
    let mut spans: Vec<Span> = Vec::new();

    for (line_idx, line) in lines.iter().enumerate() {
        if line_idx > 0 {
            plain.push('\n');
        }
        for run in &line.spans {
            if run.text.is_empty() {
                continue;
            }
            let start = plain.len();
            plain.push_str(&run.text);
            let end = plain.len();
            let AnsiStyle {
                fg,
                bold,
                dim,
                italic,
                underline,
            } = run.style;
            if fg == AnsiColor::Default && !bold && !dim && !italic && !underline {
                continue;
            }
            let mut color = mocha_ansi_color(fg, default_ink, theme);
            if dim {
                color = color.alpha(0.62);
            }
            let mut span = Span::new(start, end).color(color);
            if bold {
                span = span.bold();
            }
            if italic {
                span = span.italic();
            }
            if underline {
                span = span.underline(color);
            }
            spans.push(span);
        }
    }

    (plain, spans)
}

/// Renders a bounded-height (`max_h = 384px`) ANSI-styled terminal output panel with native
/// selection and two-axis scrolling.
pub fn render_ansi_terminal_el(
    body: &str,
    is_error: bool,
    key_suffix: &str,
    theme: &UsineTheme,
) -> El {
    let default_ink = if is_error {
        theme.colors.run_failed
    } else {
        theme.colors.subtext1
    };
    let (plain, spans) = build_ansi_rich_content(body, default_ink, theme);
    let content_el = if spans.is_empty() {
        text(plain)
            .font(theme.kit.ty.mono)
            .color(default_ink)
            .selectable(true)
            .nowrap()
    } else {
        rich(plain, spans)
            .font(theme.kit.ty.mono)
            .color(default_ink)
            .selectable(true)
            .nowrap()
    };

    col()
        .key(format!("tool-terminal-scroll-{key_suffix}"))
        .w_full()
        .max_h(MAX_CODE_PANEL_HEIGHT)
        .scroll_xy()
        .child(col().padding(8.0).child(content_el))
        .scroll_bar_styled(theme.scroll_bar())
}

/// Renders a code, command, terminal output, or JSON panel with a copy action, bounded 384px
/// viewport, Catppuccin Mocha ANSI styling for terminal output, and syntax-highlighted `CodeView`
/// for structured code panels.
pub fn code_panel_el(
    title: &str,
    body: &str,
    language: &str,
    is_error: bool,
    key_suffix: &str,
    scope: DisclosureScope,
    state: &AppState,
) -> El {
    let theme = &state.theme;
    let is_terminal = language == "terminal";
    let copy_text = if is_terminal {
        strip_ansi(body)
    } else {
        body.to_owned()
    };
    let mut display_body = body;
    let mut show_all = None;
    if let Some((end, _)) = body.char_indices().nth(MAX_CODE_CHARS) {
        let key = format!("full:{key_suffix}");
        if scope.get(state, &key) == DisclosureState::Closed {
            display_body = &body[..end];
            let kb = body.len().div_ceil(1024);
            show_all = Some(
                Button::new(format!("Show all ({kb} KB)"))
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| scope.toggle_open(s, &key))
                    .build(&theme.kit)
                    .key(format!("tool-show-all-{key_suffix}")),
            );
        }
    }

    let glyph = if language == "bash" || is_terminal {
        &icons::TERMINAL
    } else {
        &icons::CODE
    };

    let header = row()
        .w_full()
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .corners(inset_header_corners(theme.kit.radius.sm))
        .fill(theme.colors.mantle)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .gap(6.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(icon(glyph, 12.0).color(theme.colors.subtext0))
                .child(
                    text(title.to_owned())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext0)
                        .truncate()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                ),
        )
        .children(show_all)
        .child(
            IconButton::new(&icons::COPY)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Copy")
                .help("Copy")
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    tx.copy(copy_text.clone());
                    s.push_toast("Copied to clipboard", false);
                })
                .build(&theme.kit)
                .key(format!("copy-code-{key_suffix}")),
        );

    let panel_body = if is_terminal {
        render_ansi_terminal_el(display_body, is_error, key_suffix, theme)
    } else {
        let resolved_lang = if !language.is_empty() && language != "text" {
            Some(language.to_owned())
        } else {
            lang_for_path(title).map(ToOwned::to_owned)
        };
        let mut code_view = CodeView::new(display_body)
            .language_opt(resolved_lang.clone())
            .syntax_theme(mocha_syntax_theme(theme))
            .style(theme.kit.ty.mono)
            .line_numbers(true)
            .selectable(true)
            .plain()
            .max_height(MAX_CODE_PANEL_HEIGHT)
            .scroll_bar_styled(theme.scroll_bar());
        if is_error && resolved_lang.is_none() && !display_body.is_empty() {
            code_view = code_view.spans(vec![
                Span::new(0, display_body.len()).color(theme.colors.run_failed),
            ]);
        }
        code_view
            .build(&theme.kit)
            .key(format!("tool-code-view-{key_suffix}"))
    };

    col()
        .key(format!("tool-code-{key_suffix}"))
        .w_full()
        .radius(theme.kit.radius.sm)
        .clip_rounded(theme.kit.radius.sm)
        .fill(theme.colors.crust)
        .border_layout()
        .border(
            1.0,
            if is_error {
                tone_border(theme.colors.run_failed)
            } else {
                theme.colors.border_subtle
            },
        )
        .child(header)
        .child(panel_body)
}
