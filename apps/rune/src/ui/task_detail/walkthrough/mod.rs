//! Native GPU `@balade/viewer` (v0.22.0) walkthrough viewer for `TaskDetail`.

pub mod blocks;
pub mod code;
mod controls;
pub mod diagram;
pub mod files;
pub mod inline;
pub mod mermaid;
pub mod nav;
pub mod section;
mod strings;

#[cfg(test)]
mod tests;

use crate::state::{AppState, TaskState, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::Callout;
use crate::ui::components::{
    compact_empty_state, keep_scroll, loading_skeleton_panel, standard_card,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::task_detail::outputs;
use controls::{reset_banner_view, stale_banner_view};
use rune::{Color, El, Icon, ScrollSpec, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, ScrollBar};
use usine_rune_core::api::types::{TaskOutputView, TaskView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::walkthrough::{
    FileStatus, WalkthroughLang, WalkthroughPayload, WalkthroughReviewState, empty_review_state,
    live_head_distance, toggle_file_mark, toggle_section_mark,
};

pub use controls::{diff_size_el, error_card_view, picker_el};
pub use strings::WalkthroughStrings;

/// Shared rendering context threaded across all walkthrough subviews.
pub struct WalkthroughCtx<'a> {
    pub project_id: &'a str,
    pub repository: &'a str,
    pub run_id: &'a str,
    pub output_name: &'a str,
    pub payload: &'a WalkthroughPayload,
    pub state: &'a AppState,
    pub task_state: &'a TaskState,
    pub review: &'a WalkthroughReviewState,
    pub review_ready: bool,
    pub persist_failed: bool,
    pub strings: WalkthroughStrings,
    pub theme: &'a UsineTheme,
}

impl WalkthroughCtx<'_> {
    /// Names a scrolling area, and keeps its position with the tab. Goes before a scroll bar.
    /// `name` can hold the path of a file.
    fn keep_scroll(&self, area: El, name: &str) -> El {
        let key = sanitize_key_segment(name);
        keep_scroll(area.key(key.clone()), &key, self.state)
    }
}

/// Maps an Octicon icon name from `@balade/core` to our minimalist 16px stroke icon set.
pub fn walkthrough_icon(name: Option<&str>) -> &'static Icon {
    match name.map(str::to_ascii_lowercase).as_deref() {
        Some("book" | "repo" | "overview" | "file-text" | "note") => &icons::BOOK,
        Some("file-diff" | "diff" | "file-code") => &icons::FILE_DIFF,
        Some("code" | "code-square" | "brackets") => &icons::CODE,
        Some("git-commit" | "commit") => &icons::GIT_COMMIT,
        Some("git-branch" | "branch" | "workflow" | "git-fork") => &icons::GIT_BRANCH,
        Some("git-pull-request" | "pull-request" | "pr") => &icons::PULL_REQUEST,
        Some("check" | "check-circle" | "verified" | "beaker" | "test") => &icons::GREEN_CHECK,
        Some("terminal" | "command") => &icons::TERMINAL,
        Some("shield" | "shield-check" | "lock" | "key") => &icons::SHIELD,
        Some("alert" | "warning" | "bug" | "stop") => &icons::ALERT,
        Some("eye" | "preview") => &icons::EYE,
        Some("tag" | "label") => &icons::TAG,
        Some("clock" | "history") => &icons::CLOCK,
        Some("sparkles" | "star" | "light-bulb" | "zap") => &icons::SPARKLES,
        Some("folder" | "file-directory") => &icons::FOLDER,
        Some("search" | "telescope") => &icons::SEARCH,
        Some("pencil" | "edit") => &icons::EDIT,
        Some("link" | "link-external") => &icons::LINK,
        Some("issue-opened" | "info") => &icons::INFO,
        Some("list-unordered" | "checklist" | "tasklist") => &icons::TASKS,
        Some("table" | "columns" | "layout") => &icons::BOARD,
        _ => &icons::LAYERS,
    }
}

/// Maps a [`FileStatus`] to its themed semantic color.
pub fn file_status_tone(status: FileStatus, theme: &UsineTheme) -> Color {
    match status {
        FileStatus::A => theme.colors.run_succeeded,
        FileStatus::M => theme.colors.warning,
        FileStatus::D => theme.colors.run_failed,
        FileStatus::R => theme.colors.accent,
    }
}

/// Escapes `~` and `/` in a section ID so Rune never interprets `/` as a hierarchical key path.
pub fn sanitize_section_key(section_id: &str) -> String {
    section_id.replace('~', "~7E").replace('/', "~2F")
}

/// Stable DOM key for a rendered walkthrough section (for `scroll_into_view_in`).
pub fn section_dom_key(section_id: &str) -> String {
    format!("walkthrough-section-{}", sanitize_section_key(section_id))
}

/// Sets the active walkthrough section, reveals it if currently hidden by `hide_reviewed`, and
/// scrolls it into view inside `walkthrough-sections-scroll`.
pub fn jump_to_section(state: &mut AppState, section_id: String, tx: &mut Tx) {
    if let Some(active) = state.active_task.as_mut() {
        active.walkthrough.active_section = Some(section_id.clone());
        if active.walkthrough.hide_reviewed {
            active
                .walkthrough
                .revealed_sections
                .insert(section_id.clone());
        }
    }
    tx.scroll_into_view_in("walkthrough-sections-scroll", section_dom_key(&section_id));
}

/// Toggles the review mark for `section_id` and dispatches `AppCommand::SaveWalkthroughReview`.
pub fn toggle_section_reviewed(
    state: &mut AppState,
    run_id: String,
    output_name: String,
    section_id: String,
) {
    let key = (run_id.clone(), output_name.clone());
    let (seq, next_state) = {
        let Some(active) = state.active_task.as_mut() else {
            return;
        };
        let Some(Ok(payload)) = active
            .outputs_cache
            .get(&key)
            .and_then(|c| c.decoded_walkthrough.as_ref())
        else {
            return;
        };
        let review = active.walkthrough.reviews.entry(key.clone()).or_default();
        if !review.ready {
            return;
        }
        let current = review
            .state
            .clone()
            .unwrap_or_else(|| empty_review_state(payload));
        let now = chrono::Utc::now().to_rfc3339();
        let updated = toggle_section_mark(payload, &current, &section_id, &now);
        review.state = Some(updated.clone());
        let seq = active.walkthrough.next_review_save_seq(&key);
        (seq, updated)
    };
    state.send(AppCommand::SaveWalkthroughReview {
        run_id,
        name: output_name,
        seq,
        state: next_state,
    });
}

/// Toggles the viewed mark for `(section_id, path)` and dispatches `AppCommand::SaveWalkthroughReview`.
pub fn toggle_file_reviewed(
    state: &mut AppState,
    run_id: String,
    output_name: String,
    section_id: String,
    path: String,
) {
    let key = (run_id.clone(), output_name.clone());
    let (seq, next_state) = {
        let Some(active) = state.active_task.as_mut() else {
            return;
        };
        let Some(Ok(payload)) = active
            .outputs_cache
            .get(&key)
            .and_then(|c| c.decoded_walkthrough.as_ref())
        else {
            return;
        };
        let review = active.walkthrough.reviews.entry(key.clone()).or_default();
        if !review.ready {
            return;
        }
        let current = review
            .state
            .clone()
            .unwrap_or_else(|| empty_review_state(payload));
        let now = chrono::Utc::now().to_rfc3339();
        let updated = toggle_file_mark(payload, &current, &section_id, &path, &now);
        review.state = Some(updated.clone());
        let seq = active.walkthrough.next_review_save_seq(&key);
        (seq, updated)
    };
    state.send(AppCommand::SaveWalkthroughReview {
        run_id,
        name: output_name,
        seq,
        state: next_state,
    });
}

fn single_column_walkthrough(state: &AppState, content: El, theme: &UsineTheme) -> El {
    let scroll = keep_scroll(
        col()
            .key("walkthrough-sections-scroll")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(content.w_full().px(24.0).pt(16.0).pb(24.0).gap(16.0)),
        "walkthrough-sections-scroll",
        state,
    )
    .scroll_bar_styled(theme.scroll_bar());

    col()
        .key("task-walkthrough-tab")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(scroll)
}

/// Renders the complete `Walkthrough` tab body.
pub fn view(
    state: &AppState,
    project_id: &str,
    task: &TaskView,
    task_state: &TaskState,
    walkthroughs: &[&TaskOutputView],
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let Some(selected) = outputs::selected_walkthrough(walkthroughs, task_state) else {
        return single_column_walkthrough(
            state,
            col().child(compact_empty_state("No walkthrough available.", theme)),
            theme,
        );
    };

    let wt_key = (selected.run_id.clone(), selected.name.clone());
    let cache = task_state.outputs_cache.get(&wt_key);

    let pr_head = selected
        .pull_request
        .and_then(|pr_num| {
            task.items
                .iter()
                .find(|i| i.is_pull_request() && i.number == pr_num)
        })
        .or_else(|| task.items.iter().find(|i| i.is_pull_request()))
        .and_then(|i| i.pull_request.as_ref())
        .map(|m| m.head.as_str());

    // Pruned notice.
    if selected.pruned_at.is_some() || cache.is_some_and(|c| c.pruned) {
        let desc = selected
            .pruned_at
            .as_deref()
            .map(|ts| {
                format!(
                    "Output retention removed its content on {}, after its issue or pull request closed.",
                    full_time_label(ts)
                )
            })
            .unwrap_or_else(|| "Output retention removed this walkthrough's content.".to_owned());
        return single_column_walkthrough(
            state,
            col().child(
                Callout::info()
                    .title("This walkthrough was removed")
                    .description(desc)
                    .build(&theme.kit)
                    .key("task-walkthrough-pruned"),
            ),
            theme,
        );
    }

    let default_strings = WalkthroughStrings::for_lang(WalkthroughLang::En);

    match cache {
        Some(c) if c.loading => {
            let mut inner = col();
            if let Some(banner) = stale_banner_view(selected, pr_head, 0, default_strings, theme) {
                inner = inner.child(banner);
            }
            single_column_walkthrough(
                state,
                inner.child(loading_skeleton_panel("Loading walkthrough…", 4, theme)),
                theme,
            )
        }
        Some(c) if c.error.is_some() => {
            let err = c.error.clone().unwrap_or_default();
            let rid = selected.run_id.clone();
            let name = selected.name.clone();
            let retry = Button::new("Retry")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    outputs::dispatch_walkthrough_load(s, rid.clone(), name.clone(), true);
                })
                .build(&theme.kit)
                .key("task-walkthrough-retry");
            let mut inner = col();
            if let Some(banner) = stale_banner_view(selected, pr_head, 0, default_strings, theme) {
                inner = inner.child(banner);
            }
            single_column_walkthrough(
                state,
                inner.child(
                    Callout::danger()
                        .title("Could not load the walkthrough")
                        .description(err)
                        .action(retry)
                        .build(&theme.kit)
                        .key("task-walkthrough-error"),
                ),
                theme,
            )
        }
        Some(c) => match &c.decoded_walkthrough {
            Some(Ok(payload)) => {
                let review_cache = task_state.walkthrough.reviews.get(&wt_key);
                let review_ready = review_cache.is_some_and(|r| r.ready);
                let persist_failed = review_cache.is_some_and(|r| r.persist_failed);
                let fallback_review = empty_review_state(payload);
                let review = review_cache
                    .and_then(|r| r.state.as_ref())
                    .unwrap_or(&fallback_review);
                let strings = WalkthroughStrings::for_lang(payload.lang);
                let live_distance =
                    live_head_distance(pr_head, payload).unwrap_or(payload.head_distance);

                let ctx = WalkthroughCtx {
                    project_id,
                    repository: &task.repository,
                    run_id: &selected.run_id,
                    output_name: &selected.name,
                    payload,
                    state,
                    task_state,
                    review,
                    review_ready,
                    persist_failed,
                    strings,
                    theme,
                };

                let mut left_inner = col().w_full().pt(16.0).pb(24.0).gap(16.0);

                if let Some(banner) =
                    stale_banner_view(selected, pr_head, live_distance, strings, theme)
                {
                    left_inner = left_inner.child(banner);
                }

                if let Some(rc) = review_cache
                    && !rc.reset_dismissed
                    && (!rc.reset_sections.is_empty() || !rc.reset_files.is_empty())
                {
                    left_inner = left_inner.child(reset_banner_view(
                        selected.run_id.clone(),
                        selected.name.clone(),
                        &rc.reset_sections,
                        &rc.reset_files,
                        strings,
                        theme,
                    ));
                }

                for (e_idx, err_card) in payload
                    .errors
                    .iter()
                    .filter(|e| e.section_id.is_none())
                    .enumerate()
                {
                    left_inner = left_inner.child(error_card_view(
                        err_card,
                        format!("walkthrough-top-error-{e_idx}"),
                        strings,
                        theme,
                    ));
                }

                left_inner = left_inner.child(section::sections_rail_view(&ctx));

                let left_scroll = keep_scroll(
                    col()
                        .key("walkthrough-sections-scroll")
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .h_full()
                        .min_h(0.0)
                        .scroll(ScrollSpec {
                            stick_bottom: false,
                        })
                        .child(left_inner),
                    "walkthrough-sections-scroll",
                    state,
                )
                .scroll_bar_styled(theme.scroll_bar());

                let right_scroll = keep_scroll(
                    col()
                        .key("walkthrough-nav-scroll")
                        .w(268.0)
                        .h_full()
                        .min_h(0.0)
                        .scroll(ScrollSpec {
                            stick_bottom: false,
                        })
                        .child(
                            col()
                                .key("walkthrough-nav-rail")
                                .w_full()
                                .pt(16.0)
                                .pb(24.0)
                                .child(nav::walkthrough_nav_view(&ctx)),
                        ),
                    "walkthrough-nav-scroll",
                    state,
                )
                .scroll_bar_styled(theme.scroll_bar());

                col()
                    .key("task-walkthrough-tab")
                    .w_full()
                    .grow(1.0)
                    .shrink()
                    .min_h(0.0)
                    .child(
                        row()
                            .key("task-walkthrough-content")
                            .w_full()
                            .grow(1.0)
                            .shrink()
                            .min_h(0.0)
                            .px(24.0)
                            .gap(24.0)
                            .items_stretch()
                            .child(left_scroll)
                            .child(right_scroll),
                    )
            }
            Some(Err(decode_err)) => {
                let (title, body) = WalkthroughStrings::decode_error_copy(decode_err);
                let mut inner = col();
                if let Some(banner) = stale_banner_view(
                    selected,
                    pr_head,
                    0,
                    WalkthroughStrings::for_lang(decode_err.lang()),
                    theme,
                ) {
                    inner = inner.child(banner);
                }
                single_column_walkthrough(
                    state,
                    inner.child(
                        Callout::danger()
                            .title(title)
                            .description(body)
                            .build(&theme.kit)
                            .key("task-walkthrough-decode-error"),
                    ),
                    theme,
                )
            }
            None => {
                let mut inner = col();
                if let Some(banner) =
                    stale_banner_view(selected, pr_head, 0, default_strings, theme)
                {
                    inner = inner.child(banner);
                }
                single_column_walkthrough(
                    state,
                    inner.child(
                        Callout::danger()
                            .title("Unreadable walkthrough")
                            .description("The walkthrough output could not be decoded.")
                            .build(&theme.kit)
                            .key("task-walkthrough-decode-error"),
                    ),
                    theme,
                )
            }
        },
        None => {
            let rid = selected.run_id.clone();
            let name = selected.name.clone();
            let mut inner = col();
            if let Some(banner) = stale_banner_view(selected, pr_head, 0, default_strings, theme) {
                inner = inner.child(banner);
            }
            single_column_walkthrough(
                state,
                inner.child(
                    standard_card(theme)
                        .key("task-walkthrough-load-card")
                        .child(
                            row()
                                .w_full()
                                .center_y()
                                .justify_between()
                                .gap(12.0)
                                .child(
                                    text("Walkthrough ready.")
                                        .font(theme.kit.ty.ui)
                                        .color(theme.colors.text_muted),
                                )
                                .child(
                                    Button::new("Load walkthrough")
                                        .icon(&icons::LAYERS)
                                        .variant(ButtonVariant::Contrast)
                                        .control_size(ControlSize::Small)
                                        .on_press(move |s: &mut AppState| {
                                            outputs::dispatch_walkthrough_load(
                                                s,
                                                rid.clone(),
                                                name.clone(),
                                                false,
                                            );
                                        })
                                        .build(&theme.kit)
                                        .key("task-walkthrough-load-btn"),
                                ),
                        ),
                ),
                theme,
            )
        }
    }
}
