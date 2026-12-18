use super::WalkthroughStrings;
use crate::state::{AppState, TaskState};
use crate::theme::{UsineTheme, icons};
use crate::ui::run_parts::short_prefix;
use crate::ui::task_detail::outputs;
use rune::{Color, Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, Placement, Popover};
use usine_rune_core::api::types::{TaskOutputView, TaskView};
use usine_rune_core::walkthrough::{WalkthroughErrorCard, diff_size_from_raw};

/// Renders the compact diff-size readout (`"{N} files changed  +{add}  −{del}"`) for the tab row.
/// Hidden while loading or when the walkthrough output was pruned.
pub fn diff_size_el(
    output: &TaskOutputView,
    task_state: &TaskState,
    theme: &UsineTheme,
) -> Option<El> {
    if output.pruned_at.is_some() {
        return None;
    }
    let cache = task_state
        .outputs_cache
        .get(&(output.run_id.clone(), output.name.clone()))?;
    if cache.loading || cache.pruned {
        return None;
    }
    let stats = cache
        .decoded_walkthrough
        .as_ref()
        .and_then(|res| res.as_ref().ok())
        .and_then(|p| p.pr.as_ref())
        .map(|pr| pr.stats)
        .or_else(|| cache.value.as_ref().and_then(diff_size_from_raw))?;

    let files_word = if stats.files == 1 { "file" } else { "files" };
    Some(
        row()
            .key("task-walkthrough-diff-size")
            .gap(8.0)
            .center_y()
            .child(
                text(format!("{} {files_word} changed", stats.files))
                    .font(theme.tabular_xs())
                    .color(theme.colors.subtext0),
            )
            .child(
                text(format!("+{}", stats.additions))
                    .font(theme.mono_sm())
                    .color(theme.colors.run_succeeded),
            )
            .child(
                text(format!("−{}", stats.deletions))
                    .font(theme.mono_sm())
                    .color(theme.colors.run_failed),
            ),
    )
}

/// Renders the compact walkthrough selector dropdown + overlay `Popover` when a task has multiple
/// walkthrough outputs.
pub fn picker_el(
    task: &TaskView,
    task_state: &TaskState,
    walkthroughs: &[&TaskOutputView],
    selected: &TaskOutputView,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let trigger_key = "task-walkthrough-picker-btn";
    let active_key = outputs::walkthrough_key(selected);

    let option_label = |w: &TaskOutputView| -> String {
        let loop_short = outputs::run_loop_for(task, &w.run_id);
        match &w.commit {
            Some(sha) => format!("{} · {loop_short}", short_prefix(sha, 7)),
            None => loop_short.to_owned(),
        }
    };

    if task_state.walkthrough.picker_open {
        let mut menu = col().key("task-walkthrough-picker-menu").w_full().gap(2.0);
        for w in walkthroughs {
            let wkey = outputs::walkthrough_key(w);
            let is_active = wkey == active_key;
            let label = option_label(w);
            let rid = w.run_id.clone();
            let name = w.name.clone();
            let pruned = w.pruned_at.is_some();
            menu = menu.child(
                row()
                    .key(format!("walkthrough-pick-{wkey}"))
                    .w_full()
                    .h(28.0)
                    .px(10.0)
                    .gap(8.0)
                    .center_y()
                    .justify_between()
                    .radius(theme.kit.radius.sm)
                    .fill(if is_active {
                        theme.colors.mauve.alpha(0.14)
                    } else {
                        Color::TRANSPARENT
                    })
                    .hover(theme.colors.surface1.alpha(0.75))
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        if let Some(a) = s.active_task.as_mut() {
                            a.walkthrough.picker_open = false;
                            if !is_active {
                                a.selected_walkthrough = Some(wkey.clone());
                                a.walkthrough.reset_for_walkthrough_switch();
                            }
                        }
                        if !pruned {
                            outputs::dispatch_walkthrough_load(s, rid.clone(), name.clone(), false);
                        }
                    })
                    .child(
                        text(label)
                            .font(theme.mono_sm())
                            .color(if is_active {
                                theme.colors.mauve
                            } else {
                                theme.colors.text
                            })
                            .truncate(),
                    )
                    .children(
                        is_active
                            .then(|| icon(&icons::CHECK, 12.0).color(theme.colors.mauve)),
                    ),
            );
        }

        Popover::new("task-walkthrough-picker-popover")
            .anchor_key(trigger_key)
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .padding(4.0)
            .min_width(210.0)
            .open(true)
            .on_close(|s: &mut AppState| {
                if let Some(a) = s.active_task.as_mut() {
                    a.walkthrough.picker_open = false;
                }
            })
            .child(menu)
            .build_overlay(&theme.kit, overlays);
    }

    Button::new(option_label(selected))
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .trailing(icon(&icons::CHEVRON_DOWN, 12.0).color(theme.colors.subtext0))
        .on_press(|s: &mut AppState| {
            if let Some(a) = s.active_task.as_mut() {
                a.walkthrough.picker_open = !a.walkthrough.picker_open;
            }
        })
        .build(&theme.kit)
        .key(trigger_key)
}

/// Renders an unresolved reference [`WalkthroughErrorCard`] (top-level or per-section).
pub fn error_card_view(
    err: &WalkthroughErrorCard,
    key: String,
    strings: WalkthroughStrings,
    theme: &UsineTheme,
) -> El {
    let mut header = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(icon(&icons::ALERT, 13.5).color(theme.colors.run_failed))
        .child(
            text(err.code.clone())
                .font(theme.mono_sm())
                .color(theme.colors.run_failed),
        );
    if let Some(line) = err.line {
        header = header.child(
            text(format!(":{line}"))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }

    let mut card = col()
        .key(key)
        .w_full()
        .padding(12.0)
        .gap(6.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.run_failed.alpha(0.08))
        .border(1.0, theme.colors.run_failed.alpha(0.32))
        .child(header)
        .child(
            text(err.message.clone())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .wrap()
                .w_full(),
        );

    if let Some(reference) = &err.reference {
        card = card.child(
            text(strings.error_at(reference))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }

    card
}

pub(super) fn reset_banner_view(
    run_id: String,
    output_name: String,
    reset_sections: &[String],
    reset_files: &[String],
    strings: WalkthroughStrings,
    theme: &UsineTheme,
) -> El {
    let mut details = Vec::new();
    if !reset_sections.is_empty() {
        details.push(format!("Sections: {}", reset_sections.join(", ")));
    }
    if !reset_files.is_empty() {
        let label = if strings.is_fr() { "Fichiers" } else { "Files" };
        details.push(format!("{label}: {}", reset_files.join(", ")));
    }
    let desc = format!("{} {}", strings.reset_body(), details.join(" · "));

    let dismiss_btn = Button::new(strings.dismiss())
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Mini)
        .on_press(move |s: &mut AppState| {
            if let Some(active) = s.active_task.as_mut()
                && let Some(review) = active
                    .walkthrough
                    .reviews
                    .get_mut(&(run_id.clone(), output_name.clone()))
            {
                review.reset_dismissed = true;
            }
        })
        .build(&theme.kit)
        .key("walkthrough-reset-dismiss");

    Callout::warning()
        .title(strings.reset_title())
        .description(desc)
        .action(dismiss_btn)
        .build(&theme.kit)
        .key("walkthrough-reset-banner")
}

pub(super) fn stale_banner_view(
    selected: &TaskOutputView,
    pr_head: Option<&str>,
    live_distance: i64,
    strings: WalkthroughStrings,
    theme: &UsineTheme,
) -> Option<El> {
    if selected.pruned_at.is_some() || (!selected.stale && live_distance <= 0) {
        return None;
    }
    let desc = if live_distance > 0 {
        strings.stale_behind_commits(live_distance)
    } else {
        match (selected.commit.as_deref(), pr_head) {
            (Some(c), Some(h)) => {
                strings.stale_commit_mismatch(&short_prefix(c, 7), &short_prefix(h, 7))
            }
            _ => strings.stale_generic().to_owned(),
        }
    };
    Some(
        Callout::warning()
            .title(strings.stale_title())
            .description(desc)
            .build(&theme.kit)
            .key("task-walkthrough-stale"),
    )
}
