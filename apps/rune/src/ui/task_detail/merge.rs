//! Auto-checked per-PR `Merge` controls and head-pinned confirmation modal matching
//! `apps/web/src/features/tasks/components/merge.tsx`.

use rune::{El, col, row, text};
use rune_kit::{
    Button, ButtonVariant, Callout, ControlSize, Dialog, IconButton, IconButtonVariant,
};
use usine_rune_core::api::types::{
    MergeRefusalView, PullRequestMergeCheckView, TaskItemView, TaskView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, TaskState};
use crate::theme::{UsineTheme, icons};
use crate::ui::run_parts::short_prefix;

const MERGE_BRANCH_DELETED_NOTE: &str = "usine deletes the head branch when it belongs to the repository, unless it is the default branch, a protected branch, or the base of an open pull request.";

/// Concise refusal fragment shown beside a disabled `Merge` button.
pub fn refusal_short_label(refusal: &MergeRefusalView) -> String {
    match refusal {
        MergeRefusalView::HeadMoved { actual, .. } => {
            format!("Head moved to {}", short_prefix(actual, 7))
        }
        MergeRefusalView::PullRequestNotOpen { state } => format!("Pull request {state}"),
        MergeRefusalView::DraftPullRequest => "Draft pull request".to_owned(),
        MergeRefusalView::ReleasePullRequest { .. } => "Release pull request".to_owned(),
        MergeRefusalView::MergeConflict => "Conflicts with base".to_owned(),
        MergeRefusalView::MergeabilityUnknown => "Conflict check pending".to_owned(),
        MergeRefusalView::ChecksMissing => "No checks reported".to_owned(),
        MergeRefusalView::ChecksPending => "Checks pending".to_owned(),
        MergeRefusalView::ChecksFailed => "Checks failed".to_owned(),
        MergeRefusalView::AttemptRunning { state, .. } => {
            if state == "Queued" {
                "Attempt queued".to_owned()
            } else {
                "Attempt running".to_owned()
            }
        }
        MergeRefusalView::MergeMethodNotAllowed { method } => {
            format!("Method {method} not allowed")
        }
        MergeRefusalView::Unknown => "Cannot merge yet".to_owned(),
    }
}

fn merge_method_phrase(method: &str) -> &'static str {
    match method {
        "squash" => "squashed into one commit",
        "rebase" => "rebased onto the base branch",
        _ => "with a merge commit",
    }
}

fn find_merge_check(
    task_state: &TaskState,
    pull_number: u64,
) -> Option<&PullRequestMergeCheckView> {
    task_state
        .merges
        .get(&pull_number)
        .or_else(|| {
            task_state
                .merge
                .as_ref()
                .filter(|m| m.pull_request == pull_number)
        })
}

/// Renders one auto-checked `Merge #N` control + `Re-check` icon button for every open PR of `task`,
/// and mounts the head-pinned confirmation dialog into `overlays` when active.
pub fn merge_controls(
    task: &TaskView,
    task_state: &TaskState,
    disabled: bool,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> Vec<El> {
    if disabled {
        return Vec::new();
    }

    let open_prs: Vec<&TaskItemView> = task
        .items
        .iter()
        .filter(|i| i.is_pull_request() && i.is_open())
        .collect();

    if let Some((pr_num, expected_head)) = &task_state.confirm_merge_pr {
        mount_merge_confirm_dialog(task, task_state, *pr_num, expected_head, theme, overlays);
    }

    let mut controls = Vec::with_capacity(open_prs.len());
    for pr in open_prs {
        controls.push(pr_merge_control(task, task_state, pr, theme));
    }
    controls
}

fn pr_merge_control(
    task: &TaskView,
    task_state: &TaskState,
    pr: &TaskItemView,
    theme: &UsineTheme,
) -> El {
    let pr_num = pr.number;
    if task_state.merging_pr == Some(pr_num) {
        return row()
            .key(format!("task-merging-{pr_num}"))
            .h(28.0)
            .px(10.0)
            .center_y()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.surface0)
            .child(
                text(format!("Merging #{pr_num}…"))
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext1),
            );
    }

    let repo = task.repository.clone();
    let recorded_head = pr.pull_request.as_ref().map(|m| m.head.clone());
    let recheck_btn = IconButton::new(&icons::REFRESH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(format!("Re-check merge for #{pr_num}"))
        .help("Re-check merge eligibility")
        .on_press({
            let repo = repo.clone();
            let head = recorded_head.clone();
            move |s: &mut AppState| {
                if let Some(active) = s.active_task.as_mut() {
                    active.merge_error = None;
                }
                s.send(AppCommand::CheckMerge {
                    repository: repo.clone(),
                    pull_number: pr_num,
                    head: head.clone(),
                });
            }
        })
        .build(&theme.kit)
        .key(format!("task-recheck-merge-{pr_num}"));

    if pr.pull_request.is_none() {
        return row()
            .key(format!("task-merge-ctrl-{pr_num}"))
            .gap(6.0)
            .center_y()
            .child(
                text("Head not recorded yet")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            )
            .child(
                Button::new(format!("Merge #{pr_num}"))
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(true)
                    .help("Head not recorded yet")
                    .build(&theme.kit)
                    .key(format!("task-merge-btn-{pr_num}")),
            )
            .child(recheck_btn);
    }

    let check = find_merge_check(task_state, pr_num);
    match check {
        None => row()
            .key(format!("task-merge-ctrl-{pr_num}"))
            .gap(6.0)
            .center_y()
            .child(
                Button::new("Checking…")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(true)
                    .help("Checking pull request merge eligibility")
                    .build(&theme.kit)
                    .key(format!("task-merge-btn-{pr_num}")),
            )
            .child(recheck_btn),
        Some(c) if c.refusal.is_some() => {
            let short = c
                .refusal
                .as_ref()
                .map(refusal_short_label)
                .unwrap_or_else(|| "Cannot merge yet".to_owned());
            let tip = c
                .reason
                .clone()
                .or_else(|| c.refusal.as_ref().map(MergeRefusalView::label))
                .unwrap_or_else(|| "Pull request cannot be merged right now.".to_owned());
            row()
                .key(format!("task-merge-ctrl-{pr_num}"))
                .gap(6.0)
                .center_y()
                .child(
                    text(short)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .help(tip.clone()),
                )
                .child(
                    Button::new(format!("Merge #{pr_num}"))
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(true)
                        .help(tip)
                        .build(&theme.kit)
                        .key(format!("task-merge-btn-{pr_num}")),
                )
                .child(recheck_btn)
        }
        Some(c) if c.method.is_none() => row()
            .key(format!("task-merge-ctrl-{pr_num}"))
            .gap(6.0)
            .center_y()
            .child(
                text("No merge method allowed")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            )
            .child(
                Button::new(format!("Merge #{pr_num}"))
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(true)
                    .help("No merge method allowed on this repository")
                    .build(&theme.kit)
                    .key(format!("task-merge-btn-{pr_num}")),
            )
            .child(recheck_btn),
        Some(c) => {
            let method = c.method.as_deref().unwrap_or("merge");
            let head = c.head.clone();
            let short_head = short_prefix(&head, 7);
            let tip = format!("Merge PR #{pr_num} via {method} at {short_head}");
            let a11y_label = format!("Merge PR ({method}) #{pr_num}");

            let merge_btn = Button::new(format!("Merge #{pr_num}"))
                .icon(&icons::CHECK)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .disabled(task_state.merging_pr.is_some())
                .help(tip)
                .on_press(move |s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active.merge_error = None;
                        active.confirm_merge_pr = Some((pr_num, head.clone()));
                    }
                })
                .build(&theme.kit)
                .key(format!("task-merge-btn-{pr_num}"))
                .label(a11y_label);

            row()
                .key(format!("task-merge-ctrl-{pr_num}"))
                .gap(4.0)
                .center_y()
                .child(merge_btn)
                .child(recheck_btn)
        }
    }
}

fn mount_merge_confirm_dialog(
    task: &TaskView,
    task_state: &TaskState,
    pr_num: u64,
    expected_head: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let pr_title = task
        .items
        .iter()
        .find(|i| i.number == pr_num && i.is_pull_request())
        .map(|i| i.title.as_str())
        .unwrap_or(task.title.as_str());
    let method = find_merge_check(task_state, pr_num)
        .and_then(|c| c.method.as_deref())
        .unwrap_or("merge");
    let short_head = short_prefix(expected_head, 7);
    let repo = task.repository.clone();
    let head = expected_head.to_owned();

    let body = col()
        .key("task-merge-confirm-body")
        .w_full()
        .gap(10.0)
        .child(
            text(format!(
                "#{pr_num} {pr_title} — {} ({method}).",
                merge_method_phrase(method)
            ))
            .font(theme.kit.ty.ui)
            .color(theme.colors.text)
            .wrap()
            .w_full(),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text("Pinned head:")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(
                    row()
                        .h(22.0)
                        .px(8.0)
                        .gap(5.0)
                        .center_y()
                        .radius(4.0)
                        .fill(theme.colors.surface0)
                        .child(
                            text(short_head)
                                .font(theme.mono_sm())
                                .color(theme.colors.mauve),
                        ),
                )
                .child(
                    row()
                        .h(22.0)
                        .px(8.0)
                        .center_y()
                        .radius(4.0)
                        .fill(theme.colors.surface0)
                        .child(
                            text(method.to_owned())
                                .font(theme.mono_sm())
                                .color(theme.colors.subtext1),
                        ),
                ),
        )
        .child(
            text(MERGE_BRANCH_DELETED_NOTE)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );

    let footer = row()
        .gap(8.0)
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active.confirm_merge_pr = None;
                    }
                })
                .build(&theme.kit)
                .key("task-merge-cancel-btn"),
        )
        .child(
            Button::new("Confirm merge")
                .icon(&icons::CHECK)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active.confirm_merge_pr = None;
                        active.merging_pr = Some(pr_num);
                        active.merge_error = None;
                    }
                    s.send(AppCommand::MergePull {
                        repository: repo.clone(),
                        pull_number: pr_num,
                        head: head.clone(),
                    });
                })
                .build(&theme.kit)
                .key("task-merge-confirm-btn"),
        );

    Dialog::new(
        "task-merge-confirm-dialog",
        format!("Merge pull request #{pr_num}?"),
    )
    .open(true)
    .width(460.0)
    .fit()
    .body_padded(true)
    .on_close(|s: &mut AppState| {
        if let Some(active) = s.active_task.as_mut() {
            active.confirm_merge_pr = None;
        }
    })
    .child(body)
    .footer(footer)
    .build(&theme.kit, overlays);
}

/// Renders an inline danger callout when `task_state.merge_error` is set.
pub fn merge_error_banner(task_state: &TaskState, theme: &UsineTheme) -> Option<El> {
    let err = task_state.merge_error.as_deref()?;
    Some(
        Callout::danger()
            .role("alert")
            .title("Could not merge the pull request")
            .description(err.to_owned())
            .on_close(|s: &mut AppState| {
                if let Some(active) = s.active_task.as_mut() {
                    active.merge_error = None;
                }
            })
            .build(&theme.kit)
            .key("task-merge-error-banner"),
    )
}
