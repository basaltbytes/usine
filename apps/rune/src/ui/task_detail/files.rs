//! `Files` tab: PR switcher (when a task has multiple PRs), compare range picker
//! (`Whole pull request` vs individual attempt commit ranges), and virtualized `DiffView`.

use std::rc::Rc;

use rune::{Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{
    FileChangesScope, TaskAttemptChangesView, TaskItemView, TaskView,
};
use usine_rune_core::commands::{AppCommand, FileComparison};

use crate::state::review::ReviewPlan;
use crate::state::{AppState, Pending, PrCompareChoice, TaskState};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Callout, Pill, empty_state, item_mark_el, tone_pill};
use crate::ui::run::parts::{short_loop_name, short_prefix};
use crate::ui::task_detail::diff;

/// Resolves `(scope, base, head)` for `pr_num` according to any active `pr_compare` choice.
pub fn resolve_pr_compare(
    task_state: &TaskState,
    pr_num: u64,
    pr_meta: &usine_rune_core::api::types::TaskPullRequestMeta,
) -> (FileChangesScope, String, String) {
    match task_state.pr_compare.get(&pr_num) {
        Some(PrCompareChoice::Attempt { base, head, .. }) => (
            FileChangesScope::CommitRangeFiles,
            base.clone(),
            head.clone(),
        ),
        _ => (
            FileChangesScope::PullRequestFiles,
            pr_meta.base.clone(),
            pr_meta.head.clone(),
        ),
    }
}

/// Dispatches `AppCommand::LoadPullRequestFiles` if not already loaded (or when `force` is true),
/// noting that the page waits for them. When cached data is already present for the target
/// compare range, syncs the PR's [`rune_kit::diff::DiffState`] immediately.
#[allow(clippy::too_many_arguments)]
pub fn dispatch_pr_files(
    state: &mut AppState,
    project: &str,
    repository: &str,
    pull_number: u64,
    scope: FileChangesScope,
    base: String,
    head: String,
    force: bool,
) {
    let key = (pull_number, scope, base.clone(), head.clone());
    let asked_by = if let Some(active) = state.active_task.as_mut() {
        let asked = Pending::Files(key.clone());
        let cached_ready = active
            .pr_files
            .get(&key)
            .filter(|e| !active.waits_for(&asked) && !force && !e.stale_head)
            .and_then(|e| e.data.clone());
        if let Some(data) = cached_ready {
            active.sync_pr_diff_state(key, &data);
            state.place_comments();
            None
        } else {
            active.ask(asked).then(|| {
                active.pr_files.entry(key).or_default().error = None;
                active.key.clone()
            })
        }
    } else {
        None
    };
    if let Some(task) = asked_by {
        state.send(AppCommand::LoadPullRequestFiles {
            project: project.to_owned(),
            comparison: FileComparison {
                task,
                repository: repository.to_owned(),
                pull_number,
                scope,
                base,
                head,
            },
        });
    }
}

/// Renders the checks of a pull request in the color of their state. The words match
/// `apps/web/src/features/tasks/strings.ts::checksState`.
pub fn checks_state(state: Option<&str>, theme: &UsineTheme) -> El {
    let c = &theme.colors;
    let (label, tone) = match state {
        Some("SUCCESS" | "Succeeded") => ("Checks: passed", c.run_succeeded),
        Some("FAILURE" | "ERROR" | "Failed") => ("Checks: failed", c.run_failed),
        Some("PENDING" | "EXPECTED" | "Pending") => ("Checks: pending", c.run_waiting),
        _ => ("Checks: unavailable", c.text_muted),
    };
    text(label)
        .font(theme.kit.ty.small_medium)
        .color(theme.ink(tone))
}

/// Formats review decision matching `apps/web/src/features/tasks/strings.ts::reviewState`.
pub fn review_state_label(state: Option<&str>) -> &'static str {
    match state {
        Some("APPROVED" | "Succeeded") => "Review: approved",
        Some("CHANGES_REQUESTED" | "Failed") => "Review: changes requested",
        Some("REVIEW_REQUIRED" | "Pending") => "Review: required",
        _ => "Review: no decision",
    }
}

fn pull_requests(task: &TaskView) -> Vec<&TaskItemView> {
    let items = task.items.iter();
    items.filter(|item| item.is_pull_request()).collect()
}

/// The pull request that the **Files** tab shows: the one picked there, the last one whose changes
/// are open elsewhere on the page, or the last of the task.
pub fn shown_pull<'a>(task: &'a TaskView, state: &TaskState) -> Option<&'a TaskItemView> {
    let pulls = || task.items.iter().filter(|item| item.is_pull_request());
    let picked = state.selected_pr_files;
    pulls()
        .find(|pull| picked == Some(pull.number))
        .or_else(|| pulls().rfind(|pull| state.expanded_pr_changes.contains(&pull.number)))
        .or_else(|| pulls().next_back())
}

/// The key of the diff that a pull request shows. The whole pull request keeps its key when its
/// head changes, and each range of an attempt has a key of its own.
pub fn diff_key(task_state: &TaskState, pull_number: u64) -> String {
    match task_state.pr_compare.get(&pull_number) {
        Some(PrCompareChoice::Attempt { base, head, .. }) => {
            format!("pr-diff-view-{pull_number}-{base}-{head}")
        }
        _ => format!("pr-diff-view-{pull_number}"),
    }
}

/// The key of the diff on the tab, or `None` while the tab shows something else in its place.
pub fn shown_diff_key(task: &TaskView, task_state: &TaskState) -> Option<String> {
    let pull = shown_pull(task, task_state)?;
    let meta = pull.pull_request.as_ref()?;
    let (scope, base, head) = resolve_pr_compare(task_state, pull.number, meta);
    task_state.ready_files(&(pull.number, scope, base, head))?;
    Some(diff_key(task_state, pull.number))
}

/// Renders the full-height bounded `Files` tab for pull requests linked to `task`.
pub fn view(
    state: &AppState,
    task: &TaskView,
    task_state: &TaskState,
    project_id: &str,
    plan: Rc<ReviewPlan>,
    theme: &UsineTheme,
) -> El {
    let prs = pull_requests(task);

    let Some(active_pr) = shown_pull(task, task_state) else {
        return col()
            .key("task-files-tab")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .padding(24.0)
            .child(empty_state(
                &icons::PULL_REQUEST,
                "No pull requests",
                "",
                None,
                theme,
            ));
    };

    let pr_num = active_pr.number;

    let mut top_bar = col()
        .w_full()
        .px(24.0)
        .py(12.0)
        .gap(12.0)
        .fill(theme.colors.panel)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);

    if prs.len() > 1 {
        top_bar = top_bar.child(pr_switcher_strip(task, &prs, pr_num, project_id, theme));
    }

    top_bar = top_bar.child(pr_metadata_header(active_pr, theme));

    let body = if let Some(pr_meta) = &active_pr.pull_request {
        let mut attempts = task
            .attempt_changes
            .iter()
            .filter(|a| a.pull_request == pr_num)
            .peekable();
        let recorded = attempts.peek().is_some();
        let ranges: Vec<_> = attempts.filter(|a| a.base != a.head).collect();

        let choice = task_state
            .pr_compare
            .get(&pr_num)
            .cloned()
            .unwrap_or(PrCompareChoice::WholePullRequest);

        let (active_scope, active_base, active_head) = match &choice {
            PrCompareChoice::WholePullRequest => (
                FileChangesScope::PullRequestFiles,
                pr_meta.base.clone(),
                pr_meta.head.clone(),
            ),
            PrCompareChoice::Attempt { base, head, .. } => (
                FileChangesScope::CommitRangeFiles,
                base.clone(),
                head.clone(),
            ),
        };

        top_bar = top_bar.child(compare_picker(
            task,
            pr_num,
            pr_meta.base.as_str(),
            pr_meta.head.as_str(),
            &ranges,
            &choice,
            project_id,
            theme,
        ));
        if ranges.is_empty() {
            let hint = if recorded {
                "Attempts on this pull request pushed no new commits"
            } else {
                "No attempt commits recorded for this pull request"
            };
            top_bar = top_bar.child(
                text(hint)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .wrap(),
            );
        }

        let cache_key = (
            pr_num,
            active_scope,
            active_base.clone(),
            active_head.clone(),
        );
        let cache = task_state.pr_files.get(&cache_key);

        if let Some(data) = task_state.ready_files(&cache_key) {
            diff::file_changes_view(
                state,
                data,
                &task.repository,
                pr_num,
                active_scope,
                task_state,
                plan,
                theme,
            )
        } else if cache.is_some_and(|c| c.stale_head) {
            let proj = project_id.to_owned();
            let repo = task.repository.clone();
            let base = active_base.clone();
            let head = active_head.clone();
            let retry_btn = Button::new("Retry")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    dispatch_pr_files(
                        s,
                        &proj,
                        &repo,
                        pr_num,
                        active_scope,
                        base.clone(),
                        head.clone(),
                        true,
                    );
                })
                .build(&theme.kit)
                .key(format!("pr-files-retry-{pr_num}"));
            col().w_full().padding(24.0).child(
                Callout::warning()
                    .title("Head updated — refreshing…")
                    .action(retry_btn)
                    .build(&theme.kit)
                    .key(format!("pr-files-stale-{pr_num}")),
            )
        } else {
            match cache {
                _ if task_state.waits_for(&Pending::Files(cache_key)) => row()
                    .key(format!("pr-files-loading-{pr_num}"))
                    .w_full()
                    .padding(24.0)
                    .gap(8.0)
                    .center_y()
                    .child(icon(&icons::REFRESH, 14.0).color(theme.colors.text_muted))
                    .child(
                        text("Loading diff…")
                            .font(theme.kit.ty.ui)
                            .color(theme.colors.text_muted),
                    ),
                Some(c) if c.error.is_some() => {
                    let err_msg = c.error.clone().unwrap_or_default();
                    let proj = project_id.to_owned();
                    let repo = task.repository.clone();
                    let base = active_base.clone();
                    let head = active_head.clone();
                    let retry_btn = Button::new("Retry")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            dispatch_pr_files(
                                s,
                                &proj,
                                &repo,
                                pr_num,
                                active_scope,
                                base.clone(),
                                head.clone(),
                                true,
                            );
                        })
                        .build(&theme.kit)
                        .key(format!("pr-files-retry-{pr_num}"));

                    col().w_full().padding(24.0).child(
                        Callout::danger()
                            .title("Could not load changes")
                            .description(err_msg)
                            .action(retry_btn)
                            .build(&theme.kit)
                            .key(format!("pr-files-error-{pr_num}")),
                    )
                }
                _ => {
                    let proj = project_id.to_owned();
                    let repo = task.repository.clone();
                    let base = active_base.clone();
                    let head = active_head.clone();
                    row().w_full().padding(24.0).child(
                        Button::new("Load diff")
                            .icon(&icons::FILE_DIFF)
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                dispatch_pr_files(
                                    s,
                                    &proj,
                                    &repo,
                                    pr_num,
                                    active_scope,
                                    base.clone(),
                                    head.clone(),
                                    false,
                                );
                            })
                            .build(&theme.kit)
                            .key(format!("pr-files-load-{pr_num}")),
                    )
                }
            }
        }
    } else {
        row().w_full().padding(24.0).child(
            text("Pull request base or head not recorded yet.")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
    };

    col()
        .key("task-files-tab")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(top_bar)
        .child(
            col()
                .key(format!("pr-files-card-{pr_num}"))
                .w_full()
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .child(body),
        )
}

fn pr_switcher_strip(
    task: &TaskView,
    prs: &[&TaskItemView],
    active_pr_num: u64,
    project_id: &str,
    theme: &UsineTheme,
) -> El {
    let mut strip = row()
        .key("pr-files-switcher")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text("Pull request")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted),
        );

    for pr in prs {
        let num = pr.number;
        let active = num == active_pr_num;
        let label = format!("#{num} · {}", short_prefix(&pr.title, 36));
        let proj = project_id.to_owned();
        let repo = task.repository.clone();
        let pr_meta_opt = pr.pull_request.clone();

        strip = strip.child(compare_pill(
            &format!("pr-files-switch-{num}"),
            &label,
            active,
            theme,
            move |s: &mut AppState| {
                if let Some(ts) = s.active_task.as_mut() {
                    ts.selected_pr_files = Some(num);
                    ts.expanded_pr_changes.insert(num);
                }
                if let Some(meta) = &pr_meta_opt {
                    let (scope, base, head) = s
                        .active_task
                        .as_ref()
                        .map(|ts| resolve_pr_compare(ts, num, meta))
                        .unwrap_or((
                            FileChangesScope::PullRequestFiles,
                            meta.base.clone(),
                            meta.head.clone(),
                        ));
                    dispatch_pr_files(s, &proj, &repo, num, scope, base, head, false);
                }
            },
        ));
    }

    strip
}

fn pr_metadata_header(pr: &TaskItemView, theme: &UsineTheme) -> El {
    let pr_num = pr.number;
    let title_row = row()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .w_full()
        .child(item_mark_el(
            &pr.kind,
            &pr.state,
            pr.number,
            Some(&pr.url),
            theme,
        ))
        .child(
            text(pr.title.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .wrap()
                .shrink(),
        );

    let mut meta = row().gap(12.0).center_y().flex_wrap();
    if let Some(pr_meta) = &pr.pull_request {
        meta = meta
            .child(
                row()
                    .gap(4.0)
                    .center_y()
                    .child(icon(&icons::GIT_BRANCH, 12.0).color(theme.colors.text_muted))
                    .child(
                        text(format!(
                            "{} ← {}",
                            short_prefix(&pr_meta.base, 24),
                            short_prefix(&pr_meta.head, 24)
                        ))
                        .font(theme.mono_sm())
                        .color(theme.colors.text_secondary),
                    ),
            )
            .child(checks_state(pr_meta.checks.as_deref(), theme))
            .child(
                text(review_state_label(pr_meta.review.as_deref()))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            );
    }
    if pr.conflicting {
        meta = meta.child(tone_pill(
            "Conflicts with base",
            theme.colors.run_failed,
            theme,
        ));
    }

    col()
        .key(format!("pr-files-header-{pr_num}"))
        .w_full()
        .gap(4.0)
        .child(title_row)
        .child(meta)
}

#[allow(clippy::too_many_arguments)]
fn compare_picker(
    task: &TaskView,
    pr_num: u64,
    pr_base: &str,
    pr_head: &str,
    attempts: &[&TaskAttemptChangesView],
    active: &PrCompareChoice,
    project_id: &str,
    theme: &UsineTheme,
) -> El {
    let mut strip = row()
        .key(format!("pr-compare-picker-{pr_num}"))
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text("Compare")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted),
        );

    let whole_active = matches!(active, PrCompareChoice::WholePullRequest);
    let proj_w = project_id.to_owned();
    let repo_w = task.repository.clone();
    let base_w = pr_base.to_owned();
    let head_w = pr_head.to_owned();
    strip = strip.child(compare_pill(
        &format!("pr-compare-whole-{pr_num}"),
        "Whole pull request",
        whole_active,
        theme,
        move |s: &mut AppState| {
            if let Some(task_state) = s.active_task.as_mut() {
                task_state
                    .pr_compare
                    .insert(pr_num, PrCompareChoice::WholePullRequest);
            }
            dispatch_pr_files(
                s,
                &proj_w,
                &repo_w,
                pr_num,
                FileChangesScope::PullRequestFiles,
                base_w.clone(),
                head_w.clone(),
                false,
            );
        },
    ));

    for att in attempts {
        let is_selected = matches!(
            active,
            PrCompareChoice::Attempt { attempt_id, .. } if attempt_id == &att.attempt_id
        );
        let label = format!(
            "Attempt #{} · {} ({}..{})",
            att.number,
            short_loop_name(&att.loop_name),
            short_prefix(&att.base, 7),
            short_prefix(&att.head, 7),
        );
        let proj_a = project_id.to_owned();
        let repo_a = task.repository.clone();
        let att_id = att.attempt_id.clone();
        let base_a = att.base.clone();
        let head_a = att.head.clone();
        strip = strip.child(compare_pill(
            &format!("pr-compare-attempt-{}", att.attempt_id),
            &label,
            is_selected,
            theme,
            move |s: &mut AppState| {
                if let Some(task_state) = s.active_task.as_mut() {
                    task_state.pr_compare.insert(
                        pr_num,
                        PrCompareChoice::Attempt {
                            attempt_id: att_id.clone(),
                            base: base_a.clone(),
                            head: head_a.clone(),
                        },
                    );
                }
                dispatch_pr_files(
                    s,
                    &proj_a,
                    &repo_a,
                    pr_num,
                    FileChangesScope::CommitRangeFiles,
                    base_a.clone(),
                    head_a.clone(),
                    false,
                );
            },
        ));
    }

    strip
}

fn compare_pill(
    key: &str,
    label: &str,
    active: bool,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState) + 'static,
) -> El {
    Pill::choice(label, active, theme)
        .build(theme)
        .key(key)
        .cursor(Cursor::Pointer)
        .on_press(on_press)
}
