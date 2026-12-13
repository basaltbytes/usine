//! Inline `Edit and retry` / `Edit and run again` form shared by `RunDrawer` and `RunDetail`.

use rune::{Color, Cursor, El, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Select, SelectAppearance, SelectOption, TextArea,
};
use usine_rune_core::api::types::RunView;
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{AppState, RunEditFormState, RunEditIntent};
use crate::theme::UsineTheme;

use super::{RUN_AGAIN_BLOCKED_NOTE, RunTarget, inline_error_el};

/// Returns whether `run` still permits editing with `intent`.
pub fn edit_applies(run: &RunView, intent: RunEditIntent) -> bool {
    match intent {
        RunEditIntent::Retry => run.can.edit_and_retry.allowed,
        RunEditIntent::RunAgain => run.can.run_again.allowed,
    }
}

/// Renders the inline `Edit and retry` / `Edit and run again` form populated from `state.agents`.
pub fn edit_and_retry_el(
    run: &RunView,
    form: &RunEditFormState,
    target: RunTarget,
    state: &AppState,
    theme: &UsineTheme,
    overlays: Option<&mut Vec<El>>,
) -> Option<El> {
    if !edit_applies(run, form.intent) {
        return None;
    }

    let prefix = target.key_prefix();
    let (title, note, submit_label, busy_label) = match form.intent {
        RunEditIntent::Retry => (
            "Edit and retry",
            "Uses the selected agent's current definition, even if you keep the same name. Later attempts use this task and agent until you edit them again.",
            "Save and retry",
            "Retrying…",
        ),
        RunEditIntent::RunAgain => (
            "Edit and run again",
            "Opens a new run on this item with this task and agent. This run is unchanged.",
            "Save and run again",
            "Opening a run…",
        ),
    };

    let roster: Vec<String> = if !state.agents.is_empty() {
        state.agents.clone()
    } else {
        state
            .configuration
            .as_ref()
            .map(|c| c.agents.iter().map(|a| a.name.clone()).collect())
            .unwrap_or_default()
    };

    let selected_in_roster = roster.iter().any(|name| name == &form.agent);
    let run_agent_in_roster = roster.iter().any(|name| name == &run.agent);

    let mut options: Vec<SelectOption> = Vec::with_capacity(roster.len() + 1);
    if !run_agent_in_roster && !run.agent.is_empty() {
        options.push(
            SelectOption::new(run.agent.clone(), format!("{} · unavailable", run.agent))
                .disabled(true),
        );
    }
    for name in &roster {
        options.push(SelectOption::new(name.clone(), name.clone()));
    }

    let valid = !form.task_edit.text.trim().is_empty() && selected_in_roster;

    let task_area = TextArea::new(&form.task_edit)
        .placeholder("Task prompt…")
        .width(None)
        .rows(7)
        .read_only(form.submitting)
        .on_edit_opt(move |s: &mut AppState| target.edit_form_mut(s).map(|f| &mut f.task_edit))
        .on_change(move |s: &mut AppState, _| {
            if let Some(f) = target.edit_form_mut(s) {
                f.error = None;
            }
        })
        .build(&theme.kit)
        .key(format!("{prefix}-edit-task"));

    let select_key = format!("{prefix}-edit-agent");
    let select_disabled = form.submitting || roster.is_empty();
    let select_builder = Select::options(select_key.clone(), options.clone())
        .appearance(SelectAppearance::Field)
        .fill()
        .match_trigger_width()
        .label("Agent")
        .placeholder("Choose an agent")
        .current((!form.agent.is_empty()).then_some(form.agent.as_str()))
        .invalid(!selected_in_roster)
        .disabled(select_disabled)
        .open(form.agent_select.is_open())
        .on_toggle(move |s: &mut AppState| {
            if let Some(f) = target.edit_form_mut(s) {
                f.agent_select.toggle();
            }
        })
        .on_close(move |s: &mut AppState| {
            if let Some(f) = target.edit_form_mut(s) {
                f.agent_select.close();
            }
        })
        .on_choose(move |s: &mut AppState, val, _| {
            if let Some(f) = target.edit_form_mut(s) {
                f.agent = val.to_owned();
                f.agent_select.close();
                f.error = None;
            }
        });

    let mut agent_block = col().w_full().gap(4.0).child(
        text("Agent")
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.subtext1),
    );

    if let Some(layer) = overlays {
        agent_block = agent_block.child(select_builder.build(&theme.kit, layer));
    } else {
        agent_block = agent_block.child(select_builder.trigger(&theme.kit));
        if form.agent_select.is_open() && !select_disabled {
            let mut inline_list = col()
                .key(format!("{prefix}-edit-agent-inline-list"))
                .w_full()
                .padding(4.0)
                .gap(2.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.base)
                .border(1.0, theme.colors.border_input);
            for opt in options {
                let is_sel = opt.id() == form.agent;
                let opt_disabled = opt.is_disabled();
                let opt_id = opt.id().to_owned();
                let mut opt_row = row()
                    .key(format!("{prefix}-edit-agent-opt-{opt_id}"))
                    .w_full()
                    .px(8.0)
                    .py(6.0)
                    .radius(4.0)
                    .fill(if is_sel {
                        theme.colors.mauve.alpha(0.14)
                    } else {
                        Color::TRANSPARENT
                    })
                    .child(
                        text(opt.label().to_owned())
                            .font(theme.kit.ty.small)
                            .color(if opt_disabled {
                                theme.colors.overlay0
                            } else {
                                theme.colors.text
                            }),
                    );
                if !opt_disabled {
                    opt_row = opt_row
                        .hover(theme.colors.surface0)
                        .cursor(Cursor::Pointer)
                        .on_press(move |s: &mut AppState| {
                            if let Some(f) = target.edit_form_mut(s) {
                                f.agent = opt_id.clone();
                                f.agent_select.close();
                                f.error = None;
                            }
                        });
                }
                inline_list = inline_list.child(opt_row);
            }
            agent_block = agent_block.child(inline_list);
        }
    }

    if roster.is_empty() {
        agent_block = agent_block.child(
            text("Agent roster is not loaded yet. Refresh or wait for agents before submitting.")
                .font(theme.kit.ty.small)
                .color(theme.colors.warning)
                .wrap()
                .w_full(),
        );
    } else if !selected_in_roster && !form.agent.is_empty() {
        agent_block = agent_block.child(
            text(format!(
                "{} is not in the loaded agent roster. Select an available agent to continue.",
                form.agent
            ))
            .font(theme.kit.ty.small)
            .color(theme.colors.warning)
            .wrap()
            .w_full(),
        );
    }

    let rid_submit = run.id.clone();
    let intent = form.intent;
    let roster_for_submit = roster.clone();
    let submit_btn = Button::new(if form.submitting {
        busy_label
    } else {
        submit_label
    })
    .variant(ButtonVariant::Contrast)
    .control_size(ControlSize::Small)
    .disabled(form.submitting || !valid)
    .on_press(move |s: &mut AppState| {
        let Some((task_text, chosen_agent)) = target
            .edit_form_mut(s)
            .filter(|f| {
                !f.submitting
                    && !f.task_edit.text.trim().is_empty()
                    && roster_for_submit.iter().any(|name| name == &f.agent)
            })
            .map(|f| {
                f.submitting = true;
                f.error = None;
                (f.task_edit.text.clone(), f.agent.clone())
            })
        else {
            return;
        };
        target.clear_cycle_blocked(s);
        let action = match intent {
            RunEditIntent::Retry => RunActionKind::EditAndRetry {
                task: task_text,
                agent: chosen_agent,
            },
            RunEditIntent::RunAgain => RunActionKind::RunAgain {
                task: task_text,
                agent: chosen_agent,
            },
        };
        s.send(AppCommand::RunAction {
            run_id: rid_submit.clone(),
            action,
        });
    })
    .build(&theme.kit)
    .key(format!("{prefix}-edit-submit"));

    let close_btn = Button::new("Close editor")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .disabled(form.submitting)
        .on_press(move |s: &mut AppState| target.set_editing(s, None))
        .build(&theme.kit)
        .key(format!("{prefix}-edit-close"));

    let mut card = col()
        .key(format!("{prefix}-edit-form"))
        .w_full()
        .padding(12.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_input)
        .child(
            col()
                .w_full()
                .gap(3.0)
                .child(
                    text(title)
                        .font(theme.kit.ty.body_medium)
                        .color(theme.colors.text),
                )
                .child(
                    text(note)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap()
                        .w_full(),
                ),
        )
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    text("Task")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .child(task_area),
        )
        .child(agent_block)
        .child(row().gap(8.0).center_y().child(submit_btn).child(close_btn));

    if target.cycle_blocked(state) {
        card = card.child(
            text(RUN_AGAIN_BLOCKED_NOTE)
                .font(theme.kit.ty.small)
                .color(theme.colors.needs_you)
                .wrap()
                .w_full(),
        );
    }

    if let Some(err) = &form.error {
        card = card.child(inline_error_el(err, theme));
    }

    Some(card)
}
