//! Tool call row and structured `ToolDetails` renderer with `patch_first` ordering, unified diff
//! tinting, copy buttons, and raw JSON disclosure toggle.

use chrono::DateTime;
use rune::{Align, Color, Cursor, El, Icon, Span, Tx, col, icon, rich, row, text};
use rune_kit::syntax::{Syntax, SyntaxTheme, lang_for_path};
use rune_kit::{CodeView, ControlSize, IconButton, IconButtonVariant, Markdown, ScrollBar};
use serde_json::Value;
use usine_rune_core::transcript::{
    AnsiColor, AnsiStyle, DiffLine, ToolCallEntry, ToolCategory, ToolPresentation, ToolSection,
    ToolState, parse_ansi_lines, parse_unified_diff, strip_ansi,
};

use crate::state::{AppState, DisclosureState};
use crate::theme::{UsineTheme, icons, rgb};
use crate::ui::components::{open_external_url, usine_mark_running_el};
use crate::ui::live_clock::LiveClockKind;

const MAX_DIFF_LINES: usize = 320;
const MAX_CODE_CHARS: usize = 16_000;
const MAX_CODE_PANEL_HEIGHT: f32 = 384.0;

/// Identifies which application state map owns disclosure expansion for a shared tool burst/row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DisclosureScope {
    Run,
    Conversation,
}

impl DisclosureScope {
    pub fn get(self, state: &AppState, key: &str) -> DisclosureState {
        match self {
            Self::Run => state
                .active_run
                .as_ref()
                .and_then(|rs| rs.disclosures.get(key).copied())
                .unwrap_or(DisclosureState::Closed),
            Self::Conversation => state
                .conversation_ui
                .disclosures
                .get(key)
                .copied()
                .unwrap_or(DisclosureState::Closed),
        }
    }

    pub fn toggle_open(self, state: &mut AppState, key: &str) {
        let map = match self {
            Self::Run => {
                let Some(rs) = state.active_run.as_mut() else {
                    return;
                };
                &mut rs.disclosures
            }
            Self::Conversation => &mut state.conversation_ui.disclosures,
        };
        let current = map.get(key).copied().unwrap_or(DisclosureState::Closed);
        let next = if current == DisclosureState::Closed {
            DisclosureState::Open
        } else {
            DisclosureState::Closed
        };
        map.insert(key.to_owned(), next);
    }

    pub fn toggle_raw(self, state: &mut AppState, key: &str) {
        let map = match self {
            Self::Run => {
                let Some(rs) = state.active_run.as_mut() else {
                    return;
                };
                &mut rs.disclosures
            }
            Self::Conversation => &mut state.conversation_ui.disclosures,
        };
        let current = map.get(key).copied().unwrap_or(DisclosureState::Open);
        let next = if current == DisclosureState::Raw {
            DisclosureState::Open
        } else {
            DisclosureState::Raw
        };
        map.insert(key.to_owned(), next);
    }

    pub fn selected_error(self, state: &AppState) -> Option<&str> {
        match self {
            Self::Run => state
                .active_run
                .as_ref()
                .and_then(|rs| rs.selected_error.as_deref()),
            Self::Conversation => None,
        }
    }
}

/// Returns the stroke icon and semantic color for a [`ToolCategory`].
pub fn tool_category_icon(category: ToolCategory, theme: &UsineTheme) -> (&'static Icon, Color) {
    match category {
        ToolCategory::Command => (&icons::TERMINAL, theme.colors.sapphire),
        ToolCategory::Read => (&icons::EYE, theme.colors.subtext0),
        ToolCategory::Edit => (&icons::FILE_DIFF, theme.colors.mauve),
        ToolCategory::Write => (&icons::EDIT, theme.colors.run_succeeded),
        ToolCategory::Search => (&icons::SEARCH, theme.colors.sapphire),
        ToolCategory::Agent => (&icons::LAYERS, theme.colors.mauve),
        ToolCategory::Tool => (&icons::CODE, theme.colors.subtext0),
    }
}

/// Renders a single collapsible tool call row inside a burst with a borderless calm header,
/// animated running mark + 1s ticking duration, and red alert indicator on error.
pub fn tool_row_el(
    entry: &ToolCallEntry,
    scope: DisclosureScope,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let view = entry.present();
    let disclosure = scope.get(state, &entry.key);
    let expanded = disclosure != DisclosureState::Closed;
    let is_selected_error = scope.selected_error(state) == Some(entry.key.as_str());
    let (cat_icon, cat_color) = tool_category_icon(view.category, theme);
    let duration = tool_duration_label(entry);
    let toggle_key = entry.key.clone();

    let status_el: Option<El> = match &entry.state {
        ToolState::Running => {
            let since = entry
                .start
                .as_ref()
                .map(|s| s.received_at.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(entry.received_at.as_str());
            let mut running_row = row()
                .gap(6.0)
                .center_y()
                .child(usine_mark_running_el(12.0, theme));
            if !since.is_empty() {
                let handle = state.live_clocks.bind(
                    format!("tool-elapsed-{}", entry.key),
                    since,
                    LiveClockKind::ToolElapsed,
                    state.deterministic_now_ms,
                );
                running_row = running_row.child(
                    text(LiveClockKind::ToolElapsed.placeholder())
                        .align(Align::End)
                        .font(theme.mono_sm())
                        .color(theme.colors.run_active)
                        .live_text(&handle),
                );
            }
            Some(running_row)
        }
        ToolState::Error { .. } => Some(
            row()
                .gap(4.0)
                .center_y()
                .child(icon(&icons::ALERT, 13.0).color(theme.colors.run_failed))
                .child(
                    text("Error")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed),
                ),
        ),
        ToolState::Stopped => Some(
            text("Stopped")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        ),
        // Hide the redundant green dot when completed (matching `apps/web`).
        ToolState::Finished { .. } => None,
    };

    let header = row()
        .key(format!("tool-toggle-{}", entry.key))
        .w_full()
        .px(8.0)
        .py(6.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .fill(Color::TRANSPARENT)
        .hover(theme.colors.surface0.alpha(0.45))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            scope.toggle_open(s, &toggle_key);
        })
        .child(
            row()
                .gap(7.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    icon(
                        if expanded {
                            &icons::CHEVRON_DOWN
                        } else {
                            &icons::CHEVRON_RIGHT
                        },
                        12.0,
                    )
                    .color(theme.colors.subtext0),
                )
                .child(icon(cat_icon, 13.0).color(cat_color))
                .child(
                    text(view.title.clone())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                )
                .child(
                    text(view.subject.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0)
                        .truncate()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .help(view.subject.clone()),
                ),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .children(duration.map(|d| {
                    text(d)
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                }))
                .children(status_el),
        );

    let framed = expanded || entry.state.is_error() || is_selected_error;
    let mut card = col()
        .key(format!("tool-row-{}", entry.key))
        .w_full()
        .radius(theme.kit.radius.md);

    if is_selected_error {
        card = card
            .fill(theme.colors.run_failed.alpha(0.08))
            .border(1.0, theme.colors.run_failed.alpha(0.60));
    } else if entry.state.is_error() {
        card = card
            .fill(theme.colors.run_failed.alpha(0.04))
            .border(1.0, theme.colors.run_failed.alpha(0.32));
    } else if framed {
        card = card
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle);
    }

    card = card.child(header);

    if expanded {
        card = card.child(
            col()
                .w_full()
                .px(12.0)
                .pt(8.0)
                .pb(10.0)
                .gap(10.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(tool_details_el(entry, &view, disclosure, scope, theme)),
        );
    }

    card
}

/// Renders the expanded body of a tool call or delegation (`input` & `output` sections ordered
/// with `patch_first`, plus `"Raw details"` toggle between `Open` and `Raw`).
pub fn tool_details_el(
    entry: &ToolCallEntry,
    view: &ToolPresentation,
    disclosure: DisclosureState,
    scope: DisclosureScope,
    theme: &UsineTheme,
) -> El {
    let mut stack = col()
        .key(format!("tool-details-{}", entry.key))
        .w_full()
        .gap(10.0);

    let render_input = || {
        let mut block = col().w_full().gap(8.0);
        if !view.input_sections.is_empty() {
            block = block.child(render_tool_sections(
                &view.input_sections,
                view.category,
                false,
                &entry.key,
                "in",
                theme,
            ));
        }
        if entry.start.is_none() {
            let missing_msg = match scope {
                DisclosureScope::Conversation => "No input recorded for this call.",
                DisclosureScope::Run => "Load earlier history to see this call's input.",
            };
            block = block.child(
                text(missing_msg)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap()
                    .w_full(),
            );
        }
        block
    };

    let render_output = || {
        let mut block = col().w_full().gap(8.0);
        if !view.output_sections.is_empty() {
            block = block.child(render_tool_sections(
                &view.output_sections,
                view.category,
                entry.state.is_error(),
                &entry.key,
                "out",
                theme,
            ));
        } else {
            let label = if entry.state.is_error() {
                "Error"
            } else {
                "Result"
            };
            let msg = match &entry.state {
                ToolState::Running => "Waiting for a result…",
                ToolState::Stopped => "Session ended before a result",
                ToolState::Finished { .. } | ToolState::Error { .. } => "No output recorded",
            };
            block = block.child(
                col()
                    .w_full()
                    .gap(3.0)
                    .child(
                        text(label)
                            .font(theme.kit.ty.small_medium)
                            .color(if entry.state.is_error() {
                                theme.colors.run_failed
                            } else {
                                theme.colors.subtext0
                            }),
                    )
                    .child(
                        text(msg)
                            .font(theme.kit.ty.small)
                            .color(theme.colors.overlay0),
                    ),
            );
        }
        block
    };

    if view.patch_first {
        stack = stack.child(render_output()).child(render_input());
    } else {
        stack = stack.child(render_input()).child(render_output());
    }

    // Raw details toggle (`DisclosureState::Open <-> DisclosureState::Raw`)
    let raw_open = disclosure == DisclosureState::Raw;
    let raw_key = entry.key.clone();
    let raw_toggle = row()
        .key(format!("tool-raw-toggle-{}", entry.key))
        .px(6.0)
        .py(4.0)
        .gap(5.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.surface0.alpha(0.65))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            scope.toggle_raw(s, &raw_key);
        })
        .child(
            icon(
                if raw_open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                11.0,
            )
            .color(theme.colors.subtext0),
        )
        .child(
            text("Raw")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0),
        );

    stack = stack.child(raw_toggle);

    if raw_open {
        let mut raw_panel = col()
            .key(format!("tool-raw-panel-{}", entry.key))
            .w_full()
            .gap(8.0)
            .pt(4.0)
            .child(field_row("Name", &Value::String(view.name.clone()), theme));

        if let Some(inp) = entry.input() {
            let pretty =
                serde_json::to_string_pretty(inp).unwrap_or_else(|_| "null".to_owned());
            raw_panel = raw_panel.child(code_panel_el(
                "Input payload",
                &pretty,
                "json",
                false,
                &format!("raw-in-{}", entry.key),
                theme,
            ));
        }
        if let Some(out) = entry.output() {
            let pretty =
                serde_json::to_string_pretty(out).unwrap_or_else(|_| "null".to_owned());
            raw_panel = raw_panel.child(code_panel_el(
                "Output payload",
                &pretty,
                "json",
                entry.state.is_error(),
                &format!("raw-out-{}", entry.key),
                theme,
            ));
        }
        stack = stack.child(raw_panel);
    }

    stack
}

/// Renders a list of [`ToolSection`] entries cleanly.
pub fn render_tool_sections(
    sections: &[ToolSection],
    category: ToolCategory,
    is_error: bool,
    tool_key: &str,
    scope: &str,
    theme: &UsineTheme,
) -> El {
    let mut stack = col().w_full().gap(8.0);
    for (idx, section) in sections.iter().enumerate() {
        let sec_id = format!("{tool_key}-{scope}-{idx}");
        match section {
            ToolSection::Code {
                title,
                text: body,
                language,
            } => {
                if language == "diff" {
                    stack = stack.child(diff_panel_el(title, body, &sec_id, theme));
                } else {
                    let is_terminal = language == "terminal"
                        || (language == "text"
                            && (category == ToolCategory::Command || body.contains('\x1b')));
                    let lang = if is_terminal { "terminal" } else { language.as_str() };
                    stack = stack.child(code_panel_el(title, body, lang, is_error, &sec_id, theme));
                }
            }
            ToolSection::Text { title, text: body } => {
                let md = Markdown::new(body)
                    .scroll_wide(true)
                    .selectable(true)
                    .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| {
                        open_external_url(s, url, tx);
                    })
                    .build(&theme.kit)
                    .key(format!("tool-md-{sec_id}"));
                stack = stack.child(
                    col()
                        .w_full()
                        .gap(4.0)
                        .child(
                            text(title.clone())
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        )
                        .child(col().w_full().child(md)),
                );
            }
            ToolSection::Fields { title, entries } => {
                let mut fields_col = col().w_full().gap(4.0).child(
                    text(title.clone())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext0),
                );
                for (k, v) in entries {
                    fields_col = fields_col.child(field_row(k, v, theme));
                }
                stack = stack.child(fields_col);
            }
        }
    }
    stack
}

/// Renders a unified diff patch using `parse_unified_diff` with sRGB green/red line tints.
fn diff_panel_el(title: &str, patch: &str, key_suffix: &str, theme: &UsineTheme) -> El {
    let lines = parse_unified_diff(patch);
    let copy_text = patch.to_owned();

    let header = row()
        .w_full()
        .px(10.0)
        .py(5.0)
        .gap(8.0)
        .center_y()
        .justify_between()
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
            .py(1.0)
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
            row().w_full().px(10.0).py(4.0).child(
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
        .child(col().padding(10.0).child(content_el))
        .scroll_bar(&theme.kit)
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
    theme: &UsineTheme,
) -> El {
    let is_terminal = language == "terminal";
    let copy_text = if is_terminal {
        strip_ansi(body)
    } else {
        body.to_owned()
    };
    let display_body = if body.chars().count() > MAX_CODE_CHARS {
        let prefix: String = body.chars().take(MAX_CODE_CHARS).collect();
        format!("{prefix}\n… (truncated)")
    } else {
        body.to_owned()
    };

    let glyph = if language == "bash" || is_terminal {
        &icons::TERMINAL
    } else {
        &icons::CODE
    };

    let header = row()
        .w_full()
        .px(10.0)
        .py(5.0)
        .gap(8.0)
        .center_y()
        .justify_between()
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
        render_ansi_terminal_el(&display_body, is_error, key_suffix, theme)
    } else {
        let resolved_lang = if !language.is_empty() && language != "text" {
            Some(language.to_owned())
        } else {
            lang_for_path(title).map(ToOwned::to_owned)
        };
        let mut code_view = CodeView::new(&display_body)
            .language_opt(resolved_lang.clone())
            .syntax_theme(mocha_syntax_theme(theme))
            .style(theme.kit.ty.mono)
            .line_numbers(true)
            .selectable(true)
            .plain()
            .max_height(MAX_CODE_PANEL_HEIGHT)
            .scroll_bar(true);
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
        .border(
            1.0,
            if is_error {
                theme.colors.run_failed.alpha(0.30)
            } else {
                theme.colors.border_subtle
            },
        )
        .child(header)
        .child(panel_body)
}

fn field_row(label: &str, value: &Value, theme: &UsineTheme) -> El {
    let (formatted, is_mono, is_muted) = match value {
        Value::Null => ("None".to_owned(), false, true),
        Value::Bool(b) => (if *b { "Yes" } else { "No" }.to_owned(), false, false),
        Value::Number(n) => (n.to_string(), true, false),
        Value::String(s) => (s.clone(), false, false),
        other => (
            serde_json::to_string_pretty(other).unwrap_or_default(),
            true,
            false,
        ),
    };

    row()
        .w_full()
        .gap(10.0)
        .items_start()
        .child(
            text(label.to_owned())
                .w(108.0)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        )
        .child(
            text(formatted)
                .font(if is_mono {
                    theme.mono_sm()
                } else {
                    theme.kit.ty.small
                })
                .color(if is_muted {
                    theme.colors.overlay0
                } else {
                    theme.colors.text
                })
                .wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
}

fn tool_duration_label(entry: &ToolCallEntry) -> Option<String> {
    let start_iso = entry.start.as_ref()?.received_at.as_str();
    let end_iso = entry.state.ended_at()?;
    let start = DateTime::parse_from_rfc3339(start_iso).ok()?;
    let end = DateTime::parse_from_rfc3339(end_iso).ok()?;
    let ms = end.signed_duration_since(start).num_milliseconds();
    if ms < 0 {
        return None;
    }
    if ms < 1_000 {
        Some(format!("{ms}ms"))
    } else {
        Some(format!("{:.1}s", ms as f64 / 1_000.0))
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use rune::{Cx, El, Env, Runtime, col};
    use usine_rune_core::transcript::{ToolCategory, ToolSection};

    use super::{build_ansi_rich_content, render_tool_sections};
    use crate::theme::UsineTheme;

    fn ansi_and_code_view(_: &(), _cx: &mut Cx<()>) -> El {
        let theme = UsineTheme::mocha();
        let sections = vec![
            ToolSection::Code {
                title: "Output".to_owned(),
                text: "\x1b[32mPASS\x1b[0m \x1b[1;31mFAIL\x1b[0m \x1b[38;2;137;180;250mINFO\x1b[0m\nplain line"
                    .to_owned(),
                language: "text".to_owned(),
            },
            ToolSection::Code {
                title: "src/main.rs".to_owned(),
                text: "fn main() {\n    let count = 42;\n    println!(\"{count}\");\n}".to_owned(),
                language: "rust".to_owned(),
            },
        ];
        col()
            .w(800.0)
            .h(700.0)
            .padding(12.0)
            .child(render_tool_sections(
                &sections,
                ToolCategory::Command,
                false,
                "call-ansi-test",
                "out",
                &theme,
            ))
    }

    #[test]
    fn ansi_terminal_and_syntax_highlighted_code_panels_render_cleanly() {
        let theme = UsineTheme::mocha();
        let raw = "\x1b[32mPASS\x1b[0m \x1b[1;31mFAIL\x1b[0m \x1b[38;2;137;180;250mINFO\x1b[0m\nplain line";
        let (plain, spans) = build_ansi_rich_content(raw, theme.colors.subtext1, &theme);
        assert_eq!(plain, "PASS FAIL INFO\nplain line");
        assert!(
            !plain.contains('\x1b'),
            "ANSI parser must strip all raw escape bytes"
        );
        assert_eq!(spans.len(), 3, "expected 3 styled Catppuccin Mocha ANSI spans");

        let mut rt = Runtime::new((), ansi_and_code_view, (800.0, 700.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(
            rt.find("tool-terminal-scroll-call-ansi-test-out-0")
                .is_some(),
            "ANSI terminal output must mount inside bounded scroll container"
        );
        assert!(
            rt.find("tool-code-view-call-ansi-test-out-1").is_some(),
            "non-terminal code output must mount inside syntax-highlighted CodeView"
        );

        let texts: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.text)
            .collect();
        assert!(
            texts.iter().all(|t| !t.contains('\x1b')),
            "rendered UI must contain zero raw ANSI escape sequences: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t.contains("PASS FAIL INFO")),
            "rendered ANSI panel must preserve clean terminal text: {texts:?}"
        );
    }
}
