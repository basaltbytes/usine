//! Task detail screen matching `apps/web/src/features/tasks/task.page.tsx`:
//! `TaskHeader` (`Move to` popover + auto-checked `Merge` with confirmation modal),
//! `Walkthrough` / `Result` / `Files` (native GPU unified diff viewer) / `Issue` tabs,
//! `TaskOutputs`, and `TaskHistory`.

pub mod diff;
pub mod files;
pub mod header;
pub mod history;
pub mod merge;
pub mod outputs;
pub mod walkthrough;

#[cfg(test)]
mod tests;

use rune::{Cursor, El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Link};
use usine_rune_core::api::types::{
    FileChangesScope, ItemEntryView, ItemView, TaskItemView, TaskView,
};
use usine_rune_core::commands::ReadError;

use crate::state::{AppState, TaskState, TaskTab, relative_time};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    compact_empty_state, empty_state, item_mark_el, loading_skeleton_panel, open_external_url,
    page_frame, page_scroll, page_tab, page_tabs, section_heading, standard_card, status_badge,
};
use crate::ui::run::parts::short_prefix;

const BODY_FOLD_CHARS: usize = 1200;

/// Computes which tabs are available on `task` and whether the tab strip should be visible.
pub fn available_tabs(task: &TaskView) -> Vec<TaskTab> {
    let walkthroughs = outputs::walkthroughs_of(task);
    let has_walkthrough = !walkthroughs.is_empty();
    let pr_count = task.items.iter().filter(|i| i.is_pull_request()).count();
    let has_issue = task.items.iter().any(|i| !i.is_pull_request());
    if pr_count == 0 && !has_walkthrough {
        return Vec::new();
    }
    let has_files = pr_count > 0
        && (pr_count > 1
            || !has_walkthrough
            || walkthroughs[0].stale
            || walkthroughs[0].pruned_at.is_some());
    let mut tabs = Vec::with_capacity(4);
    if has_walkthrough {
        tabs.push(TaskTab::Walkthrough);
    }
    tabs.push(TaskTab::Result);
    if has_files {
        tabs.push(TaskTab::Files);
    }
    if has_issue {
        tabs.push(TaskTab::Issue);
    }
    tabs
}

/// Resolves the active tab, respecting explicit user selection when available, else defaulting to
/// `Walkthrough` when present or `Result` otherwise.
pub fn resolve_active_tab(task: &TaskView, selected: Option<TaskTab>) -> TaskTab {
    let tabs = available_tabs(task);
    if let Some(tab) = selected
        && tabs.contains(&tab)
    {
        return tab;
    }
    if tabs.contains(&TaskTab::Walkthrough) {
        TaskTab::Walkthrough
    } else {
        TaskTab::Result
    }
}

/// Renders the Task detail page.
pub fn view(
    state: &AppState,
    project_id: &str,
    repository: &str,
    number: u64,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let matching_state = state
        .active_task
        .as_ref()
        .filter(|t| t.key.repository == repository && t.key.number == number);

    if let Some(active) = matching_state
        && let Some(error) = &active.load_error
        && (matches!(error, ReadError::NotFound) || active.task.is_none())
    {
        return crate::ui::components::read::task_error(state, project_id, number, error, theme);
    }

    let Some((task_state, task)) =
        matching_state.and_then(|t| t.task.as_ref().map(|task| (t, task)))
    else {
        if let Some(preview) = matching_state.and_then(|t| t.preview.as_ref()) {
            let mut meta = row().gap(6.0).center_y().flex_wrap();
            if let Some(lane) = &preview.lane {
                meta = meta.child(status_badge("lane", Some(lane), theme));
            }
            if let Some(run) = &preview.run_state {
                meta = meta.child(status_badge(run, None, theme));
            }
            let labels = state
                .project_by_id(project_id)
                .and_then(|p| p.labels.as_deref())
                .unwrap_or_default();
            for label in &preview.labels {
                meta = meta.child(crate::ui::components::project_label_chip(
                    label,
                    labels.iter().find(|l| &l.name == label),
                    theme,
                ));
            }
            let mark = item_mark_el(&preview.kind, &preview.state, number, None, theme)
                .key("task-header-mark");
            let header = crate::ui::components::page_header(
                state,
                text(preview.title.clone()).wrap(),
                Some((mark, crate::ui::components::item_mark_width(number))),
                Some(meta),
                None,
                theme,
            );
            return page_scroll(
                "task-detail-scroll",
                col()
                    .child(header)
                    .child(loading_skeleton_panel("Loading details…", 4, theme)),
                theme,
            );
        }
        return crate::ui::components::read::loading_page(
            state,
            "task-detail-scroll",
            "Task",
            loading_skeleton_panel("Loading task…", 4, theme),
            theme,
        );
    };
    let project = state.project_by_id(project_id);
    let walkthroughs = outputs::walkthroughs_of(task);
    let tabs = available_tabs(task);
    let active_tab = resolve_active_tab(task, task_state.active_tab);

    let mut content = col().key("task-detail-content");
    if let Some(ReadError::Failed(error)) = &task_state.load_error {
        content = content.child(
            crate::ui::components::Callout::danger()
                .role("alert")
                .title("Could not refresh the task")
                .description(error.clone())
                .build(&theme.kit)
                .key("task-refresh-error"),
        );
    }
    content = content.child(header::view(
        state, task, task_state, project_id, project, theme, overlays,
    ));
    if !tabs.is_empty() {
        content = content.child(tab_strip(
            task,
            task_state,
            &tabs,
            active_tab,
            &walkthroughs,
            project_id,
            theme,
            overlays,
        ));
    }
    if matches!(active_tab, TaskTab::Walkthrough | TaskTab::Files) {
        let header_col = page_frame(content, theme)
            .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
        let (layout_key, body) = match active_tab {
            TaskTab::Walkthrough => (
                "task-detail-walkthrough-layout",
                walkthrough::view(
                    state,
                    project_id,
                    task,
                    task_state,
                    &walkthroughs,
                    theme,
                    overlays,
                ),
            ),
            TaskTab::Files => {
                diff::review::mount(task_state, theme, overlays);
                (
                    "task-detail-files-layout",
                    files::view(state, task, task_state, project_id, theme),
                )
            }
            TaskTab::Result | TaskTab::Issue => unreachable!("matched Walkthrough or Files"),
        };

        return col()
            .key(layout_key)
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .child(header_col)
            .child(body);
    }

    let tab_body = match active_tab {
        TaskTab::Walkthrough | TaskTab::Files => {
            unreachable!("handled by bounded full-height layout above")
        }
        TaskTab::Issue => match task_state.description_errors.get(&task.number) {
            Some(error) => description_error(error, theme),
            None => issue_tab_view(task_state.item.as_ref(), theme),
        },
        TaskTab::Result => result_tab_view(
            state, task, task_state, project_id, project, theme, overlays,
        ),
    };

    content = content.child(tab_body);
    page_scroll("task-detail-scroll", content, theme)
}

#[allow(clippy::too_many_arguments)]
fn tab_strip(
    task: &TaskView,
    task_state: &TaskState,
    tabs: &[TaskTab],
    active: TaskTab,
    walkthroughs: &[&usine_rune_core::api::types::TaskOutputView],
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let pr_count = task.items.iter().filter(|i| i.is_pull_request()).count();
    let issue_num = task
        .items
        .iter()
        .find(|i| !i.is_pull_request())
        .map(|i| i.number);
    let newest_pr = task
        .items
        .iter()
        .rfind(|i| i.is_pull_request())
        .and_then(|pr| {
            pr.pull_request
                .as_ref()
                .map(|m| (pr.number, m.base.clone(), m.head.clone()))
        });
    let selected_wt = outputs::selected_walkthrough(walkthroughs, task_state);
    let active_walkthrough = selected_wt
        .filter(|w| w.pruned_at.is_none())
        .map(|w| (w.run_id.clone(), w.name.clone()));

    let mut strip = page_tabs("task-page-tabs", theme);

    for &tab in tabs {
        let is_active = tab == active;
        let (key, label) = match tab {
            TaskTab::Walkthrough => ("task-tab-walkthrough", "Walkthrough".to_owned()),
            TaskTab::Result => ("task-tab-result", "Result".to_owned()),
            TaskTab::Files => (
                "task-tab-files",
                if pr_count > 1 {
                    format!("Files ({pr_count})")
                } else {
                    "Files".to_owned()
                },
            ),
            TaskTab::Issue => (
                "task-tab-issue",
                match issue_num {
                    Some(n) => format!("Issue #{n}"),
                    None => "Issue".to_owned(),
                },
            ),
        };

        let proj = project_id.to_owned();
        let repo = task.repository.clone();
        let pr_preload = newest_pr.clone();
        let wt_preload = active_walkthrough.clone();

        strip = strip.child(page_tab(key, &label, is_active, theme).on_press(
            move |s: &mut AppState| {
                if tab != TaskTab::Files
                    && s.active_task
                        .as_ref()
                        .is_some_and(|a| a.active_tab == Some(TaskTab::Files))
                {
                    s.close_task_review();
                }
                let mut target_pr: Option<(u64, String, String)> = None;
                if let Some(a) = s.active_task.as_mut() {
                    a.active_tab = Some(tab);
                    if tab == TaskTab::Files {
                        let valid_selected = a.selected_pr_files.filter(|&num| {
                            a.task.as_ref().is_some_and(|t| {
                                t.items
                                    .iter()
                                    .any(|i| i.is_pull_request() && i.number == num)
                            })
                        });
                        let chosen_num = valid_selected
                            .or_else(|| pr_preload.as_ref().map(|(pr_num, _, _)| *pr_num));
                        if let Some(num) = chosen_num {
                            if valid_selected.is_none() {
                                a.selected_pr_files = Some(num);
                            }
                            a.expanded_pr_changes.insert(num);
                            target_pr = a
                                .task
                                .as_ref()
                                .and_then(|t| {
                                    t.items
                                        .iter()
                                        .find(|i| i.is_pull_request() && i.number == num)
                                        .and_then(|pr| {
                                            pr.pull_request
                                                .as_ref()
                                                .map(|m| (num, m.base.clone(), m.head.clone()))
                                        })
                                })
                                .or_else(|| {
                                    pr_preload.clone().filter(|(pr_num, _, _)| *pr_num == num)
                                });
                        }
                    }
                }
                if tab == TaskTab::Files
                    && let Some((pr_num, base, head)) = target_pr
                {
                    let (scope, resolved_base, resolved_head) = s
                        .active_task
                        .as_ref()
                        .and_then(|active| active.pr_compare.get(&pr_num))
                        .map(|choice| match choice {
                            crate::state::PrCompareChoice::WholePullRequest => (
                                FileChangesScope::PullRequestFiles,
                                base.clone(),
                                head.clone(),
                            ),
                            crate::state::PrCompareChoice::Attempt {
                                base: ab, head: ah, ..
                            } => (FileChangesScope::CommitRangeFiles, ab.clone(), ah.clone()),
                        })
                        .unwrap_or((FileChangesScope::PullRequestFiles, base, head));
                    files::dispatch_pr_files(
                        s,
                        &proj,
                        &repo,
                        pr_num,
                        scope,
                        resolved_base,
                        resolved_head,
                        false,
                    );
                }
                if tab == TaskTab::Files {
                    s.load_task_review();
                }
                if tab == TaskTab::Walkthrough
                    && let Some((rid, name)) = &wt_preload
                {
                    outputs::dispatch_walkthrough_load(s, rid.clone(), name.clone(), false);
                }
            },
        ));
    }

    let mut bar = row()
        .key("task-detail-tabs")
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .flex_wrap()
        .child(strip);

    if active == TaskTab::Walkthrough
        && let Some(wt) = selected_wt
    {
        let mut right = row().gap(12.0).center_y().flex_wrap();
        if let Some(size_el) = walkthrough::diff_size_el(wt, task_state, theme) {
            right = right.child(size_el);
        }
        if walkthroughs.len() > 1 {
            right = right.child(walkthrough::picker_el(
                task,
                task_state,
                walkthroughs,
                wt,
                theme,
                overlays,
            ));
        }
        bar = bar.child(right);
    }

    bar
}

fn result_tab_view(
    state: &AppState,
    task: &TaskView,
    task_state: &TaskState,
    project_id: &str,
    project: Option<&usine_rune_core::api::types::ProjectView>,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let newest_pr = task.items.iter().rfind(|i| i.is_pull_request());

    let mut stack = col().key("task-result-tab").w_full().gap(20.0);

    if let Some(pr) = newest_pr {
        let pr_item = task_state
            .pr_item
            .as_ref()
            .filter(|i| i.number == pr.number)
            .or_else(|| task_state.item.as_ref().filter(|i| i.number == pr.number));
        stack = stack.child(task_result_card(pr, pr_item, task_state, theme));
    } else if let Some(error) = task_state.description_errors.get(&task.number) {
        stack = stack.child(description_error(error, theme));
    } else if let Some(item) = &task_state.item {
        stack = stack.child(folded_item_body(
            item,
            task_state.body_expanded,
            "task-issue-folded-body",
            theme,
        ));
    }

    if let Some(issues_el) = header::opened_issues_section(task, theme) {
        stack = stack.child(issues_el);
    }

    if let Some(outputs_el) = outputs::other_outputs_section(task, task_state, theme) {
        stack = stack.child(outputs_el);
    }

    stack.child(history::view(
        state, task, task_state, project_id, project, theme, overlays,
    ))
}

fn task_result_card(
    pr: &TaskItemView,
    pr_item: Option<&ItemView>,
    task_state: &TaskState,
    theme: &UsineTheme,
) -> El {
    let mut header = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .child(
            row()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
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
                ),
        );

    let mut meta = row().gap(12.0).center_y().flex_wrap();
    if let Some(pr_meta) = &pr.pull_request {
        meta = meta.child(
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
        );

        let checks_url = format!("{}/checks", pr.url);
        let checks_label = files::checks_state_label(pr_meta.checks.as_deref());
        let checks_tone = match pr_meta.checks.as_deref() {
            Some("SUCCESS" | "Succeeded") => theme.colors.run_succeeded,
            Some("FAILURE" | "ERROR" | "Failed") => theme.colors.run_failed,
            Some("PENDING" | "EXPECTED" | "Pending") => theme.colors.run_waiting,
            _ => theme.colors.text_muted,
        };
        meta = meta.child(
            row()
                .px(4.0)
                .py(2.0)
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.surface)
                .cursor(Cursor::Pointer)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &checks_url, tx);
                })
                .child(
                    text(checks_label)
                        .font(theme.kit.ty.small_medium)
                        .color(checks_tone),
                ),
        );

        meta = meta.child(
            text(files::review_state_label(pr_meta.review.as_deref()))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }

    if pr.conflicting {
        meta = meta.child(
            row()
                .h(20.0)
                .px(6.0)
                .center_y()
                .radius(999.0)
                .fill(theme.colors.run_failed.alpha(0.14))
                .child(
                    text("Conflicts with base")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed),
                ),
        );
    }

    header = header.child(meta);

    let mut card = standard_card(theme)
        .key(format!("task-result-pr-{}", pr.number))
        .child(header);

    if let Some(error) = task_state.description_errors.get(&pr.number) {
        card = card.child(description_error(error, theme));
    } else if let Some(item) = pr_item {
        card = card.child(folded_markdown_body(
            item,
            task_state.body_expanded,
            "task-result-body",
            theme,
        ));
    }

    card
}

fn description_error(error: &str, theme: &UsineTheme) -> El {
    text(format!("Could not load the description: {error}"))
        .role("alert")
        .font(theme.kit.ty.ui)
        .color(theme.colors.run_failed)
        .wrap()
}

fn find_body_entry(item: &ItemView) -> Option<&ItemEntryView> {
    item.entries
        .iter()
        .find(|e| e.entry == 1 || e.kind == "body" || e.kind == "issue" || e.kind == "pr")
        .or_else(|| item.entries.first())
}

fn folded_item_body(item: &ItemView, expanded: bool, key: &str, theme: &UsineTheme) -> El {
    standard_card(theme).key(key).child(folded_markdown_body(
        item,
        expanded,
        &format!("{key}-md"),
        theme,
    ))
}

fn folded_markdown_body(item: &ItemView, expanded: bool, key: &str, theme: &UsineTheme) -> El {
    let Some(body) = find_body_entry(item).filter(|e| !e.text.trim().is_empty()) else {
        return compact_empty_state("No description", theme);
    };

    let char_count = body.text.chars().count();
    let is_long = char_count > BODY_FOLD_CHARS;
    let display_text: String = if is_long && !expanded {
        let mut prefix: String = body.text.chars().take(BODY_FOLD_CHARS).collect();
        prefix.push('…');
        prefix
    } else {
        body.text.clone()
    };

    let md = crate::ui::markdown::plain_markdown_el(&display_text, key, false, false, theme);

    let mut stack = col().w_full().gap(8.0).child(md);
    if is_long {
        stack = stack.child(
            row().child(
                Button::new(if expanded { "Show less" } else { "Show more" })
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| {
                        if let Some(active) = s.active_task.as_mut() {
                            active.body_expanded = !active.body_expanded;
                        }
                    })
                    .build(&theme.kit)
                    .key("task-body-fold-toggle"),
            ),
        );
    }
    stack.children(truncated_body_link(body, &item.url, theme))
}

fn truncated_body_link(body: &ItemEntryView, url: &str, theme: &UsineTheme) -> Option<El> {
    // The server counts UTF-16 code units, including both halves of a surrogate pair.
    if body.text.encode_utf16().count() as u64 >= body.length {
        return None;
    }
    let url = url.to_owned();
    Some(
        Link::new("The rest is on GitHub")
            .control_size(ControlSize::Small)
            .trailing_icon(&icons::EXTERNAL)
            .on_press_tx(move |s: &mut AppState, tx| open_external_url(s, &url, tx))
            .build(&theme.kit)
            .key("task-body-github"),
    )
}

fn issue_tab_view(item: Option<&ItemView>, theme: &UsineTheme) -> El {
    let Some(item) = item else {
        return empty_state(
            &icons::ISSUE,
            "No GitHub thread loaded",
            "The issue description and comments are not cached yet.",
            None,
            theme,
        );
    };

    let mut section = col()
        .key("task-issue-tab")
        .w_full()
        .gap(12.0)
        .child(section_heading(
            "Issue thread",
            Some(item.entries.len()),
            None,
            theme,
        ));

    if item.entries.is_empty() {
        return section.child(compact_empty_state(
            "No description or comments recorded.",
            theme,
        ));
    }

    for entry in &item.entries {
        let mut card = entry_card(entry, theme);
        if matches!(entry.kind.as_str(), "body" | "issue" | "pr") {
            card = card.children(truncated_body_link(entry, &item.url, theme));
        }
        section = section.child(card);
    }

    if item.omitted > 0 {
        let noun = if item.omitted == 1 {
            "comment"
        } else {
            "comments"
        };
        section = section.child(
            text(format!("{} earlier {noun} omitted.", item.omitted))
                .key("task-issue-omitted")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }

    section
}

fn entry_card(entry: &ItemEntryView, theme: &UsineTheme) -> El {
    let author = entry.author.as_deref().unwrap_or("GitHub");
    let when = entry.at.as_deref().map(relative_time).unwrap_or_default();

    let mut header = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(8.0)
        .child(
            row()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(
                    text(format!("@{author}"))
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text),
                )
                .child(
                    text(entry.kind.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted),
                )
                .children(entry.state.as_ref().map(|st| status_badge(st, None, theme))),
        )
        .child(
            text(when)
                .font(theme.tabular_sm())
                .color(theme.colors.text_faint)
                .shrink_by(0.0),
        );

    if let Some(path) = &entry.path {
        header = col().w_full().gap(4.0).child(header).child(
            text(path.clone())
                .font(theme.mono_sm())
                .color(theme.colors.accent)
                .truncate()
                .w_full()
                .help(path.clone()),
        );
    }

    let md = crate::ui::markdown::plain_markdown_el(
        &entry.text,
        &format!("task-entry-md-{}", entry.entry),
        false,
        false,
        theme,
    );

    standard_card(theme)
        .key(format!("task-entry-{}", entry.entry))
        .child(header)
        .child(col().w_full().child(md))
}
