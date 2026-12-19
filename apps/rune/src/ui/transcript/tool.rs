//! Tool call row and structured `ToolDetails` renderer with `patch_first` ordering, unified diff
//! tinting, copy buttons, and raw JSON disclosure toggle.

mod panels;

use crate::state::{AppState, DisclosureState};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{open_external_url, usine_mark_running_el};
use crate::ui::live_clock::LiveClockKind;
use chrono::DateTime;
use panels::diff_panel_el;
pub use panels::{
    build_ansi_rich_content, code_panel_el, mocha_syntax_theme, render_ansi_terminal_el,
};
use rune::{Align, Color, Cursor, El, Icon, Tx, col, icon, row, text};
use rune_kit::Markdown;
use serde_json::Value;
use usine_rune_core::transcript::{
    ToolCallEntry, ToolCategory, ToolPresentation, ToolSection, ToolState,
};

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
                .gap(6.0)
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
                .children(
                    duration.map(|d| text(d).font(theme.mono_sm()).color(theme.colors.overlay0)),
                )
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
            .border(1.0, tone_border(theme.colors.run_failed));
    } else if entry.state.is_error() {
        card = card
            .fill(theme.colors.run_failed.alpha(0.04))
            .border(1.0, tone_border(theme.colors.run_failed));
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
                .pb(8.0)
                .gap(12.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(tool_details_el(entry, &view, disclosure, scope, state)),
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
    state: &AppState,
) -> El {
    let theme = &state.theme;
    let mut stack = col()
        .key(format!("tool-details-{}", entry.key))
        .w_full()
        .gap(12.0);

    let render_input = || {
        let mut block = col().w_full().gap(8.0);
        if !view.input_sections.is_empty() {
            block = block.child(render_tool_sections(
                &view.input_sections,
                view.category,
                false,
                &entry.key,
                "in",
                scope,
                state,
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
                scope,
                state,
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
                    .gap(2.0)
                    .child(text(label).font(theme.kit.ty.small_medium).color(
                        if entry.state.is_error() {
                            theme.colors.run_failed
                        } else {
                            theme.colors.subtext0
                        },
                    ))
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
        .gap(4.0)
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
            let pretty = serde_json::to_string_pretty(inp).unwrap_or_else(|_| "null".to_owned());
            raw_panel = raw_panel.child(code_panel_el(
                "Input payload",
                &pretty,
                "json",
                false,
                &format!("raw-in-{}", entry.key),
                scope,
                state,
            ));
        }
        if let Some(out) = entry.output() {
            let pretty = serde_json::to_string_pretty(out).unwrap_or_else(|_| "null".to_owned());
            raw_panel = raw_panel.child(code_panel_el(
                "Output payload",
                &pretty,
                "json",
                entry.state.is_error(),
                &format!("raw-out-{}", entry.key),
                scope,
                state,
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
    direction: &str,
    scope: DisclosureScope,
    state: &AppState,
) -> El {
    let theme = &state.theme;
    let mut stack = col().w_full().gap(8.0);
    for (idx, section) in sections.iter().enumerate() {
        let sec_id = format!("{tool_key}-{direction}-{idx}");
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
                    let lang = if is_terminal {
                        "terminal"
                    } else {
                        language.as_str()
                    };
                    stack = stack.child(code_panel_el(
                        title, body, lang, is_error, &sec_id, scope, state,
                    ));
                }
            }
            ToolSection::Text { title, text: body } => {
                let md = Markdown::new(body)
                    .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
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
        .gap(12.0)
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
mod tests {
    use rune::{Cx, El, Env, Runtime, col};
    use usine_rune_core::transcript::{ToolCategory, ToolSection};

    use super::{DisclosureScope, build_ansi_rich_content, render_tool_sections};
    use crate::state::AppState;
    use crate::theme::UsineTheme;

    fn ansi_and_code_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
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
                DisclosureScope::Run,
                state,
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
        assert_eq!(
            spans.len(),
            3,
            "expected 3 styled Catppuccin Mocha ANSI spans"
        );

        let mut rt = Runtime::new(
            AppState::new(Default::default(), None),
            ansi_and_code_view,
            (800.0, 700.0),
            Env::new(true, 1.0),
        );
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

        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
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
