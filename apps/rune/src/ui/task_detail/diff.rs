//! Virtualized native GPU diff viewer for the PR `Files` tab, backed by `rune_kit::diff::DiffView`.

mod comment_list;
mod comments;
mod header;
pub(super) mod review;

use std::rc::Rc;

use crate::commands::diff::viewport as viewport_key;
use crate::commands::ids;
use crate::state::review::ReviewPlan;
use crate::state::{AppState, TaskState};
use crate::theme::{UsineTheme, icons, painted, tone_border};
use crate::ui::components::code_lines::syntax_theme;
use crate::ui::components::compact_empty_state;
use header::render_file_header;
use rune::{Cursor, El, KeyEvent, Tx, col, icon, row, text};
use rune_kit::diff::{
    DiffLabel, DiffLook, DiffMode, DiffState, DiffView, FileDiff, FoldRow, parse,
};
use rune_kit::{Button, ButtonVariant, ControlSize, SegmentedControl};
use usine_rune_core::api::types::{
    ChangedFileView, FileChangesScope, FileChangesView, FilePatchView,
};
use usine_rune_core::walkthrough::FileStatus;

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

    /// The status in a walkthrough, which has no copied files.
    fn mark(self) -> FileStatus {
        match self {
            Self::Added => FileStatus::A,
            Self::Deleted => FileStatus::D,
            Self::Renamed | Self::Copied => FileStatus::R,
            Self::Modified => FileStatus::M,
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

/// Builds the themed [`DiffLook`] palette for [`DiffView`].
pub fn diff_look(theme: &UsineTheme) -> DiffLook {
    let c = &theme.colors;
    DiffLook::from_kit(&theme.detail_kit())
        .added_number(theme.ink(c.run_succeeded))
        .removed_number(theme.ink(c.run_failed))
        .bg(c.canvas)
        .gap(painted(c.info.alpha(0.07), c.canvas))
        .header(c.panel)
        .border(c.border_subtle)
        .accent(c.accent, c.ink_on_accent)
        .selection(c.accent.alpha(0.24))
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
    plan: Rc<ReviewPlan>,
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
        .fill(theme.colors.panel)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .gap(12.0)
                .center_y()
                .child(icon(&icons::FILE_DIFF, 14.0).color(theme.colors.text_muted))
                .child(
                    text(format!("{total_files} {count_word} changed"))
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                )
                .child(
                    text(format!("+{total_add}"))
                        .font(theme.mono_sm())
                        .color(theme.ink(theme.colors.run_succeeded)),
                )
                .child(
                    text(format!("-{total_del}"))
                        .font(theme.mono_sm())
                        .color(theme.ink(theme.colors.run_failed)),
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
                                .control_size(ControlSize::Small)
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
                                .control_size(ControlSize::Small)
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
                )
                .children(comment_list::buttons(state, &plan, theme)),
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
                .py(6.0)
                .gap(8.0)
                .center_y()
                .fill(theme.colors.warning.alpha(0.08))
                .border_sides([0.0, 0.0, 1.0, 0.0], tone_border(theme.colors.warning))
                .child(icon(&icons::INFO, 13.0).color(theme.colors.warning))
                .child(
                    text("GitHub limited this file list. Open the pull request on GitHub for the full list.")
                        .font(theme.kit.ty.small)
                        .color(theme.ink(theme.colors.warning))
                        .wrap()
                        .shrink(),
                ),
        );
    }

    if changes.files.is_empty() {
        return stack.child(row().w_full().padding(24.0).child(compact_empty_state(
            "No files changed in this comparison.",
            theme,
        )));
    }

    let cache_key = (
        pull_number,
        scope,
        changes.base.clone(),
        changes.head.clone(),
    );
    let can_comment = !plan.destinations.is_empty();
    let repo_owned = repository.to_owned();
    let header_theme = theme.clone();
    let review_theme = theme.clone();

    let diff_view = DiffView::new(
        move |s: &AppState| {
            s.active_task
                .as_ref()
                .and_then(|ts| ts.pr_diff_states.get(&pull_number))
                .unwrap_or(&s.empty_diff_state)
        },
        // The diff also asks for its state whenever other rows come in sight.
        move |s: &mut AppState| {
            s.offsets().diff_moved();
            if let Some(ts) = s.active_task.as_mut() {
                ts.pr_diff_states.entry(pull_number).or_default()
            } else {
                &mut s.empty_diff_state
            }
        },
    )
    .key(super::files::diff_key(task_state, pull_number))
    .look(diff_look(theme))
    .syntax_theme(syntax_theme(theme))
    .code_font(theme.mono_table())
    .fold_row(FoldRow::Summary)
    .scroll_bar_styled(theme.scroll_bar())
    .header_height(FILE_HEADER_HEIGHT)
    .labels(|label| match label {
        DiffLabel::CommentLine => Some("Add comment".into()),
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
    .annotation(move |s, annotation| review::annotation(s, &annotation.id, &plan, &review_theme))
    .on_select(move |_, _, tx| tx.focus(viewport_key(pull_number), false));
    let diff_view = if can_comment {
        diff_view.on_comment(move |s: &mut AppState, range, tx| {
            let task = s.active_task.as_mut();
            if let Some(diff) = task.and_then(|task| task.pr_diff_states.get_mut(&pull_number)) {
                diff.set_selection(Some(range));
            }
            s.run_command(ids::DIFF_COMMENT, tx);
        })
    } else {
        diff_view
    }
    .build(state, &theme.kit);

    let viewport = col()
        .key(viewport_key(pull_number))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .focusable(true)
        .focus_on_press()
        .no_focus_ring()
        .on_key(move |s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
            if ev.key == rune::Key::Escape && s.dismiss_review() {
                return true;
            }
            s.active_task
                .as_mut()
                .and_then(|ts| ts.pr_diff_states.get_mut(&pull_number))
                .is_some_and(|ds| ds.key(ev, tx))
        })
        .child(diff_view);

    stack.child(viewport)
}

fn render_mode_segmented(pull_number: u64, active: DiffMode, theme: &UsineTheme) -> El {
    let modes = [DiffMode::Unified, DiffMode::Split];
    SegmentedControl::new(
        &["Unified", "Split"],
        modes.iter().position(|&mode| mode == active),
    )
    .label("Diff mode")
    .fit()
    .on_pick(move |s: &mut AppState, index, tx| {
        if let Some(task) = s.active_task.as_mut() {
            let mode = modes[index];
            task.diff_mode = mode;
            for diff in task.pr_diff_states.values_mut() {
                diff.set_mode(mode);
            }
            tx.animated();
        }
    })
    .build(&theme.segmented_kit())
    .key(format!("diff-mode-switch-{pull_number}"))
}

fn render_wrap_toggle(pull_number: u64, wrap: bool, theme: &UsineTheme) -> El {
    row()
        .key(format!("diff-wrap-toggle-{pull_number}"))
        .role("button")
        .a11y_selected(wrap)
        .h(28.0)
        .px(8.0)
        .center()
        .radius(theme.kit.radius.sm)
        .fill(if wrap {
            theme.colors.accent.alpha(0.16)
        } else {
            theme.colors.canvas
        })
        .border(
            1.0,
            if wrap {
                tone_border(theme.colors.accent)
            } else {
                theme.colors.border_subtle
            },
        )
        .hover_fill(if wrap {
            theme.colors.accent.alpha(0.20)
        } else {
            theme.colors.hover_subtle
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
                .font(if wrap {
                    theme.kit.ty.small_medium
                } else {
                    theme.kit.ty.small
                })
                .color(if wrap {
                    theme.ink(theme.colors.accent)
                } else {
                    theme.colors.text_muted
                }),
        )
}

#[cfg(test)]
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
        assert!(
            texts
                .iter()
                .any(|t| t.contains("self.events.extend(incoming);"))
        );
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
        click_key(&mut rt, "diff-mode-switch-188/segment1");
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
        click_key(&mut rt, "diff-mode-switch-188/segment0");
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
        use usine_rune_core::commands::{BackendEvent, FileComparison, TaskKey};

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
                comparison: FileComparison {
                    task: TaskKey {
                        repository: "acme/core".to_owned(),
                        number: 142,
                    },
                    repository: "acme/core".to_owned(),
                    pull_number: 188,
                    scope: FileChangesScope::PullRequestFiles,
                    base: "main".to_owned(),
                    head: "a91f4c82d1b20e31".to_owned(),
                },
                stale_head: false,
                result: Ok(FileChangesView {
                    base: "main".to_owned(),
                    head: "a91f4c82d1b20e31".to_owned(),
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
