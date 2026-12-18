use super::{
    FILE_HEADER_HEIGHT, WireStatus, diff_file_key, file_default_expanded, status_badge_spec,
};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::open_external_url;
use rune::{Color, Cursor, El, Tx, el, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{FileChangesScope, FilePatchView};

#[allow(clippy::too_many_arguments)]
pub(super) fn render_file_header(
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
