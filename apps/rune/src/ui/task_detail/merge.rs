//! Auto-checked per-PR `Merge` controls and head-pinned confirmation modal matching
//! `apps/web/src/features/tasks/components/merge/`.

use rune::{Align, El, Side, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, HoverCard, IconButton, IconButtonVariant,
};
use usine_rune_core::api::types::{TaskItemView, TaskView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::references::ResolvedRunRef;

use crate::commands::ids;
use crate::commands::page::{self, PageButton, Takes};
use crate::state::{
    AppState, CardKind, MergeCheck, MergeConfirmation, MergeOffer, MergeRefusal, Pending,
    TaskState, merge_button_key,
};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{
    Callout, CardControl, Pill, mono_chip, usine_mark_running_el, with_shortcut_help,
};
use crate::ui::markdown::run_chip;
use crate::ui::run::parts::short_prefix;

/// The width of the card that says why a pull request can't merge.
const REFUSAL_WIDTH: f32 = 288.0;
const MERGE_BRANCH_DELETED_NOTE: &str =
    "Deletes the head branch when owned by this repo and unprotected.";

fn merge_method_phrase(method: &str) -> &'static str {
    match method {
        "squash" => "squashed into one commit",
        "rebase" => "rebased onto the base branch",
        _ => "with a merge commit",
    }
}

/// Renders one auto-checked `Merge #N` control for every open PR of `task`, and mounts the card of a
/// refused one and the head-pinned confirmation dialog into `overlays` when active.
pub fn merge_controls(
    state: &AppState,
    task: &TaskView,
    task_state: &TaskState,
    disabled: bool,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> Vec<El> {
    if disabled {
        return Vec::new();
    }

    let open_prs: Vec<&TaskItemView> = task
        .items
        .iter()
        .filter(|i| i.is_pull_request() && i.is_open())
        .collect();

    if let Some(confirmation) = &task_state.confirm_merge_pr {
        mount_merge_confirm_dialog(&task.repository, confirmation, theme, overlays);
    }

    open_prs
        .into_iter()
        .map(|pr| pr_merge_control(state, task, task_state, pr, theme, overlays))
        .collect()
}

/// The greyed `Merge` button of a pull request that can't merge, and the open card that says why.
fn refused_merge(
    state: &AppState,
    task: &TaskView,
    task_state: &TaskState,
    pr: &TaskItemView,
    refusal: &MergeRefusal,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let pr_num = pr.number;
    let control = CardControl {
        kind: CardKind::MergeRefusal,
        owner: merge_button_key(pr_num),
        card: format!("task-merge-{pr_num}-card"),
    };
    let open = state.hover_cards.is_open(control.kind, &control.owner);
    let label = format!("Merge #{pr_num}");
    if open {
        mount_refusal_card(state, task, task_state, pr, refusal, &control, overlays);
    }
    let (kind, owner) = (control.kind, control.owner.clone());
    let button = Button::new(label)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Regular)
        .aria_disabled(true)
        .aria_disabled_pressable(true)
        .expanded(open)
        .on_press(move |s: &mut AppState| s.hover_cards.show(kind, &owner))
        .build(&theme.kit)
        .description(refusal.reason.clone());
    control.opened_by(button)
}

/// The card of a greyed `Merge` button: the reason, the run that it names, and the action that
/// checks again.
fn mount_refusal_card(
    state: &AppState,
    task: &TaskView,
    task_state: &TaskState,
    pr: &TaskItemView,
    refusal: &MergeRefusal,
    control: &CardControl,
    overlays: &mut Vec<El>,
) {
    let theme = &state.theme;
    let pr_num = pr.number;
    let words = |words: &str| {
        text(words.to_owned())
            .font(theme.kit.ty.small)
            .wrap()
            .w_full()
    };
    let reason = col()
        .key(format!("task-merge-reason-{pr_num}"))
        .role("status")
        .w_full()
        .gap(4.0)
        .child(words(&refusal.reason).color(theme.colors.text))
        .children(
            refusal
                .detail
                .as_deref()
                .map(|detail| words(detail).color(theme.colors.text_muted)),
        );
    let recheck_key = format!("task-recheck-merge-{pr_num}");
    let mut recheck = Button::new("Check again")
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .on_press(recheck_merge(pr));
    if task_state.waits_for(&Pending::MergeCheck(pr_num)) {
        // Still focusable, so that the focus stays in the card.
        recheck = recheck
            .aria_disabled(true)
            .leading(usine_mark_running_el(12.0, theme));
    }
    let recheck = recheck.build(&theme.kit).key(recheck_key.clone());
    let run = refusal.run.as_ref().map(|id| {
        let known = task.runs.iter().find(|run| run.id == *id);
        let run = ResolvedRunRef {
            run_id: id.clone(),
            loop_name: known.map(|run| run.loop_name.clone()),
            state: known.map(|run| run.state.as_str().to_owned()),
            project_id: None,
        };
        run_chip(&run, &control.card, state, theme)
    });
    let (chip, first) = run.map_or((None, recheck_key.clone()), |(chip, key)| (Some(chip), key));
    let actions = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .justify_between()
        .children(chip)
        .child(recheck);
    let card = HoverCard::new(control.card.clone())
        .width(REFUSAL_WIDTH)
        .label(format!("Merge #{pr_num}"))
        .child(
            col()
                .w_full()
                .gap(12.0)
                .padding(8.0)
                .child(reason)
                .child(actions),
        );
    let place = (Side::Bottom, Align::End, 4.0);
    control.mount(card, (first, recheck_key), place, theme, overlays);
}

/// Asks the server again whether `pr` can merge at the head that the task names.
fn recheck_merge(pr: &TaskItemView) -> impl Fn(&mut AppState) + 'static {
    let pr_num = pr.number;
    let head = pr.pull_request.as_ref().map(|pull| pull.head.clone());
    move |s: &mut AppState| {
        let Some(active) = s.active_task.as_mut() else {
            return;
        };
        if !active.ask(Pending::MergeCheck(pr_num)) {
            return;
        }
        active.merge_error = None;
        let task = active.key.clone();
        s.send(AppCommand::CheckMerge {
            task,
            pull_number: pr_num,
            head: head.clone(),
        });
    }
}

fn pr_merge_control(
    state: &AppState,
    task: &TaskView,
    task_state: &TaskState,
    pr: &TaskItemView,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let pr_num = pr.number;
    if task_state.merging() == Some(pr_num) {
        page::held(ids::TASK_MERGE.on(pr_num.to_string()));
        return row()
            .key(format!("task-merging-{pr_num}"))
            .h(28.0)
            .px(8.0)
            .center_y()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.surface)
            .child(
                text(format!("Merging #{pr_num}…"))
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_secondary),
            );
    }

    let offer = task_state.merge_offer(pr);
    if let MergeOffer::Refused(refusal) = &offer {
        if let Some(MergeCheck::Checked(check)) = task_state.merge_checks.get(&pr_num) {
            page::denied(
                ids::TASK_MERGE.on(pr_num.to_string()),
                format!("Merge #{pr_num}"),
                &check.can.merge,
            );
        }
        return refused_merge(state, task, task_state, pr, refusal, theme, overlays);
    }
    let recheck_btn = IconButton::new(&icons::REFRESH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .label(format!("Re-check merge for #{pr_num}"))
        .help("Re-check merge eligibility")
        .on_press(recheck_merge(pr))
        .build(&theme.kit)
        .key(format!("task-recheck-merge-{pr_num}"));
    let MergeOffer::Ready { head, method } = offer else {
        return row()
            .key(format!("task-merge-ctrl-{pr_num}"))
            .gap(6.0)
            .center_y()
            .child(
                Button::new("Checking…")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Regular)
                    .disabled(true)
                    .help("Checking pull request merge eligibility")
                    .build(&theme.kit)
                    .key(merge_button_key(pr_num)),
            )
            .child(recheck_btn);
    };

    let short_head = short_prefix(&head, 7);
    let tip = format!("Merge PR #{pr_num} via {method} at {short_head}");
    let a11y_label = format!("Merge PR ({method}) #{pr_num}");
    let confirmation = MergeConfirmation {
        pull_number: pr_num,
        title: pr.title.clone(),
        head,
        method,
    };

    let merge = ids::TASK_MERGE.on(pr_num.to_string());
    let merge_btn = Button::new(format!("Merge #{pr_num}"))
        .icon(&icons::CHECK)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .help(tip)
        .page_action(
            merge.clone(),
            format!("Merge #{pr_num}"),
            Takes::unless(task_state.merging().is_some(), true),
            move |s: &mut AppState| {
                if let Some(active) = s.active_task.as_mut() {
                    active.merge_error = None;
                    active.confirm_merge_pr = Some(confirmation.clone());
                }
            },
        )
        .build(&theme.kit)
        .key(merge_button_key(pr_num))
        .label(a11y_label);
    let chord = state.chord_of_supplied(&merge);

    row()
        .key(format!("task-merge-ctrl-{pr_num}"))
        .gap(4.0)
        .center_y()
        .child(with_shortcut_help(merge_btn, chord))
        .child(recheck_btn)
}

fn mount_merge_confirm_dialog(
    repository: &str,
    confirmation: &MergeConfirmation,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let pr_num = confirmation.pull_number;
    let method = confirmation.method.as_str();
    let pr_title = confirmation.title.as_str();
    let short_head = short_prefix(&confirmation.head, 7);
    let repo = repository.to_owned();
    let head = confirmation.head.clone();
    let confirmed_method = confirmation.method.clone();

    let body = col()
        .key("task-merge-confirm-body")
        .w_full()
        .gap(12.0)
        .child(
            text(format!(
                "#{pr_num} {pr_title} — {} ({method}).",
                merge_method_phrase(method)
            ))
            .font(theme.kit.ty.ui)
            .color(theme.colors.text)
            .wrap()
            .w_full(),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text("Pinned head:")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted),
                )
                .child(Pill::code(short_head).ink(theme.colors.accent).build(theme))
                .child(mono_chip(method, theme)),
        )
        .child(
            text(MERGE_BRANCH_DELETED_NOTE)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );

    let footer = row()
        .gap(8.0)
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active.confirm_merge_pr = None;
                    }
                })
                .build(&theme.kit)
                .key("task-merge-cancel-btn"),
        )
        .child(
            Button::new("Confirm merge")
                .icon(&icons::CHECK)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    let Some(active) = s.active_task.as_mut() else {
                        return;
                    };
                    active.confirm_merge_pr = None;
                    active.ask(Pending::Merge(pr_num));
                    active.merge_error = None;
                    let task = active.key.clone();
                    s.send(AppCommand::MergePull {
                        task,
                        repository: repo.clone(),
                        pull_number: pr_num,
                        head: head.clone(),
                        method: confirmed_method.clone(),
                    });
                })
                .build(&theme.kit)
                .key("task-merge-confirm-btn"),
        );

    Dialog::new(
        "task-merge-confirm-dialog",
        format!("Merge pull request #{pr_num}?"),
    )
    .open(true)
    .fit()
    .body_padded(true)
    .on_close(|s: &mut AppState| {
        if let Some(active) = s.active_task.as_mut() {
            active.confirm_merge_pr = None;
        }
    })
    .child(body)
    .footer(footer)
    .mount(theme, overlays);
}

/// Renders an inline danger callout when `task_state.merge_error` is set.
pub fn merge_error_banner(task_state: &TaskState, theme: &UsineTheme) -> Option<El> {
    let err = task_state.merge_error.as_deref()?;
    Some(
        Callout::danger()
            .role("alert")
            .title("Could not merge the pull request")
            .description(err.to_owned())
            .on_close(|s: &mut AppState| {
                if let Some(active) = s.active_task.as_mut() {
                    active.merge_error = None;
                }
            })
            .build(&theme.kit)
            .key("task-merge-error-banner"),
    )
}
