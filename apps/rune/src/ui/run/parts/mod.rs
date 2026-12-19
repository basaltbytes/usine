//! Shared Run UI parts (`RunVerdict`, `RunWho`, `Duration`, `UsageFact`, `ContextualActions`,
//! `EditAndRetry`, `ResultMessage`, `RunSummary`, `EventDocument`) reused by both `RunDrawer`
//! and `RunDetail`.

mod actions;
mod edit_form;
mod heading;
mod result;
mod state_line;
mod summary;
mod trigger;
mod usage;

use rune::{Align, El, icon, row, text};
use usine_rune_core::api::types::{CostView, loop_short_name};
use usine_rune_core::references::ReferenceScope;

use crate::state::{AppState, RunDrawerTab, RunEditFormState, format_cost};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::markdown::{plain_markdown_el, usine_markdown_el};

pub use actions::{ActionPlan, PlannedAction, action_plan, contextual_actions_el};
pub use edit_form::{edit_and_retry_el, edit_applies};
pub use heading::{
    EventItemSnapshot, ResolvedTaskHeading, decode_event_item, duration_fact_el,
    personal_token_badge_el, personal_token_warning_el, resolve_run_task_heading,
    run_issues_strip_el, run_item_ref_el, run_verdict_el, run_verdict_with_font, run_who_el,
    verdict_for_run,
};
pub use result::{out_of_memory_el, result_message_el, salvage_line_el};
pub use state_line::{run_state_line_el, wait_line};
pub use summary::run_summary_el;
pub(crate) use summary::{latest_run_message_el, provider_retry_banner_el};
pub use trigger::{
    approval_line_el, event_document_el, event_document_for_target, run_again_line_el,
};
pub use usage::{usage_breakdown_el, usage_fact_el};

pub(super) const RUN_AGAIN_BLOCKED_NOTE: &str =
    "No run opened: cycle budget used up. Reset it in Needs attention";

/// Identifies whether a shared Run part is rendered inside the floating `RunDrawer` or on the
/// full-page `RunDetail` screen so mutations target the matching state struct.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunTarget {
    Drawer,
    Page,
}

impl RunTarget {
    pub fn key_prefix(self) -> &'static str {
        match self {
            Self::Drawer => "run-drawer",
            Self::Page => "run-page",
        }
    }

    pub fn editing(self, state: &AppState) -> Option<&RunEditFormState> {
        match self {
            Self::Drawer => state.run_drawer.as_ref().and_then(|d| d.editing.as_ref()),
            Self::Page => state.active_run.as_ref().and_then(|r| r.editing.as_ref()),
        }
    }

    pub fn confirm_cancel(self, state: &AppState) -> bool {
        match self {
            Self::Drawer => state.run_drawer.as_ref().is_some_and(|d| d.confirm_cancel),
            Self::Page => state.active_run.as_ref().is_some_and(|r| r.confirm_cancel),
        }
    }

    pub fn usage_open(self, state: &AppState) -> bool {
        match self {
            Self::Drawer => state.run_drawer.as_ref().is_some_and(|d| d.usage_open),
            Self::Page => state.active_run.as_ref().is_some_and(|r| r.usage_open),
        }
    }

    pub fn actions_more_open(self, state: &AppState) -> bool {
        match self {
            Self::Drawer => state
                .run_drawer
                .as_ref()
                .is_some_and(|d| d.actions_more_open),
            Self::Page => state
                .active_run
                .as_ref()
                .is_some_and(|r| r.actions_more_open),
        }
    }

    pub fn pending_action(self, state: &AppState) -> Option<&str> {
        match self {
            Self::Drawer => state
                .run_drawer
                .as_ref()
                .and_then(|d| d.pending_action.as_deref()),
            Self::Page => state
                .active_run
                .as_ref()
                .and_then(|r| r.pending_action.as_deref()),
        }
    }

    pub fn action_error(self, state: &AppState) -> Option<&str> {
        match self {
            Self::Drawer => state
                .run_drawer
                .as_ref()
                .and_then(|d| d.action_error.as_deref()),
            Self::Page => state
                .active_run
                .as_ref()
                .and_then(|r| r.action_error.as_deref()),
        }
    }

    pub fn cycle_blocked(self, state: &AppState) -> bool {
        match self {
            Self::Drawer => state.run_drawer.as_ref().is_some_and(|d| d.cycle_blocked),
            Self::Page => state.active_run.as_ref().is_some_and(|r| r.cycle_blocked),
        }
    }

    pub fn set_editing(self, state: &mut AppState, form: Option<RunEditFormState>) {
        match self {
            Self::Drawer => {
                if let Some(d) = state.run_drawer.as_mut() {
                    if form.is_some() {
                        d.tab = RunDrawerTab::Result;
                        d.actions_more_open = false;
                        d.confirm_cancel = false;
                    }
                    d.editing = form;
                }
            }
            Self::Page => {
                if let Some(r) = state.active_run.as_mut() {
                    if form.is_some() {
                        r.actions_more_open = false;
                        r.confirm_cancel = false;
                    }
                    r.editing = form;
                }
            }
        }
    }

    pub fn edit_form_mut(self, state: &mut AppState) -> Option<&mut RunEditFormState> {
        match self {
            Self::Drawer => state.run_drawer.as_mut().and_then(|d| d.editing.as_mut()),
            Self::Page => state.active_run.as_mut().and_then(|r| r.editing.as_mut()),
        }
    }

    pub fn set_confirm_cancel(self, state: &mut AppState, confirm: bool) {
        match self {
            Self::Drawer => {
                if let Some(d) = state.run_drawer.as_mut() {
                    d.confirm_cancel = confirm;
                    if confirm {
                        d.actions_more_open = false;
                    }
                }
            }
            Self::Page => {
                if let Some(r) = state.active_run.as_mut() {
                    r.confirm_cancel = confirm;
                    if confirm {
                        r.actions_more_open = false;
                    }
                }
            }
        }
    }

    pub fn set_usage_open(self, state: &mut AppState, open: bool) {
        match self {
            Self::Drawer => {
                if let Some(d) = state.run_drawer.as_mut() {
                    d.usage_open = open;
                }
            }
            Self::Page => {
                if let Some(r) = state.active_run.as_mut() {
                    r.usage_open = open;
                }
            }
        }
    }

    pub fn toggle_usage_open(self, state: &mut AppState) {
        let next = !self.usage_open(state);
        self.set_usage_open(state, next);
    }

    pub fn set_actions_more_open(self, state: &mut AppState, open: bool) {
        match self {
            Self::Drawer => {
                if let Some(d) = state.run_drawer.as_mut() {
                    d.actions_more_open = open;
                }
            }
            Self::Page => {
                if let Some(r) = state.active_run.as_mut() {
                    r.actions_more_open = open;
                }
            }
        }
    }

    pub fn toggle_actions_more_open(self, state: &mut AppState) {
        let next = !self.actions_more_open(state);
        self.set_actions_more_open(state, next);
    }

    pub fn begin_action(self, state: &mut AppState, progress_label: &'static str) {
        match self {
            Self::Drawer => {
                if let Some(d) = state.run_drawer.as_mut() {
                    d.pending_action = Some(progress_label.to_owned());
                    d.action_error = None;
                    d.cycle_blocked = false;
                    d.actions_more_open = false;
                }
            }
            Self::Page => {
                if let Some(r) = state.active_run.as_mut() {
                    r.pending_action = Some(progress_label.to_owned());
                    r.action_error = None;
                    r.cycle_blocked = false;
                    r.actions_more_open = false;
                }
            }
        }
    }

    pub fn clear_cycle_blocked(self, state: &mut AppState) {
        match self {
            Self::Drawer => {
                if let Some(d) = state.run_drawer.as_mut() {
                    d.cycle_blocked = false;
                    d.action_error = None;
                }
            }
            Self::Page => {
                if let Some(r) = state.active_run.as_mut() {
                    r.cycle_blocked = false;
                    r.action_error = None;
                }
            }
        }
    }

    pub fn raw_trigger_open(self, state: &AppState) -> bool {
        match self {
            Self::Drawer => state
                .run_drawer
                .as_ref()
                .is_some_and(|d| d.raw_trigger_open),
            Self::Page => state
                .active_run
                .as_ref()
                .is_some_and(|r| r.raw_trigger_open),
        }
    }

    pub fn toggle_raw_trigger_open(self, state: &mut AppState) {
        match self {
            Self::Drawer => {
                if let Some(d) = state.run_drawer.as_mut() {
                    d.raw_trigger_open = !d.raw_trigger_open;
                }
            }
            Self::Page => {
                if let Some(r) = state.active_run.as_mut() {
                    r.raw_trigger_open = !r.raw_trigger_open;
                }
            }
        }
    }
}

/// Renders Markdown prose with Catppuccin Mocha fenced code frames (language header, Copy
/// button, and horizontal scrolling via `scroll_wide(true)`).
pub fn markdown_with_code_frames(
    body: &str,
    key: impl Into<String>,
    streaming: bool,
    theme: &UsineTheme,
) -> El {
    let key_str = key.into();
    plain_markdown_el(body, &key_str, streaming, false, theme)
}

/// Renders Markdown prose with copyable code frames and inline reference chips scoped to `repository`.
pub fn run_markdown_el(
    body: &str,
    repository: &str,
    state: &AppState,
    key: &str,
    streaming: bool,
    theme: &UsineTheme,
) -> El {
    let project = state.project_for_repository(repository);
    let scope = ReferenceScope {
        project: project.as_deref(),
        repository: (!repository.is_empty()).then_some(repository),
        sources: &[],
    };
    usine_markdown_el(body, scope, state, key, streaming, false, theme)
}

/// Safely slices at most `max_chars` Unicode scalar values from `s`.
pub fn short_prefix(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

/// Formats an integer with ASCII comma thousands separators (e.g. `42,800`).
pub fn format_commas(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (idx, ch) in digits.chars().rev().enumerate() {
        if idx > 0 && idx % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out.chars().rev().collect()
}

/// Resolves the operator-facing label for `harness_id` from server-supplied capabilities.
pub fn harness_label_for<'a>(state: &'a AppState, harness_id: &'a str) -> &'a str {
    state
        .capabilities
        .harness(harness_id)
        .map(|h| h.label.as_str())
        .filter(|label| !label.is_empty())
        .unwrap_or(harness_id)
}

/// Renders an inline danger message banner.
pub fn inline_error_el(message: &str, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .px(10.0)
        .py(8.0)
        .gap(8.0)
        .items_start()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.run_failed.alpha(0.12))
        .border(1.0, tone_border(theme.colors.run_failed))
        .child(icon(&icons::ALERT, 13.0).color(theme.colors.run_failed))
        .child(
            text(message.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
}

/// Renders a right-aligned tabular USD cost cell with optional `"at least"` and `"estimate"` labels.
pub(crate) fn cost_cell_el(cost: Option<&CostView>, at_least: bool, theme: &UsineTheme) -> El {
    let width = if at_least { 148.0 } else { 116.0 };
    let mut cell = row()
        .w(width)
        .shrink_by(0.0)
        .justify_end()
        .gap(4.0)
        .center_y();
    if let Some(c) = cost {
        if at_least {
            cell = cell.child(
                text("at least")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }
        cell = cell.child(
            text(format_cost(c.usd, false))
                .align(Align::End)
                .font(theme.mono_sm())
                .color(theme.colors.text),
        );
        if c.estimate {
            cell = cell.child(
                text("estimate")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }
    }
    cell
}

/// Re-export for convenient access to loop short names in `run::drawer` and `run::detail`.
pub fn short_loop_name(loop_name: &str) -> &str {
    loop_short_name(loop_name)
}
