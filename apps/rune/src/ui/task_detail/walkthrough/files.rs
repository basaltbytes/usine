//! Interactive `FileBrowser` block with collapsible groups, 5-square `ChangeBar`,
//! `Unified` / `Split` diff views, word-diff highlights, lazy blob context expansion,
//! and persisted `Viewed` checkboxes.

mod diff;
mod rows;

use crate::ui::components::inset_header_corners;
use rune::{Color, Cursor, El, TextStyle, Tx, col, el, icon, row, text};
use std::collections::HashMap;
use usine_rune_core::walkthrough::{
    ContentOmission, FileGroup, FileStatus, WalkthroughFile, WalkthroughFileDiff, is_file_reviewed,
};

use crate::state::{AppState, BlobLoadCache};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::task_detail::outputs;
use crate::ui::task_detail::walkthrough::{
    WalkthroughCtx, file_status_tone, inline, jump_to_section, toggle_file_reviewed,
};
use diff::render_expanded_diff;

/// Renders a `Block::Files` browser card with optional groups and ungrouped paths.
pub fn render_files_block(
    ctx: &WalkthroughCtx<'_>,
    section_id: &str,
    paths: &[String],
    groups: &[FileGroup],
    block_key: &str,
) -> El {
    let theme = ctx.theme;
    let by_path: HashMap<&str, &WalkthroughFile> = ctx
        .payload
        .files
        .iter()
        .map(|f| (f.path.as_str(), f))
        .collect();

    let all_listed: Vec<&str> = groups
        .iter()
        .flat_map(|g| g.paths.iter().map(String::as_str))
        .chain(paths.iter().map(String::as_str))
        .collect();

    let mut total_files = 0usize;
    let mut total_add = 0u64;
    let mut total_del = 0u64;
    for path in &all_listed {
        if let Some(file) = by_path.get(path) {
            total_files += 1;
            total_add += file.additions;
            total_del += file.deletions;
        }
    }

    let summary_header = row()
        .key(format!("{block_key}-summary"))
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(8.0)
        .center_y()
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.mantle)
        .child(icon(&icons::FILE_DIFF, 14.0).color(theme.colors.subtext0))
        .child(
            text(ctx.strings.files_header(total_files, total_add, total_del))
                .font(theme.tabular_sm())
                .color(theme.colors.text),
        );

    let mut card = col()
        .key(block_key)
        .w_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border_layout()
        .border(1.0, theme.colors.border_subtle)
        .child(summary_header);

    // Collapsible file groups first (default collapsed).
    for (g_idx, group) in groups.iter().enumerate() {
        let group_key = format!("{block_key}:group:{g_idx}");
        let is_open = ctx
            .task_state
            .walkthrough
            .expanded_file_groups
            .contains(&group_key);

        let mut g_add = 0u64;
        let mut g_del = 0u64;
        for path in &group.paths {
            if let Some(f) = by_path.get(path.as_str()) {
                g_add += f.additions;
                g_del += f.deletions;
            }
        }

        let toggle_key = group_key.clone();
        let group_header = row()
            .key(format!("{block_key}-group-{g_idx}"))
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(8.0)
            .center_y()
            .justify_between()
            .fill(theme.colors.mantle.alpha(0.75))
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .hover(theme.colors.surface0.alpha(0.55))
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut AppState| {
                if let Some(active) = s.active_task.as_mut()
                    && !active.walkthrough.expanded_file_groups.remove(&toggle_key)
                {
                    active
                        .walkthrough
                        .expanded_file_groups
                        .insert(toggle_key.clone());
                }
            })
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(
                        icon(
                            if is_open {
                                &icons::CHEVRON_DOWN
                            } else {
                                &icons::CHEVRON_RIGHT
                            },
                            13.0,
                        )
                        .color(theme.colors.subtext0),
                    )
                    .child(
                        text(group.label.clone())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text)
                            .truncate(),
                    )
                    .child(
                        row()
                            .h(18.0)
                            .px(6.0)
                            .center()
                            .radius(999.0)
                            .fill(theme.colors.surface0)
                            .child(
                                text(group.paths.len().to_string())
                                    .font(theme.tabular_xs())
                                    .color(theme.colors.subtext0),
                            ),
                    ),
            )
            .child(
                row()
                    .gap(6.0)
                    .center_y()
                    .child(
                        text(format!("+{g_add}"))
                            .font(theme.mono_sm())
                            .color(theme.colors.run_succeeded),
                    )
                    .child(
                        text(format!("−{g_del}"))
                            .font(theme.mono_sm())
                            .color(theme.colors.run_failed),
                    ),
            );

        card = card.child(group_header);

        if is_open {
            for (p_idx, path) in group.paths.iter().enumerate() {
                let file_key = format!("{block_key}:g{g_idx}:{p_idx}:{path}");
                card = card.child(render_entry_slot(
                    ctx,
                    section_id,
                    path,
                    by_path.get(path.as_str()).copied(),
                    &file_key,
                ));
            }
        }
    }

    // Ungrouped file paths.
    for (p_idx, path) in paths.iter().enumerate() {
        let file_key = format!("{block_key}:p{p_idx}:{path}");
        card = card.child(render_entry_slot(
            ctx,
            section_id,
            path,
            by_path.get(path.as_str()).copied(),
            &file_key,
        ));
    }

    card
}

fn render_entry_slot(
    ctx: &WalkthroughCtx<'_>,
    section_id: &str,
    path: &str,
    entry: Option<&WalkthroughFile>,
    file_key: &str,
) -> El {
    let theme = ctx.theme;
    let Some(file) = entry else {
        return row()
            .key(file_key)
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(8.0)
            .center_y()
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(icon(&icons::INFO, 13.0).color(theme.colors.overlay0))
            .child(
                text(ctx.strings.missing_file_notice(path))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap()
                    .shrink(),
            );
    };

    render_entry_row(ctx, section_id, file, file_key)
}

fn split_dir_and_name(path: &str) -> (&str, &str) {
    match path.rsplit_once('/') {
        Some((dir, name)) => (dir, name),
        None => ("", path),
    }
}

fn change_bar(additions: u64, deletions: u64, theme: &UsineTheme) -> El {
    let total = additions.saturating_add(deletions);
    let green = if total == 0 {
        0usize
    } else {
        ((additions as f64 / total as f64) * 5.0).round() as usize
    };
    let mut bar = row().gap(2.0).center_y();
    for idx in 0..5usize {
        let color = if total == 0 {
            theme.colors.surface1
        } else if idx < green {
            theme.colors.run_succeeded
        } else {
            theme.colors.run_failed
        };
        bar = bar.child(el().size(8.0, 8.0).radius(crate::theme::RADIUS_XXS).fill(color));
    }
    bar
}

/// Returns the git blob SHA to lazily fetch (or retry) for `file` in O(1), without patching or
/// resolving full file contents on collapsed rows.
pub fn pending_blob_sha(
    file: &WalkthroughFile,
    blobs: &HashMap<String, BlobLoadCache>,
) -> Option<String> {
    if !matches!(file.status, FileStatus::M | FileStatus::R) {
        return None;
    }
    let Some(WalkthroughFileDiff::Omitted {
        new_blob: Some(sha),
        ..
    }) = &file.diff
    else {
        return None;
    };
    if blobs.get(sha).is_some_and(|b| b.text.is_some()) {
        None
    } else {
        Some(sha.clone())
    }
}

fn render_entry_row(
    ctx: &WalkthroughCtx<'_>,
    section_id: &str,
    file: &WalkthroughFile,
    file_key: &str,
) -> El {
    let theme = ctx.theme;
    let is_open = ctx.task_state.walkthrough.expanded_files.contains(file_key);
    let viewed = is_file_reviewed(ctx.review, section_id, &file.path);
    let tone = file_status_tone(file.status, theme);
    let (dir, filename) = split_dir_and_name(&file.path);

    let is_generated = matches!(
        file.diff,
        Some(WalkthroughFileDiff::Omitted {
            content_omitted: ContentOmission::Generated,
            ..
        })
    );

    let loadable_blob = pending_blob_sha(file, &ctx.task_state.walkthrough.file_blobs);

    let status_pill = row()
        .size(18.0, 18.0)
        .center()
        .radius(theme.kit.radius.xs)
        .fill(tone.alpha(0.14))
        .border(1.0, tone_border(tone))
        .child(
            text(file.status.as_str())
                .font(TextStyle::new(11.0, 600.0).mono().lh(14.0))
                .color(tone),
        );

    let toggle_key = file_key.to_owned();
    let project_for_blob = ctx.project_id.to_owned();
    let repo_for_blob = ctx.repository.to_owned();

    let mut path_row = row()
        .key(format!("{file_key}-toggle"))
        .gap(8.0)
        .center_y()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .flex_wrap()
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            let mut opening = false;
            if let Some(active) = s.active_task.as_mut() {
                if active.walkthrough.expanded_files.remove(&toggle_key) {
                    active.walkthrough.file_diff_cache.remove(&toggle_key);
                } else {
                    active.walkthrough.expanded_files.insert(toggle_key.clone());
                    opening = true;
                }
            }
            if opening {
                if let Some(sha) = &loadable_blob {
                    outputs::dispatch_project_blob(
                        s,
                        project_for_blob.clone(),
                        repo_for_blob.clone(),
                        sha.clone(),
                        true,
                    );
                }
                if let Some(active) = s.active_task.as_mut() {
                    active.recompute_open_file_diffs();
                }
            }
        })
        .child(
            icon(
                if is_open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                13.0,
            )
            .color(theme.colors.subtext0),
        )
        .child(status_pill);

    let mut name_group = row().gap(0.0).center_y().shrink().min_w(0.0);
    if !dir.is_empty() {
        name_group = name_group.child(
            text(format!("{dir}/"))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }
    name_group = name_group.child(
        text(filename.to_owned())
            .font(TextStyle::new(11.5, 600.0).mono().lh(16.0))
            .color(theme.colors.text),
    );
    path_row = path_row.child(name_group);

    if let Some(old_path) = &file.old_path {
        path_row = path_row.child(
            text(ctx.strings.renamed_from(old_path))
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );
    }

    if is_generated {
        path_row = path_row.child(
            row()
                .h(18.0)
                .px(6.0)
                .center_y()
                .radius(999.0)
                .fill(theme.colors.surface0)
                .child(
                    text(ctx.strings.generated_tag())
                        .font(TextStyle::new(10.5, 500.0).lh(14.0))
                        .color(theme.colors.subtext0),
                ),
        );
    }

    let mut right = row().gap(8.0).center_y();

    if let Some(target_sec) = &file.r#ref {
        let target = target_sec.clone();
        right = right.child(
            row()
                .key(format!("{file_key}-jump"))
                .size(22.0, 22.0)
                .center()
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.surface0)
                .cursor(Cursor::Pointer)
                .help("Jump to section")
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    jump_to_section(s, target.clone(), tx);
                })
                .child(icon(&icons::LINK, 12.0).color(theme.colors.mauve)),
        );
    }

    right = right
        .child(
            text(format!("+{}", file.additions))
                .font(theme.mono_sm())
                .color(theme.colors.run_succeeded),
        )
        .child(
            text(format!("−{}", file.deletions))
                .font(theme.mono_sm())
                .color(theme.colors.run_failed),
        )
        .child(change_bar(file.additions, file.deletions, theme));

    // Viewed checkbox.
    let checkbox_box = row()
        .size(14.0, 14.0)
        .center()
        .radius(theme.kit.radius.xs)
        .fill(if viewed {
            theme.colors.run_succeeded.alpha(0.18)
        } else {
            Color::TRANSPARENT
        })
        .border(
            1.0,
            if viewed {
                tone_border(theme.colors.run_succeeded)
            } else {
                theme.colors.border_strong
            },
        )
        .children(viewed.then(|| icon(&icons::CHECK, 10.0).color(theme.colors.run_succeeded)));

    let mut viewed_btn = row()
        .key(format!("{file_key}-viewed"))
        .h(22.0)
        .px(6.0)
        .gap(4.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .fill(if viewed {
            theme.colors.run_succeeded.alpha(0.08)
        } else {
            Color::TRANSPARENT
        })
        .child(checkbox_box)
        .child(
            text(ctx.strings.viewed())
                .font(TextStyle::new(11.5, 500.0).lh(14.0))
                .color(if viewed {
                    theme.colors.run_succeeded
                } else {
                    theme.colors.subtext0
                }),
        );

    if ctx.review_ready {
        let rid = ctx.run_id.to_owned();
        let out_name = ctx.output_name.to_owned();
        let sec_id = section_id.to_owned();
        let path_owned = file.path.clone();
        viewed_btn = viewed_btn
            .hover(theme.colors.surface0)
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut AppState| {
                toggle_file_reviewed(
                    s,
                    rid.clone(),
                    out_name.clone(),
                    sec_id.clone(),
                    path_owned.clone(),
                );
            });
    } else {
        viewed_btn = viewed_btn.opacity(0.45);
    }

    right = right.child(viewed_btn);

    let mut header_wrap = col()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(4.0)
        .fill(theme.colors.mantle.alpha(0.45))
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .justify_between()
                .flex_wrap()
                .child(path_row)
                .child(right),
        );

    if let Some(why) = &file.why {
        header_wrap = header_wrap.child(
            row()
                .pl(20.0)
                .w_full()
                .child(inline::render_inline_small(why, theme)),
        );
    }

    let mut entry_col = col().key(file_key).w_full().child(header_wrap);

    if is_open {
        entry_col = entry_col.child(render_expanded_diff(ctx, file, file_key));
    }

    entry_col
}
