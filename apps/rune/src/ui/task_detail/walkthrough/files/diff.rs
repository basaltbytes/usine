use super::rows::{render_split_diff, render_unified_row};
use crate::state::{AppState, WalkthroughDiffMode, compute_cached_file_diff};
use crate::theme::{UsineTheme, icons};
use crate::ui::task_detail::outputs;
use crate::ui::task_detail::walkthrough::WalkthroughCtx;
use rune::{Color, Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use std::collections::HashMap;
use usine_rune_core::walkthrough::{
    FileContentResolution, OmissionReason, WalkthroughFile, WalkthroughFileDiff,
};

pub(super) fn render_expanded_diff(
    ctx: &WalkthroughCtx<'_>,
    file: &WalkthroughFile,
    file_key: &str,
) -> El {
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
            .child(icon(&icons::INFO, 13.0).color(theme.colors.text_muted))
            .child(
                text(ctx.strings.binary_notice())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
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
            .child(icon(&icons::INFO, 13.0).color(theme.colors.text_muted))
            .child(
                text(ctx.strings.unchanged_notice())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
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
        .fill(theme.colors.sunken)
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
        .fill(theme.colors.surface.alpha(0.45))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .gap(7.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(icon(&icons::INFO, 13.0).color(theme.colors.text_muted))
                .child(
                    text(message.to_owned())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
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
        (
            WalkthroughDiffMode::Unified,
            ctx.strings.unified(),
            "unified",
        ),
        (WalkthroughDiffMode::Split, ctx.strings.split(), "split"),
    ];

    let mut seg = row()
        .padding(2.0)
        .gap(2.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.canvas)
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
                    theme.colors.accent.alpha(0.16)
                } else {
                    Color::TRANSPARENT
                })
                .hover(if selected {
                    theme.colors.accent.alpha(0.20)
                } else {
                    theme.colors.surface.alpha(0.65)
                })
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active
                            .walkthrough
                            .file_diff_modes
                            .insert(fkey.clone(), mode);
                        if !active.walkthrough.file_diff_cache.contains_key(&fkey) {
                            active.recompute_open_file_diffs();
                        }
                    }
                })
                .child(
                    text(label)
                        .font(if selected {
                            theme.badge_xs_bold()
                        } else {
                            theme.badge_xs()
                        })
                        .color(if selected {
                            theme.colors.accent
                        } else {
                            theme.colors.text_muted
                        }),
                ),
        );
    }

    row()
        .w_full()
        .px(12.0)
        .py(6.0)
        .justify_end()
        .fill(theme.colors.panel.alpha(0.55))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(seg)
}
