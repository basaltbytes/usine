use crate::commands::page;
use crate::state::{AppState, RowItem, RunEditFormState, RunEditIntent, RunList};
use crate::theme::UsineTheme;
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::row_menu::{run_actions, supplies_page_commands};
use crate::ui::components::{menu_button, reveal_current_option, surface_card};
use crate::ui::run::parts::short_prefix;
use rune::{El, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Select, SelectAppearance, SelectOption, TextArea,
};
use usine_rune_core::api::types::RunSummaryView;
use usine_rune_core::commands::RunActionKind;

/// The `⋯` button of a run in the history. The newest run also gives its actions as commands of the
/// page, for the palette and the keys.
pub(super) fn step_menu(state: &AppState, run: &RunSummaryView, project_id: &str) -> El {
    if page::collecting() && supplies_page_commands(state, &run.id) {
        for action in run_actions(state, run, Some(project_id), &RunList::History) {
            page::command_tx(action.command, action.label, move |s, tx| {
                (action.act)(s, tx);
            });
        }
    }
    menu_button(
        state,
        menu_item(run),
        format!("task-step-menu-btn-{}", run.id),
        format!("Actions for run {}", short_prefix(&run.id, 8)),
        Some("Run actions"),
    )
    .prefetch_run(&run.id)
}

pub(super) fn menu_item(run: &RunSummaryView) -> RowItem {
    RowItem::Run {
        id: run.id.clone(),
        list: RunList::History,
    }
}

pub(super) fn step_edit_form(
    state: &AppState,
    run: &RunSummaryView,
    form: &RunEditFormState,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let (title, submit_label, busy_label) = match form.intent {
        RunEditIntent::Retry => ("Edit and retry", "Save and retry", "Retrying…"),
        RunEditIntent::RunAgain => ("Edit and run again", "Save and run again", "Opening a run…"),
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
    let selected_valid = roster.iter().any(|a| a == &form.agent) || !form.agent.is_empty();
    let options: Vec<SelectOption> = roster
        .iter()
        .map(|name| SelectOption::new(name.clone(), name.clone()))
        .collect();

    let select_key = format!("task-step-edit-agent-{}", run.id);
    let agent_select = Select::options(select_key.clone(), options)
        .appearance(SelectAppearance::Field)
        .fill()
        .match_trigger_width()
        .label("Agent")
        .placeholder("Choose an agent")
        .current((!form.agent.is_empty()).then_some(form.agent.as_str()))
        .disabled(form.submitting || roster.is_empty())
        .open(form.agent_select.is_open())
        .on_toggle(|s: &mut AppState| {
            if let Some((_, f)) = s.active_task.as_mut().and_then(|a| a.step_editing.as_mut()) {
                f.agent_select.toggle();
            }
        })
        .on_close(|s: &mut AppState| {
            if let Some((_, f)) = s.active_task.as_mut().and_then(|a| a.step_editing.as_mut()) {
                f.agent_select.close();
            }
        })
        .on_choose(|s: &mut AppState, val, _| {
            if let Some((_, f)) = s.active_task.as_mut().and_then(|a| a.step_editing.as_mut()) {
                f.agent = val.to_owned();
                f.agent_select.close();
                f.error = None;
            }
        })
        .build(&theme.kit, overlays);
    reveal_current_option(overlays, &select_key, &form.agent);

    let task_area = TextArea::new(&form.task_edit)
        .placeholder("Updated task prompt…")
        .width(None)
        .rows(5)
        .read_only(form.submitting)
        .on_edit_opt(|s: &mut AppState| {
            s.active_task
                .as_mut()
                .and_then(|a| a.step_editing.as_mut())
                .map(|(_, f)| &mut f.task_edit)
        })
        .build(&theme.kit)
        .key(format!("task-step-edit-prompt-{}", run.id));

    let valid = !form.task_edit.text.trim().is_empty() && selected_valid;
    let rid = run.id.clone();
    let project = project_id.to_owned();
    let intent = form.intent;

    let mut box_el = surface_card(col(), theme)
        .key(format!("task-step-edit-form-{}", run.id))
        .w_full()
        .padding(12.0)
        .gap(12.0)
        .child(
            text(title)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        )
        .child(agent_select)
        .child(task_area);

    if let Some(err) = &form.error {
        box_el = box_el.child(
            text(err.clone())
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere()
                .w_full(),
        );
    }

    box_el.child(
        row()
            .gap(8.0)
            .justify_end()
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .disabled(form.submitting)
                    .on_press(|s: &mut AppState| {
                        if let Some(active) = s.active_task.as_mut() {
                            active.step_editing = None;
                        }
                    })
                    .build(&theme.kit)
                    .key(format!("task-step-edit-cancel-{}", run.id)),
            )
            .child(
                Button::new(if form.submitting {
                    "Saving…"
                } else {
                    submit_label
                })
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .disabled(form.submitting || !valid || state.run_busy(&run.id))
                .on_press(move |s: &mut AppState| {
                    let payload = s
                        .active_task
                        .as_ref()
                        .and_then(|a| a.step_editing.as_ref())
                        .map(|(_, f)| (f.task_edit.text.trim().to_owned(), f.agent.clone()));
                    if let Some((task_text, agent_name)) = payload {
                        let action = match intent {
                            RunEditIntent::Retry => RunActionKind::EditAndRetry {
                                task: task_text,
                                agent: agent_name,
                            },
                            RunEditIntent::RunAgain => RunActionKind::RunAgain {
                                task: task_text,
                                agent: agent_name,
                                project: Some(project.clone()),
                            },
                        };
                        if s.start_run_action(&rid, action, busy_label)
                            && let Some((_, form)) =
                                s.active_task.as_mut().and_then(|a| a.step_editing.as_mut())
                        {
                            form.submitting = true;
                            form.error = None;
                        }
                    }
                })
                .build(&theme.kit)
                .key(format!("task-step-edit-submit-{}", run.id)),
            ),
    )
}
