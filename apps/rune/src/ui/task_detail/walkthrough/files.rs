//! Interactive `FileBrowser` block with collapsible groups, 5-square `ChangeBar`,
//! `Unified` / `Split` diff views, word-diff highlights, lazy blob context expansion,
//! and persisted `Viewed` checkboxes.

use std::collections::HashMap;

use rune::{Color, Cursor, El, Span, TextStyle, Tx, col, el, icon, rich, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::walkthrough::{
    ContentOmission, FileContentResolution, FileGroup, FileStatus, GapExpansion, GapPosition,
    HunkGap, OmissionReason, SplitCell, SplitCellKind, SplitDiffRow, UnifiedDiffRow,
    WalkthroughFile, WalkthroughFileDiff, is_file_reviewed,
};

use crate::state::{AppState, BlobLoadCache, WalkthroughDiffMode, compute_cached_file_diff};
use crate::theme::{UsineTheme, icons};
use crate::ui::task_detail::outputs;
use crate::ui::task_detail::walkthrough::{
    WalkthroughCtx, file_status_tone, inline, jump_to_section, toggle_file_reviewed,
};

const GAP_EXPAND_STEP: usize = 20;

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
        .py(9.0)
        .gap(8.0)
        .center_y()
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
        .radius(8.0)
        .clip_rounded(8.0)
        .fill(theme.colors.base)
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
                    && !active
                        .walkthrough
                        .expanded_file_groups
                        .remove(&toggle_key)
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
            .py(9.0)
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
        bar = bar.child(el().size(8.0, 8.0).radius(2.0).fill(color));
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
    let is_open = ctx
        .task_state
        .walkthrough
        .expanded_files
        .contains(file_key);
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
        .radius(4.0)
        .fill(tone.alpha(0.14))
        .border(1.0, tone.alpha(0.35))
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
                .radius(4.0)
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
        .radius(3.0)
        .fill(if viewed {
            theme.colors.run_succeeded.alpha(0.18)
        } else {
            Color::TRANSPARENT
        })
        .border(
            1.0,
            if viewed {
                theme.colors.run_succeeded
            } else {
                theme.colors.border_strong
            },
        )
        .children(viewed.then(|| icon(&icons::CHECK, 10.0).color(theme.colors.run_succeeded)));

    let mut viewed_btn = row()
        .key(format!("{file_key}-viewed"))
        .h(22.0)
        .px(6.0)
        .gap(5.0)
        .center_y()
        .radius(4.0)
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
                .gap(10.0)
                .center_y()
                .justify_between()
                .flex_wrap()
                .child(path_row)
                .child(right),
        );

    if let Some(why) = &file.why {
        header_wrap = header_wrap.child(
            row()
                .pl(22.0)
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

fn render_expanded_diff(ctx: &WalkthroughCtx<'_>, file: &WalkthroughFile, file_key: &str) -> El {
    let theme = ctx.theme;
    let Some(diff) = &file.diff else {
        return row()
            .key(format!("{file_key}-binary"))
            .w_full()
            .px(14.0)
            .py(10.0)
            .gap(8.0)
            .center_y()
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(icon(&icons::INFO, 13.0).color(theme.colors.subtext0))
            .child(
                text(ctx.strings.binary_notice())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
    };

    let unified = diff.unified();
    if unified.trim().is_empty() {
        return row()
            .key(format!("{file_key}-empty"))
            .w_full()
            .px(14.0)
            .py(10.0)
            .gap(8.0)
            .center_y()
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(icon(&icons::INFO, 13.0).color(theme.colors.subtext0))
            .child(
                text(ctx.strings.unchanged_notice())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
    }

    let mode = ctx
        .task_state
        .walkthrough
        .file_diff_modes
        .get(file_key)
        .copied()
        .unwrap_or_default();

    let blob_sha = match &file.diff {
        Some(WalkthroughFileDiff::Omitted { new_blob, .. }) => new_blob.as_deref(),
        _ => None,
    };
    let blob_cache = blob_sha.and_then(|sha| ctx.task_state.walkthrough.file_blobs.get(sha));
    let blob_failed = blob_cache.is_some_and(|b| b.failed);
    let blob_loading = blob_cache.is_some_and(|b| b.loading);

    let fallback_cached;
    let cached = match ctx.task_state.walkthrough.file_diff_cache.get(file_key) {
        Some(hit) => hit,
        None => {
            let empty_expansions = HashMap::new();
            let expansions = ctx
                .task_state
                .walkthrough
                .file_gap_expansions
                .get(file_key)
                .unwrap_or(&empty_expansions);
            fallback_cached =
                compute_cached_file_diff(file, &ctx.task_state.walkthrough.file_blobs, expansions);
            &fallback_cached
        }
    };

    let mut body = col()
        .key(format!("{file_key}-body"))
        .w_full()
        .fill(theme.colors.crust)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);

    // Optional omission/loading banner with inline Retry on transient blob fetch failure.
    if blob_loading {
        body = body.child(info_banner("Loading full file context…", None, theme));
    } else if let FileContentResolution::LeftOut(reason) = &cached.resolved {
        let retry_action = if *reason == OmissionReason::Unavailable
            && blob_failed
            && let Some(sha) = blob_sha
        {
            let proj = ctx.project_id.to_owned();
            let repo = ctx.repository.to_owned();
            let sha_owned = sha.to_owned();
            Some(
                Button::new(ctx.strings.retry())
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Mini)
                    .on_press(move |s: &mut AppState| {
                        outputs::dispatch_project_blob(
                            s,
                            proj.clone(),
                            repo.clone(),
                            sha_owned.clone(),
                            true,
                        );
                        if let Some(active) = s.active_task.as_mut() {
                            active.recompute_open_file_diffs();
                        }
                    })
                    .build(&theme.kit)
                    .key(format!("{file_key}-blob-retry")),
            )
        } else {
            None
        };
        body = body.child(info_banner(
            ctx.strings.content_left_out(*reason),
            retry_action,
            theme,
        ));
    }

    // Toolbar: Unified | Split switcher.
    let toolbar = render_mode_toolbar(ctx, file_key, mode);
    body = body.child(toolbar);

    // Rows.
    let diff_content = match mode {
        WalkthroughDiffMode::Unified => {
            let mut list = col().key(format!("{file_key}-unified")).w_full();
            for (idx, row_item) in cached.unified_rows.iter().enumerate() {
                list = list.child(render_unified_row(file_key, idx, row_item, theme));
            }
            col().w_full().scroll_x().child(list)
        }
        WalkthroughDiffMode::Split => render_split_diff(file_key, &cached.split_rows, theme),
    };

    body.child(diff_content)
}

fn info_banner(message: &str, action: Option<El>, theme: &UsineTheme) -> El {
    let mut bar = row()
        .w_full()
        .px(12.0)
        .py(7.0)
        .gap(10.0)
        .center_y()
        .justify_between()
        .fill(theme.colors.surface0.alpha(0.45))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .gap(7.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(icon(&icons::INFO, 13.0).color(theme.colors.subtext0))
                .child(
                    text(message.to_owned())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap()
                        .shrink(),
                ),
        );
    if let Some(btn) = action {
        bar = bar.child(btn);
    }
    bar
}

fn render_mode_toolbar(
    ctx: &WalkthroughCtx<'_>,
    file_key: &str,
    active_mode: WalkthroughDiffMode,
) -> El {
    let theme = ctx.theme;
    let modes = [
        (WalkthroughDiffMode::Unified, ctx.strings.unified(), "unified"),
        (WalkthroughDiffMode::Split, ctx.strings.split(), "split"),
    ];

    let mut seg = row()
        .padding(2.0)
        .gap(2.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle);

    for (mode, label, suffix) in modes {
        let selected = active_mode == mode;
        let fkey = file_key.to_owned();
        seg = seg.child(
            row()
                .key(format!("{file_key}-mode-{suffix}"))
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
                    theme.colors.mauve.alpha(0.20)
                } else {
                    theme.colors.surface0.alpha(0.65)
                })
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active.walkthrough.file_diff_modes.insert(fkey.clone(), mode);
                        if !active.walkthrough.file_diff_cache.contains_key(&fkey) {
                            active.recompute_open_file_diffs();
                        }
                    }
                })
                .child(
                    text(label)
                        .font(TextStyle::new(11.5, if selected { 600.0 } else { 400.0 }).lh(14.0))
                        .color(if selected {
                            theme.colors.mauve
                        } else {
                            theme.colors.subtext0
                        }),
                ),
        );
    }

    row()
        .w_full()
        .px(12.0)
        .py(6.0)
        .justify_end()
        .fill(theme.colors.mantle.alpha(0.55))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(seg)
}

fn render_hunk_gap_row(file_key: &str, gap: &HunkGap, theme: &UsineTheme) -> El {
    let noun = if gap.hidden_lines == 1 { "line" } else { "lines" };
    let mut bar = row()
        .key(format!("{file_key}-gap-{}", gap.gap_index))
        .w_full()
        .px(12.0)
        .py(5.0)
        .gap(10.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .fill(theme.colors.sapphire.alpha(0.08))
        .border_sides([1.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text(format!(
                "{} hidden {noun} ({}–{})",
                gap.hidden_lines, gap.new_start, gap.new_end
            ))
            .font(theme.mono_sm())
            .color(theme.colors.subtext0),
        );

    if gap.can_expand {
        let gap_idx = gap.gap_index;
        let show_step = gap.hidden_lines > GAP_EXPAND_STEP;
        let show_up = show_step
            && matches!(gap.position, GapPosition::Leading | GapPosition::Between);
        let show_down = show_step
            && matches!(gap.position, GapPosition::Between | GapPosition::Trailing);

        let make_expand_btn = |key: String,
                               label: &'static str,
                               fk: String,
                               action: fn(&mut GapExpansion)| {
            row()
                .key(key)
                .h(22.0)
                .px(8.0)
                .center()
                .radius(4.0)
                .fill(theme.colors.surface0.alpha(0.75))
                .border(1.0, theme.colors.border_subtle)
                .hover(theme.colors.surface1)
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        let exp = active
                            .walkthrough
                            .file_gap_expansions
                            .entry(fk.clone())
                            .or_default()
                            .entry(gap_idx)
                            .or_default();
                        action(exp);
                        active.recompute_open_file_diffs();
                    }
                })
                .child(
                    text(label)
                        .font(TextStyle::new(11.0, 500.0).lh(14.0))
                        .color(theme.colors.sapphire),
                )
        };

        let mut btns = row().gap(6.0).center_y();
        if show_up {
            btns = btns.child(make_expand_btn(
                format!("{file_key}-gap-{gap_idx}-up"),
                "Expand up",
                file_key.to_owned(),
                |e| e.bottom = e.bottom.saturating_add(GAP_EXPAND_STEP),
            ));
        }
        if show_down {
            btns = btns.child(make_expand_btn(
                format!("{file_key}-gap-{gap_idx}-down"),
                "Expand down",
                file_key.to_owned(),
                |e| e.top = e.top.saturating_add(GAP_EXPAND_STEP),
            ));
        }
        btns = btns.child(make_expand_btn(
            format!("{file_key}-gap-{gap_idx}-all"),
            "Expand all",
            file_key.to_owned(),
            |e| e.all = true,
        ));
        bar = bar.child(btns);
    }

    bar
}

fn render_highlighted_code(
    content: &str,
    highlights: &[(usize, usize)],
    code_color: Color,
    hl_bg: Color,
    theme: &UsineTheme,
) -> El {
    let spans: Vec<Span> = highlights
        .iter()
        .filter(|&&(s, e)| {
            s < e
                && e <= content.len()
                && content.is_char_boundary(s)
                && content.is_char_boundary(e)
        })
        .map(|&(s, e)| Span::new(s, e).bg(hl_bg, 0.0))
        .collect();

    if spans.is_empty() {
        text(content.to_owned())
            .font(theme.kit.ty.mono)
            .color(code_color)
    } else {
        rich(content.to_owned(), spans)
            .font(theme.kit.ty.mono)
            .color(code_color)
    }
}

fn render_unified_row(
    file_key: &str,
    idx: usize,
    row_item: &UnifiedDiffRow,
    theme: &UsineTheme,
) -> El {
    match row_item {
        UnifiedDiffRow::HunkGap(gap) => render_hunk_gap_row(file_key, gap, theme),
        UnifiedDiffRow::HunkHeader(hdr) => row()
            .key(format!("{file_key}-u-hdr-{idx}"))
            .w_full()
            .px(12.0)
            .py(4.0)
            .fill(theme.colors.sapphire.alpha(0.10))
            .child(
                text(hdr.clone())
                    .font(theme.kit.ty.mono)
                    .color(theme.colors.sapphire),
            ),
        UnifiedDiffRow::Context {
            old_line,
            new_line,
            text: code,
        } => unified_code_line(
            Some(*old_line),
            Some(*new_line),
            " ",
            code,
            &[],
            Color::TRANSPARENT,
            Color::TRANSPARENT,
            theme.colors.overlay0,
            theme.colors.subtext1,
            theme,
        ),
        UnifiedDiffRow::Added {
            new_line,
            text: code,
            highlights,
        } => unified_code_line(
            None,
            Some(*new_line),
            "+",
            code,
            highlights,
            theme.colors.run_succeeded.alpha(0.09),
            theme.colors.run_succeeded.alpha(0.26),
            theme.colors.run_succeeded,
            theme.colors.text,
            theme,
        ),
        UnifiedDiffRow::Removed {
            old_line,
            text: code,
            highlights,
        } => unified_code_line(
            Some(*old_line),
            None,
            "−",
            code,
            highlights,
            theme.colors.run_failed.alpha(0.10),
            theme.colors.run_failed.alpha(0.26),
            theme.colors.run_failed,
            theme.colors.text,
            theme,
        ),
        UnifiedDiffRow::Meta(meta) => row()
            .w_full()
            .px(12.0)
            .py(2.0)
            .child(
                text(meta.clone())
                    .font(theme.kit.ty.mono)
                    .color(theme.colors.overlay0),
            ),
    }
}

#[allow(clippy::too_many_arguments)]
fn unified_code_line(
    old_num: Option<u64>,
    new_num: Option<u64>,
    sign: &str,
    code: &str,
    highlights: &[(usize, usize)],
    bg: Color,
    hl_bg: Color,
    sign_color: Color,
    code_color: Color,
    theme: &UsineTheme,
) -> El {
    let old_str = old_num.map(|n| n.to_string()).unwrap_or_default();
    let new_str = new_num.map(|n| n.to_string()).unwrap_or_default();
    row()
        .w_full()
        .py(1.5)
        .px(8.0)
        .gap(6.0)
        .fill(bg)
        .child(
            row().w(42.0).justify_end().child(
                text(old_str)
                    .font(theme.mono_sm())
                    .color(theme.colors.overlay0),
            ),
        )
        .child(
            row().w(42.0).justify_end().child(
                text(new_str)
                    .font(theme.mono_sm())
                    .color(theme.colors.overlay0),
            ),
        )
        .child(
            row().w(14.0).center().child(
                text(sign).font(theme.kit.ty.mono).color(sign_color),
            ),
        )
        .child(render_highlighted_code(
            code, highlights, code_color, hl_bg, theme,
        ))
}

const SPLIT_ROW_H: f32 = 22.0;

/// Renders Split diff rows in segments: full-width `HunkGap` / `HunkHeader` / `Meta` bands
/// alternating with strictly 50/50 side-by-side scrollable columns of fixed-height paired lines,
/// keeping the center divider dead-straight regardless of line length.
fn render_split_diff(file_key: &str, split_rows: &[SplitDiffRow], theme: &UsineTheme) -> El {
    let mut container = col().key(format!("{file_key}-split")).w_full();
    let mut i = 0;

    while i < split_rows.len() {
        match &split_rows[i] {
            SplitDiffRow::HunkGap(gap) => {
                container = container.child(render_hunk_gap_row(file_key, gap, theme));
                i += 1;
            }
            SplitDiffRow::HunkHeader(hdr) => {
                container = container.child(
                    col()
                        .key(format!("{file_key}-s-hdr-{i}"))
                        .w_full()
                        .fill(theme.colors.sapphire.alpha(0.10))
                        .scroll_x()
                        .child(
                            row().w_full().px(12.0).py(4.0).child(
                                text(hdr.clone())
                                    .font(theme.kit.ty.mono)
                                    .color(theme.colors.sapphire),
                            ),
                        ),
                );
                i += 1;
            }
            SplitDiffRow::Meta(meta) => {
                container = container.child(
                    col().w_full().scroll_x().child(
                        row().w_full().px(12.0).py(2.0).child(
                            text(meta.clone())
                                .font(theme.kit.ty.mono)
                                .color(theme.colors.overlay0),
                        ),
                    ),
                );
                i += 1;
            }
            SplitDiffRow::Pair { .. } => {
                let start = i;
                let mut left_lines = col().w_full();
                let mut right_lines = col().w_full();
                while let Some(SplitDiffRow::Pair { left, right }) = split_rows.get(i) {
                    left_lines = left_lines.child(render_split_line(left.as_ref(), theme));
                    right_lines = right_lines.child(render_split_line(right.as_ref(), theme));
                    i += 1;
                }
                let left_pane = col()
                    .key(format!("{file_key}-split-l-{start}"))
                    .w_frac(0.5)
                    .shrink()
                    .min_w(0.0)
                    .scroll_x()
                    .child(left_lines);
                let right_pane = col()
                    .key(format!("{file_key}-split-r-{start}"))
                    .w_frac(0.5)
                    .shrink()
                    .min_w(0.0)
                    .border_sides([0.0, 0.0, 0.0, 1.0], theme.colors.border_subtle)
                    .scroll_x()
                    .child(right_lines);
                container = container.child(
                    row()
                        .key(format!("{file_key}-split-grp-{start}"))
                        .w_full()
                        .items_stretch()
                        .child(left_pane)
                        .child(right_pane),
                );
            }
        }
    }

    container
}

fn render_split_line(cell: Option<&SplitCell>, theme: &UsineTheme) -> El {
    let base_row = row().w_full().h(SPLIT_ROW_H).px(6.0).gap(6.0).center_y();

    let Some(cell) = cell else {
        return base_row.fill(theme.colors.mantle.alpha(0.35));
    };

    let (sign, bg, hl_bg, sign_color, code_color) = match cell.kind {
        SplitCellKind::Context => (
            " ",
            Color::TRANSPARENT,
            Color::TRANSPARENT,
            theme.colors.overlay0,
            theme.colors.subtext1,
        ),
        SplitCellKind::Added => (
            "+",
            theme.colors.run_succeeded.alpha(0.09),
            theme.colors.run_succeeded.alpha(0.26),
            theme.colors.run_succeeded,
            theme.colors.text,
        ),
        SplitCellKind::Removed => (
            "−",
            theme.colors.run_failed.alpha(0.10),
            theme.colors.run_failed.alpha(0.26),
            theme.colors.run_failed,
            theme.colors.text,
        ),
    };

    base_row
        .fill(bg)
        .child(
            row().w(38.0).shrink_by(0.0).justify_end().child(
                text(cell.line.to_string())
                    .font(theme.mono_sm())
                    .color(theme.colors.overlay0),
            ),
        )
        .child(
            row().w(12.0).shrink_by(0.0).center().child(
                text(sign).font(theme.kit.ty.mono).color(sign_color),
            ),
        )
        .child(render_highlighted_code(
            &cell.text,
            &cell.highlights,
            code_color,
            hl_bg,
            theme,
        ))
}
