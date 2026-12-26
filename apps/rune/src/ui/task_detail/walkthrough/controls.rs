use super::WalkthroughStrings;
use crate::state::{AppState, TaskState};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::Callout;
use crate::ui::run::parts::short_prefix;
use crate::ui::task_detail::outputs;
use rune::{El, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Menu, MenuItem, Placement};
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
                    .color(theme.colors.text_muted),
            )
            .child(
                text(format!("+{}", stats.additions))
                    .font(theme.mono_sm())
                    .color(theme.ink(theme.colors.run_succeeded)),
            )
            .child(
                text(format!("−{}", stats.deletions))
                    .font(theme.mono_sm())
                    .color(theme.ink(theme.colors.run_failed)),
            ),
    )
}

/// The button that names the shown walkthrough, for a task with several. Its menu picks another.
pub fn picker_el(
    task: &TaskView,
    task_state: &TaskState,
    walkthroughs: &[&TaskOutputView],
    selected: &TaskOutputView,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    const MENU: &str = "task-walkthrough-picker";
    let open = task_state.walkthrough.picker_open;
    let active_key = outputs::walkthrough_key(selected);

    let option_label = |w: &TaskOutputView| -> String {
        let loop_short = outputs::run_loop_for(task, &w.run_id);
        match &w.commit {
            Some(sha) => format!("{} · {loop_short}", short_prefix(sha, 7)),
            None => loop_short.to_owned(),
        }
    };

    if open {
        let menu = Menu::new(MENU)
            .label("Walkthroughs")
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .min_width(210.0)
            .open(true)
            .on_close(close_picker);
        let items = walkthroughs.iter().map(|w| {
            let wkey = outputs::walkthrough_key(w);
            let is_active = wkey == active_key;
            let rid = w.run_id.clone();
            let name = w.name.clone();
            let pruned = w.pruned_at.is_some();
            MenuItem::new(option_label(w))
                .key(format!("walkthrough-pick-{wkey}"))
                .checked(is_active)
                .on_select(move |s: &mut AppState| {
                    close_picker(s);
                    if !is_active && let Some(a) = s.active_task.as_mut() {
                        a.selected_walkthrough = Some(wkey.clone());
                        a.walkthrough.reset_for_walkthrough_switch();
                    }
                    if !pruned {
                        outputs::dispatch_walkthrough_load(s, rid.clone(), name.clone(), false);
                    }
                })
        });
        items.fold(menu, Menu::item).mount(theme, overlays);
    }

    let button = Button::new(option_label(selected))
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .trailing(icon(&icons::CHEVRON_DOWN, 12.0).color(theme.colors.text_muted))
        .expanded(open)
        .on_press(|s: &mut AppState| {
            if let Some(a) = s.active_task.as_mut() {
                a.walkthrough.picker_open = true;
            }
        })
        .build(&theme.kit)
        .key("task-walkthrough-picker-btn");
    Menu::new(MENU)
        .trigger(button)
        .open(open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0)
}

fn close_picker(state: &mut AppState) {
    if let Some(active) = state.active_task.as_mut() {
        active.walkthrough.picker_open = false;
    }
}

/// Renders an unresolved reference [`WalkthroughErrorCard`] (top-level or per-section).
pub fn error_card_view(
    err: &WalkthroughErrorCard,
    key: String,
    strings: WalkthroughStrings,
    theme: &UsineTheme,
) -> El {
    let mut header = row().w_full().gap(8.0).center_y().flex_wrap().child(
        text(err.code.clone())
            .font(theme.mono_sm())
            .color(theme.ink(theme.colors.run_failed)),
    );
    if let Some(line) = err.line {
        header = header.child(
            text(format!(":{line}"))
                .font(theme.mono_sm())
                .color(theme.colors.text_muted),
        );
    }

    let mut card = Callout::danger().child(header).child(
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
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
    }

    card.build(&theme.kit).key(key)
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
        .control_size(ControlSize::Small)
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
