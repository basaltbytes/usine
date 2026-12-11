//! Virtualized native GPU diff viewer for the PR `Files` tab, backed by `rune_kit::diff::DiffView`.

use rune::{Color, Cursor, El, KeyEvent, TextStyle, Tx, col, el, icon, row, text};
use rune_kit::diff::{DiffLabel, DiffLook, DiffMode, DiffState, DiffView, FileDiff, FoldRow, parse};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{
    ChangedFileView, FileChangesScope, FileChangesView, FilePatchView,
};

use crate::state::{AppState, TaskState};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::open_external_url;

const DEFAULT_EXPAND_LIMIT: usize = 20;
const FILE_HEADER_HEIGHT: f32 = 40.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WireStatus {
    Added,
    Deleted,
    Renamed,
    Copied,
    Modified,
}

impl WireStatus {
    fn parse(status: &str) -> Self {
        match status.to_ascii_lowercase().as_str() {
            "added" | "a" => Self::Added,
            "removed" | "deleted" | "d" => Self::Deleted,
            "renamed" | "r" => Self::Renamed,
            "copied" | "c" => Self::Copied,
            _ => Self::Modified,
        }
    }
}

/// Returns the deterministic toggle key stored in `TaskState::expanded_diff_files`.
pub fn diff_file_key(pull_number: u64, base: &str, head: &str, path: &str) -> String {
    format!("pr-{pull_number}:{base}:{head}:{path}")
}

/// Returns whether a changed file starts expanded before user toggles (non-generated files in
/// reasonably sized diffs start expanded; generated files start collapsed).
pub fn file_default_expanded(file: &ChangedFileView, total_files: usize) -> bool {
    !file.generated && total_files <= DEFAULT_EXPAND_LIMIT
}

/// Returns whether a changed file is currently expanded given `expanded_diff_files` XOR overrides.
pub fn is_file_expanded(
    task_state: &TaskState,
    pull_number: u64,
    base: &str,
    head: &str,
    file: &ChangedFileView,
    total_files: usize,
) -> bool {
    let key = diff_file_key(pull_number, base, head, &file.path);
    file_default_expanded(file, total_files) ^ task_state.expanded_diff_files.contains(&key)
}

/// Maps a wire file status string to its single-letter badge and Catppuccin Mocha tone.
pub fn status_badge_spec(status: &str, theme: &UsineTheme) -> (&'static str, Color) {
    match WireStatus::parse(status) {
        WireStatus::Added => ("A", theme.colors.run_succeeded),
        WireStatus::Deleted => ("D", theme.colors.run_failed),
        WireStatus::Renamed | WireStatus::Copied => ("R", theme.colors.mauve),
        WireStatus::Modified => ("M", theme.colors.run_active),
    }
}

/// Converts a server [`FileChangesView`] into one [`FileDiff`] per [`ChangedFileView`],
/// preserving 1-to-1 file indexing across added, modified, deleted, renamed, copied, omitted,
/// binary, empty, and truncated files.
pub fn file_changes_to_file_diffs(changes: &FileChangesView) -> Vec<FileDiff> {
    changes
        .files
        .iter()
        .map(changed_file_to_file_diff)
        .collect()
}

fn changed_file_to_file_diff(file: &ChangedFileView) -> FileDiff {
    let status = WireStatus::parse(&file.status);
    let old_path = file.old_path.as_deref().unwrap_or(&file.path);
    let new_path = file.path.as_str();

    let mut patch = String::with_capacity(file.path.len() * 2 + 128);
    patch.push_str("diff --git ");
    patch.push_str(&quote_git_path("a/", old_path));
    patch.push(' ');
    patch.push_str(&quote_git_path("b/", new_path));
    patch.push('\n');

    match status {
        WireStatus::Added => patch.push_str("new file mode 100644\n"),
        WireStatus::Deleted => patch.push_str("deleted file mode 100644\n"),
        WireStatus::Renamed => {
            patch.push_str("rename from ");
            patch.push_str(&quote_git_path("", old_path));
            patch.push('\n');
            patch.push_str("rename to ");
            patch.push_str(&quote_git_path("", new_path));
            patch.push('\n');
        }
        WireStatus::Copied => {
            patch.push_str("copy from ");
            patch.push_str(&quote_git_path("", old_path));
            patch.push('\n');
            patch.push_str("copy to ");
            patch.push_str(&quote_git_path("", new_path));
            patch.push('\n');
        }
        WireStatus::Modified => {}
    }

    match &file.patch {
        FilePatchView::Omitted => {
            let pure_move = matches!(status, WireStatus::Renamed | WireStatus::Copied)
                && file.additions == 0
                && file.deletions == 0;
            if !pure_move {
                patch.push_str("Binary files ");
                patch.push_str(&quote_git_path("a/", old_path));
                patch.push_str(" and ");
                patch.push_str(&quote_git_path("b/", new_path));
                patch.push_str(" differ\n");
            }
        }
        FilePatchView::Text { text, .. } => {
            if let Some(hunks_body) = extract_hunks(text) {
                if status == WireStatus::Added {
                    patch.push_str("--- /dev/null\n");
                } else {
                    patch.push_str("--- ");
                    patch.push_str(&quote_git_path("a/", old_path));
                    patch.push('\n');
                }
                if status == WireStatus::Deleted {
                    patch.push_str("+++ /dev/null\n");
                } else {
                    patch.push_str("+++ ");
                    patch.push_str(&quote_git_path("b/", new_path));
                    patch.push('\n');
                }
                patch.push_str(hunks_body);
                if !hunks_body.ends_with('\n') {
                    patch.push('\n');
                }
            }
        }
    }

    parse(&patch).into_iter().next().unwrap_or_else(|| {
        let old_opt = (status != WireStatus::Added).then(|| old_path.to_owned());
        let new_opt = (status != WireStatus::Deleted).then(|| new_path.to_owned());
        FileDiff::between(old_opt, new_opt, "", "")
    })
}

fn quote_git_path(prefix: &str, path: &str) -> String {
    let mut out = String::with_capacity(prefix.len() + path.len() + 4);
    out.push('"');
    out.push_str(prefix);
    for ch in path.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn extract_hunks(raw: &str) -> Option<&str> {
    let mut offset = 0usize;
    for line in raw.split_inclusive('\n') {
        if line.starts_with("@@ ") {
            return Some(&raw[offset..]);
        }
        offset += line.len();
    }
    None
}

/// Builds the Catppuccin Mocha [`DiffLook`] palette for [`DiffView`].
pub fn catppuccin_diff_look(theme: &UsineTheme) -> DiffLook {
    let c = &theme.colors;
    DiffLook::from_kit(&theme.kit)
        .bg(c.base)
        .header(c.mantle)
        .border(c.border_subtle)
        .accent(c.mauve, c.crust)
        .selection(c.mauve.alpha(0.24))
}

/// Renders the PR diff toolbar (`Unified` / `Split`, `Wrap`, `Expand all` / `Collapse all`)
/// and virtualized [`DiffView`] viewport filling the available vertical height.
#[allow(clippy::too_many_arguments)]
pub fn file_changes_view(
    state: &AppState,
    changes: &FileChangesView,
    repository: &str,
    pull_number: u64,
    scope: FileChangesScope,
    task_state: &TaskState,
    theme: &UsineTheme,
) -> El {
    let total_files = changes.files.len();
    let total_add: u64 = changes.files.iter().map(|f| f.additions).sum();
    let total_del: u64 = changes.files.iter().map(|f| f.deletions).sum();
    let count_word = if total_files == 1 { "file" } else { "files" };

    let all_entries: Vec<(usize, String, bool)> = changes
        .files
        .iter()
        .enumerate()
        .map(|(idx, f)| {
            (
                idx,
                diff_file_key(pull_number, &changes.base, &changes.head, &f.path),
                file_default_expanded(f, total_files),
            )
        })
        .collect();

    let active_mode = task_state
        .pr_diff_states
        .get(&pull_number)
        .map(DiffState::mode)
        .unwrap_or(task_state.diff_mode);
    let active_wrap = task_state
        .pr_diff_states
        .get(&pull_number)
        .map(DiffState::wrap)
        .unwrap_or(task_state.diff_wrap);

    let mode_segmented = render_mode_segmented(pull_number, active_mode, theme);
    let wrap_toggle = render_wrap_toggle(pull_number, active_wrap, theme);

    let expand_entries = all_entries.clone();
    let collapse_entries = all_entries;

    let toolbar = row()
        .key(format!("diff-summary-{pull_number}"))
        .w_full()
        .px(24.0)
        .py(8.0)
        .gap(12.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .fill(theme.colors.mantle)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .gap(10.0)
                .center_y()
                .child(icon(&icons::FILE_DIFF, 14.0).color(theme.colors.subtext0))
                .child(
                    text(format!("{total_files} {count_word} changed"))
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                )
                .child(
                    text(format!("+{total_add}"))
                        .font(theme.mono_sm())
                        .color(theme.colors.run_succeeded),
                )
                .child(
                    text(format!("-{total_del}"))
                        .font(theme.mono_sm())
                        .color(theme.colors.run_failed),
                ),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(mode_segmented)
                .child(wrap_toggle)
                .child(
                    row()
                        .gap(4.0)
                        .center_y()
                        .child(
                            Button::new("Expand all")
                                .variant(ButtonVariant::GhostMuted)
                                .control_size(ControlSize::Mini)
                                .on_press(move |s: &mut AppState| {
                                    if let Some(active) = s.active_task.as_mut() {
                                        for (idx, k, def_exp) in &expand_entries {
                                            if *def_exp {
                                                active.expanded_diff_files.remove(k);
                                            } else {
                                                active.expanded_diff_files.insert(k.clone());
                                            }
                                            if let Some(ds) =
                                                active.pr_diff_states.get_mut(&pull_number)
                                            {
                                                ds.set_collapsed(*idx, false);
                                            }
                                        }
                                    }
                                })
                                .build(&theme.kit)
                                .key(format!("diff-expand-all-{pull_number}")),
                        )
                        .child(
                            Button::new("Collapse all")
                                .variant(ButtonVariant::GhostMuted)
                                .control_size(ControlSize::Mini)
                                .on_press(move |s: &mut AppState| {
                                    if let Some(active) = s.active_task.as_mut() {
                                        for (idx, k, def_exp) in &collapse_entries {
                                            if *def_exp {
                                                active.expanded_diff_files.insert(k.clone());
                                            } else {
                                                active.expanded_diff_files.remove(k);
                                            }
                                            if let Some(ds) =
                                                active.pr_diff_states.get_mut(&pull_number)
                                            {
                                                ds.set_collapsed(*idx, true);
                                            }
                                        }
                                    }
                                })
                                .build(&theme.kit)
                                .key(format!("diff-collapse-all-{pull_number}")),
                        ),
                ),
        );

    let mut stack = col()
        .key(format!("diff-files-stack-{pull_number}"))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(toolbar);

    if changes.files_truncated {
        stack = stack.child(
            row()
                .key(format!("diff-truncated-notice-{pull_number}"))
                .w_full()
                .px(24.0)
                .py(7.0)
                .gap(8.0)
                .center_y()
                .fill(theme.colors.warning.alpha(0.08))
                .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.warning.alpha(0.28))
                .child(icon(&icons::INFO, 13.0).color(theme.colors.warning))
                .child(
                    text("GitHub limited this file list. Open the pull request on GitHub for the full list.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.warning)
                        .wrap()
                        .shrink(),
                ),
        );
    }

    if changes.files.is_empty() {
        return stack.child(
            row().w_full().padding(24.0).child(
                text("No files changed in this comparison.")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0),
            ),
        );
    }

    let cache_key = (pull_number, scope, changes.base.clone(), changes.head.clone());
    let repo_owned = repository.to_owned();
    let header_theme = theme.clone();

    let diff_view = DiffView::new(
        move |s: &AppState| {
            s.active_task
                .as_ref()
                .and_then(|ts| ts.pr_diff_states.get(&pull_number))
                .unwrap_or(&s.empty_diff_state)
        },
        move |s: &mut AppState| {
            if let Some(ts) = s.active_task.as_mut() {
                ts.pr_diff_states.entry(pull_number).or_default()
            } else {
                &mut s.empty_diff_state
            }
        },
    )
    .key(format!("pr-diff-view-{pull_number}"))
    .look(catppuccin_diff_look(theme))
    .code_font(theme.mono_table())
    .fold_row(FoldRow::Summary)
    .scroll_bar(true)
    .header_height(FILE_HEADER_HEIGHT)
    .labels(|label| match label {
        DiffLabel::BinaryFile => Some("Patch omitted (binary or too large).".to_owned()),
        _ => None,
    })
    .file_header(move |s: &AppState, file_idx: usize, collapsed: bool| {
        render_file_header(
            s,
            &cache_key,
            &repo_owned,
            pull_number,
            file_idx,
            collapsed,
            &header_theme,
        )
    })
    .build(state, &theme.kit);

    let viewport = col()
        .key(format!("pr-diff-viewport-{pull_number}"))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .focusable(true)
        .focus_on_press()
        .no_focus_ring()
        .on_key(move |s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
            s.active_task
                .as_mut()
                .and_then(|ts| ts.pr_diff_states.get_mut(&pull_number))
                .is_some_and(|ds| ds.key(ev, tx))
        })
        .child(diff_view);

    stack.child(viewport)
}

fn render_mode_segmented(pull_number: u64, active: DiffMode, theme: &UsineTheme) -> El {
    let modes = [
        (DiffMode::Unified, "Unified", "unified"),
        (DiffMode::Split, "Split", "split"),
    ];
    let mut seg = row()
        .key(format!("diff-mode-switch-{pull_number}"))
        .padding(2.0)
        .gap(2.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle);

    for (mode, label, suffix) in modes {
        let selected = active == mode;
        seg = seg.child(
            row()
                .key(format!("diff-mode-{suffix}-{pull_number}"))
                .role("button")
                .a11y_selected(selected)
                .h(22.0)
                .px(8.0)
                .center()
                .radius(4.0)
                .fill(if selected {
                    theme.colors.mauve.alpha(0.16)
                } else {
                    Color::TRANSPARENT
                })
                .hover(if selected {
                    theme.colors.mauve.alpha(0.22)
                } else {
                    theme.colors.surface0.alpha(0.65)
                })
                .cursor(Cursor::Pointer)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    if let Some(active_task) = s.active_task.as_mut() {
                        active_task.diff_mode = mode;
                        for ds in active_task.pr_diff_states.values_mut() {
                            ds.set_mode(mode);
                        }
                        tx.animated();
                    }
                })
                .child(
                    text(label)
                        .font(TextStyle::new(
                            11.5,
                            if selected { 600.0 } else { 400.0 },
                        )
                        .lh(14.0))
                        .color(if selected {
                            theme.colors.mauve
                        } else {
                            theme.colors.subtext0
                        }),
                ),
        );
    }

    seg
}

fn render_wrap_toggle(pull_number: u64, wrap: bool, theme: &UsineTheme) -> El {
    row()
        .key(format!("diff-wrap-toggle-{pull_number}"))
        .role("button")
        .a11y_selected(wrap)
        .h(26.0)
        .px(9.0)
        .center()
        .radius(theme.kit.radius.sm)
        .fill(if wrap {
            theme.colors.mauve.alpha(0.16)
        } else {
            theme.colors.base
        })
        .border(
            1.0,
            if wrap {
                theme.colors.mauve.alpha(0.45)
            } else {
                theme.colors.border_subtle
            },
        )
        .hover(if wrap {
            theme.colors.mauve.alpha(0.22)
        } else {
            theme.colors.surface0.alpha(0.65)
        })
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(active_task) = s.active_task.as_mut() {
                let next = !active_task.diff_wrap;
                active_task.diff_wrap = next;
                for ds in active_task.pr_diff_states.values_mut() {
                    ds.set_wrap(next);
                }
            }
        })
        .child(
            text("Wrap")
                .font(TextStyle::new(11.5, if wrap { 600.0 } else { 400.0 }).lh(14.0))
                .color(if wrap {
                    theme.colors.mauve
                } else {
                    theme.colors.subtext0
                }),
        )
}

#[allow(clippy::too_many_arguments)]
fn render_file_header(
    state: &AppState,
    cache_key: &(u64, FileChangesScope, String, String),
    repository: &str,
    pull_number: u64,
    file_idx: usize,
    collapsed: bool,
    theme: &UsineTheme,
) -> El {
    let changes_opt = state
        .active_task
        .as_ref()
        .and_then(|ts| ts.pr_files.get(cache_key))
        .and_then(|c| c.data.as_ref());
    let file_opt = changes_opt.and_then(|d| d.files.get(file_idx));

    let (
        path,
        path_label,
        status,
        additions,
        deletions,
        is_test,
        is_generated,
        is_truncated,
        has_text_patch,
        toggle_key,
        default_expanded,
        github_url,
    ) = if let (Some(changes), Some(file)) = (changes_opt, file_opt) {
        let total_files = changes.files.len();
        let label = match &file.old_path {
            Some(old) if old != &file.path => format!("{old} → {}", file.path),
            _ => file.path.clone(),
        };
        let blob_ref = match WireStatus::parse(&file.status) {
            WireStatus::Deleted => changes.base.as_str(),
            _ => changes.head.as_str(),
        };
        let url = format!("https://github.com/{repository}/blob/{blob_ref}/{}", file.path);
        let (is_truncated, has_text_patch) = match &file.patch {
            FilePatchView::Text { truncated, .. } => (*truncated, true),
            FilePatchView::Omitted => (false, false),
        };
        (
            file.path.clone(),
            label,
            file.status.clone(),
            file.additions,
            file.deletions,
            file.test,
            file.generated,
            is_truncated,
            has_text_patch,
            diff_file_key(pull_number, &changes.base, &changes.head, &file.path),
            file_default_expanded(file, total_files),
            Some(url),
        )
    } else if let Some(diff_file) = state
        .active_task
        .as_ref()
        .and_then(|ts| ts.pr_diff_states.get(&pull_number))
        .and_then(|ds| ds.files().get(file_idx))
    {
        let p = diff_file.path().to_owned();
        let st = match diff_file.status {
            rune_kit::diff::FileStatus::Added => "added",
            rune_kit::diff::FileStatus::Deleted => "deleted",
            rune_kit::diff::FileStatus::Renamed | rune_kit::diff::FileStatus::Copied => "renamed",
            rune_kit::diff::FileStatus::Modified => "modified",
        };
        (
            p.clone(),
            p,
            st.to_owned(),
            diff_file.additions() as u64,
            diff_file.deletions() as u64,
            false,
            false,
            false,
            !diff_file.hunks.is_empty(),
            String::new(),
            true,
            None,
        )
    } else {
        return row()
            .w_full()
            .h(FILE_HEADER_HEIGHT)
            .fill(theme.colors.mantle);
    };

    let (badge_letter, badge_tone) = status_badge_spec(&status, theme);
    let status_pill = row()
        .h(18.0)
        .w(20.0)
        .shrink_by(0.0)
        .center()
        .radius(4.0)
        .fill(badge_tone.alpha(0.14))
        .border(1.0, badge_tone.alpha(0.35))
        .child(
            text(badge_letter)
                .font(theme.mono_sm())
                .color(badge_tone),
        );

    let mut left = row()
        .key(format!("diff-file-header-{pull_number}-{file_idx}"))
        .role("button")
        .expanded(!collapsed)
        .h_full()
        .gap(8.0)
        .center_y()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .cursor(Cursor::Pointer)
        .hover(theme.colors.surface0.alpha(0.45))
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            let next_collapsed = !collapsed;
            if let Some(active) = s.active_task.as_mut() {
                if !toggle_key.is_empty() {
                    let want_expanded = !next_collapsed;
                    if want_expanded == default_expanded {
                        active.expanded_diff_files.remove(&toggle_key);
                    } else {
                        active.expanded_diff_files.insert(toggle_key.clone());
                    }
                }
                if let Some(ds) = active.pr_diff_states.get_mut(&pull_number) {
                    ds.set_collapsed(file_idx, next_collapsed);
                    if next_collapsed && ds.visible_file() == file_idx {
                        ds.scroll_to_file(file_idx, tx);
                    }
                }
            }
        })
        .child(
            icon(
                if collapsed {
                    &icons::CHEVRON_RIGHT
                } else {
                    &icons::CHEVRON_DOWN
                },
                13.0,
            )
            .color(theme.colors.subtext0),
        )
        .child(status_pill)
        .child(
            text(path_label)
                .font(theme.mono_sm())
                .color(theme.colors.text)
                .truncate()
                .shrink(),
        );

    if is_test {
        left = left.child(tag_pill("test", theme.colors.sapphire, theme));
    }
    if is_generated {
        left = left.child(tag_pill("generated", theme.colors.subtext0, theme));
    }
    if is_truncated {
        left = left.child(tag_pill("truncated", theme.colors.warning, theme));
    }
    if !collapsed && has_text_patch {
        left = left.child(
            el().key(format!("diff-patch-{pull_number}-{file_idx}"))
                .size(0.0, 0.0)
                .a11y_hidden(),
        );
    }

    let copy_path = path.clone();
    let mut right = row()
        .gap(6.0)
        .center_y()
        .shrink_by(0.0)
        .child(
            text(format!("+{additions}"))
                .font(theme.mono_sm())
                .color(theme.colors.run_succeeded),
        )
        .child(
            text(format!("-{deletions}"))
                .font(theme.mono_sm())
                .color(theme.colors.run_failed),
        )
        .child(
            IconButton::new(&icons::COPY)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Mini)
                .label(format!("Copy path {path}"))
                .help("Copy file path")
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    tx.copy(copy_path.clone());
                    s.push_toast("Copied file path to clipboard", false);
                })
                .build(&theme.kit)
                .key(format!("diff-file-copy-{pull_number}-{file_idx}")),
        );

    if let Some(url) = github_url {
        right = right.child(
            IconButton::new(&icons::EXTERNAL)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Mini)
                .label(format!("Open {path} on GitHub"))
                .help("Open file on GitHub")
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &url, tx);
                })
                .build(&theme.kit)
                .key(format!("diff-file-github-{pull_number}-{file_idx}")),
        );
    }

    row()
        .w_full()
        .h(FILE_HEADER_HEIGHT)
        .px(16.0)
        .gap(10.0)
        .center_y()
        .justify_between()
        .fill(theme.colors.mantle)
        .border_sides(
            [if file_idx > 0 { 1.0 } else { 0.0 }, 0.0, 1.0, 0.0],
            theme.colors.border_subtle,
        )
        .child(left)
        .child(right)
}

fn tag_pill(label: &str, tone: Color, theme: &UsineTheme) -> El {
    row()
        .h(18.0)
        .px(6.0)
        .shrink_by(0.0)
        .center_y()
        .radius(999.0)
        .fill(tone.alpha(0.14))
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(tone),
        )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Key, KeyEvent, Mods, Runtime};
    use rune_kit::diff::{DiffMode, FileStatus};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{ChangedFileView, FileChangesView, FilePatchView};

    use super::file_changes_to_file_diffs;
    use crate::state::{AppState, scenes};
    use crate::ui::{on_key, view as app_view};

    fn build_files_scene() -> Runtime<AppState> {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-diff-test"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == "task-files")
            .expect("task-files scene should exist");
        setup_fn(&mut state);

        let mut rt = Runtime::new(state, app_view, (1440.0, 920.0), Env::new(true, 1.0));
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt
    }

    fn click_key(rt: &mut Runtime<AppState>, key: &str) {
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let (x, y) = rt
            .find(key)
            .unwrap_or_else(|| panic!("expected key `{key}` to be mounted"));
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    #[test]
    fn converter_preserves_all_statuses_omitted_truncated_and_special_paths() {
        let changes = FileChangesView {
            base: "main".to_owned(),
            head: "feat/diff".to_owned(),
            files_truncated: false,
            total: Some(6),
            next_offset: None,
            files: vec![
                ChangedFileView {
                    path: "src/with space/mod.rs".to_owned(),
                    old_path: None,
                    status: "modified".to_owned(),
                    additions: 1,
                    deletions: 1,
                    patch: FilePatchView::Text {
                        text: "@@ -1,2 +1,2 @@\n fn keep() {}\n-let a = 1;\n+let a = 2;\n"
                            .to_owned(),
                        truncated: false,
                    },
                    test: false,
                    generated: false,
                },
                ChangedFileView {
                    path: "src/added.rs".to_owned(),
                    old_path: None,
                    status: "added".to_owned(),
                    additions: 2,
                    deletions: 0,
                    patch: FilePatchView::Text {
                        text: "@@ -0,0 +1,2 @@\n+pub fn hi() {}\n+pub fn bye() {}\n".to_owned(),
                        truncated: false,
                    },
                    test: true,
                    generated: false,
                },
                ChangedFileView {
                    path: "src/deleted.rs".to_owned(),
                    old_path: None,
                    status: "removed".to_owned(),
                    additions: 0,
                    deletions: 1,
                    patch: FilePatchView::Text {
                        text: "@@ -1,1 +0,0 @@\n-old();\n".to_owned(),
                        truncated: false,
                    },
                    test: false,
                    generated: false,
                },
                ChangedFileView {
                    path: "src/new_name.rs".to_owned(),
                    old_path: Some("src/old_name.rs".to_owned()),
                    status: "renamed".to_owned(),
                    additions: 0,
                    deletions: 0,
                    patch: FilePatchView::Omitted,
                    test: false,
                    generated: false,
                },
                ChangedFileView {
                    path: "assets/logo.png".to_owned(),
                    old_path: None,
                    status: "modified".to_owned(),
                    additions: 10,
                    deletions: 2,
                    patch: FilePatchView::Omitted,
                    test: false,
                    generated: false,
                },
                ChangedFileView {
                    path: "src/big_truncated.rs".to_owned(),
                    old_path: None,
                    status: "modified".to_owned(),
                    additions: 500,
                    deletions: 10,
                    patch: FilePatchView::Text {
                        text: "@@ -1,100 +1,100 @@\n-old_line();\n+new_line();".to_owned(),
                        truncated: true,
                    },
                    test: false,
                    generated: false,
                },
            ],
        };

        let diffs = file_changes_to_file_diffs(&changes);
        assert_eq!(diffs.len(), 6);

        assert_eq!(diffs[0].status, FileStatus::Modified);
        assert_eq!(diffs[0].path(), "src/with space/mod.rs");
        assert_eq!(diffs[0].hunks.len(), 1);
        assert_eq!(diffs[0].additions(), 1);
        assert_eq!(diffs[0].deletions(), 1);

        assert_eq!(diffs[1].status, FileStatus::Added);
        assert_eq!(diffs[1].old_path, None);
        assert_eq!(diffs[1].new_path.as_deref(), Some("src/added.rs"));
        assert_eq!(diffs[1].additions(), 2);

        assert_eq!(diffs[2].status, FileStatus::Deleted);
        assert_eq!(diffs[2].old_path.as_deref(), Some("src/deleted.rs"));
        assert_eq!(diffs[2].new_path, None);
        assert_eq!(diffs[2].deletions(), 1);

        assert_eq!(diffs[3].status, FileStatus::Renamed);
        assert_eq!(diffs[3].old_path.as_deref(), Some("src/old_name.rs"));
        assert_eq!(diffs[3].new_path.as_deref(), Some("src/new_name.rs"));
        assert!(!diffs[3].binary);
        assert!(diffs[3].hunks.is_empty());

        assert!(diffs[4].binary);
        assert!(diffs[4].hunks.is_empty());

        assert_eq!(diffs[5].status, FileStatus::Modified);
        assert_eq!(diffs[5].hunks.len(), 1);
        assert_eq!(diffs[5].additions(), 1);
        assert_eq!(diffs[5].deletions(), 1);
    }

    #[test]
    fn task_files_scene_renders_bounded_diff_view_with_unified_split_wrap_collapse_and_keys() {
        let mut rt = build_files_scene();

        // Bounded full-height DiffView viewport (not inside unbounded page_scroll).
        assert!(rt.find("task-detail-files-layout").is_some());
        let vp_rect = rt
            .presented("pr-diff-viewport-188")
            .expect("DiffView viewport must be mounted")
            .0;
        assert!(
            vp_rect[3] > 300.0 && vp_rect[3] < 920.0,
            "DiffView viewport must have positive bounded height, got {vp_rect:?}"
        );
        assert!(rt.find("pr-diff-view-188").is_some());

        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "3 files changed"));
        assert!(texts.iter().any(|t| t.contains("self.events.extend(incoming);")));
        assert!(texts.iter().any(|t| t == "Cargo.lock"));

        // Cargo.lock (generated, index 2) starts collapsed in DiffState.
        {
            let ds = rt
                .state
                .active_task
                .as_ref()
                .unwrap()
                .pr_diff_states
                .get(&188)
                .unwrap();
            assert_eq!(ds.mode(), DiffMode::Unified);
            assert!(!ds.wrap());
            assert!(!ds.collapsed(0));
            assert!(!ds.collapsed(1));
            assert!(ds.collapsed(2));
        }

        // Switch Unified -> Split mode.
        click_key(&mut rt, "diff-mode-split-188");
        {
            let ts = rt.state.active_task.as_ref().unwrap();
            assert_eq!(ts.diff_mode, DiffMode::Split);
            assert_eq!(ts.pr_diff_states.get(&188).unwrap().mode(), DiffMode::Split);
        }
        // Split mode still shows the modified lines cleanly.
        assert!(
            collect_text(&rt)
                .iter()
                .any(|t| t.contains("self.events.extend(incoming);"))
        );

        // Toggle Wrap lines on and off.
        click_key(&mut rt, "diff-wrap-toggle-188");
        {
            let ts = rt.state.active_task.as_ref().unwrap();
            assert!(ts.diff_wrap);
            assert!(ts.pr_diff_states.get(&188).unwrap().wrap());
        }

        // Expand all -> Cargo.lock expands and renders its omitted-patch notice.
        click_key(&mut rt, "diff-expand-all-188");
        {
            let ds = rt
                .state
                .active_task
                .as_ref()
                .unwrap()
                .pr_diff_states
                .get(&188)
                .unwrap();
            assert!(!ds.collapsed(2));
        }
        assert!(
            collect_text(&rt)
                .iter()
                .any(|t| t == "Patch omitted (binary or too large).")
        );

        // Collapse all -> every file collapses.
        click_key(&mut rt, "diff-collapse-all-188");
        {
            let ds = rt
                .state
                .active_task
                .as_ref()
                .unwrap()
                .pr_diff_states
                .get(&188)
                .unwrap();
            assert!(ds.collapsed(0));
            assert!(ds.collapsed(1));
            assert!(ds.collapsed(2));
        }

        // Expand back & switch to Unified, then verify click-to-focus on the diff viewport.
        click_key(&mut rt, "diff-expand-all-188");
        click_key(&mut rt, "diff-mode-unified-188");
        click_key(&mut rt, "pr-diff-viewport-188");
        assert!(
            rt.elements()
                .into_iter()
                .any(|e| e.key.as_deref() == Some("pr-diff-viewport-188") && e.focused),
            "clicking the diff viewport must focus it for keyboard navigation"
        );
    }

    #[test]
    fn diff_view_keyboard_navigation_and_selection_copy_work_on_scrollable_diff() {
        use rune_kit::diff::{LineRange, LineRef, Side};
        use usine_rune_core::api::types::FileChangesScope;
        use usine_rune_core::commands::BackendEvent;

        let mut rt = build_files_scene();
        // Deliver two tall files (~1,800 pt total) so the virtualized DiffView scrolls cleanly.
        let make_patch = |prefix: &str| {
            let mut body = String::from("@@ -1,42 +1,42 @@ fn sample() {\n");
            for i in 1..=40 {
                body.push_str(&format!(" let {prefix}_ctx_{i} = {i};\n"));
            }
            body.push_str(&format!("-let {prefix}_old = 1;\n+let {prefix}_new = 2;\n"));
            body
        };
        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::PullRequestFilesLoaded {
                repository: "acme/core".to_owned(),
                pull_number: 188,
                scope: FileChangesScope::PullRequestFiles,
                base: "main".to_owned(),
                head: "feat/sse-tail".to_owned(),
                stale_head: false,
                result: Ok(FileChangesView {
                    base: "main".to_owned(),
                    head: "feat/sse-tail".to_owned(),
                    files_truncated: false,
                    total: Some(2),
                    next_offset: None,
                    files: vec![
                        ChangedFileView {
                            path: "src/alpha.rs".to_owned(),
                            old_path: None,
                            status: "modified".to_owned(),
                            additions: 1,
                            deletions: 1,
                            patch: FilePatchView::Text {
                                text: make_patch("alpha"),
                                truncated: false,
                            },
                            test: false,
                            generated: false,
                        },
                        ChangedFileView {
                            path: "src/beta.rs".to_owned(),
                            old_path: None,
                            status: "modified".to_owned(),
                            additions: 1,
                            deletions: 1,
                            patch: FilePatchView::Text {
                                text: make_patch("beta"),
                                truncated: false,
                            },
                            test: false,
                            generated: false,
                        },
                    ],
                }),
            },
            &mut tx,
        );
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Select a changed line in file 0 and verify Cmd-C copies it, Escape clears it, and
        // `]` / `[` jump between files in the virtualized scroll viewport.
        if let Some(ds) = rt
            .state
            .active_task
            .as_mut()
            .and_then(|ts| ts.pr_diff_states.get_mut(&188))
        {
            ds.set_selection(Some(LineRange::line(0, LineRef::new(Side::New, 41))));
        }
        click_key(&mut rt, "pr-diff-viewport-188");

        rt.key(KeyEvent {
            key: Key::Command('c'),
            mods: Mods {
                cmd: true,
                ..Mods::default()
            },
        });
        rt.frame(1.0 / 60.0);
        assert_eq!(
            clipboard.text().as_deref().map(String::as_str),
            Some("let alpha_new = 2;")
        );

        rt.key(KeyEvent::from(Key::Escape));
        rt.frame(1.0 / 60.0);
        assert!(
            rt.state
                .active_task
                .as_ref()
                .unwrap()
                .pr_diff_states
                .get(&188)
                .unwrap()
                .selection()
                .is_none()
        );

        rt.key(KeyEvent {
            key: Key::Text("]".into()),
            mods: Mods::default(),
        });
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state
                .active_task
                .as_ref()
                .unwrap()
                .pr_diff_states
                .get(&188)
                .unwrap()
                .visible_file(),
            1
        );

        rt.key(KeyEvent {
            key: Key::Text("[".into()),
            mods: Mods::default(),
        });
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state
                .active_task
                .as_ref()
                .unwrap()
                .pr_diff_states
                .get(&188)
                .unwrap()
                .visible_file(),
            0
        );
    }
}
