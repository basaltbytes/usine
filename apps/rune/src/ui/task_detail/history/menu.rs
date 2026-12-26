use std::rc::Rc;

use crate::commands::page::{self, PageControl};
use crate::commands::{CommandCall, CommandId, ids, run_page_target};
use crate::state::{AppState, RunEditFormState, RunEditIntent, TaskState};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{MenuItemExt, mount_with_pages, reveal_current_option, surface_card};
use crate::ui::run::parts::short_prefix;
use crate::ui::stall::retry_description;
use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Menu, MenuItem, Placement,
    Select, SelectAppearance, SelectOption, SelectState, TextArea,
};
use usine_rune_core::api::types::{AttemptOutcomeView, FailureView, RunSummaryView};
use usine_rune_core::commands::{AppCommand, RunActionKind};

pub(super) fn step_menu(
    state: &AppState,
    task_state: &TaskState,
    run: &RunSummaryView,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let open = task_state.step_menu_run.as_deref() == Some(run.id.as_str());

    let newest = task_state
        .task
        .as_ref()
        .and_then(|task| task.runs.first())
        .is_some_and(|first| first.id == run.id);
    let busy = state.run_busy(&run.id);
    let supplied = newest
        && !busy
        && page::collecting()
        && task_state.step_confirm_cancel.as_deref() != Some(run.id.as_str())
        && !task_state
            .step_editing
            .as_ref()
            .is_some_and(|(id, form)| id == &run.id && form.submitting);
    // While the drawer is open, the keys mean its run.
    let keys_in_reach = state.run_drawer.is_none();
    let menu_key = format!("task-step-menu-{}", run.id);
    let item_key = |slug: &str| format!("step-menu-{slug}-{}", run.id);
    let item = |slug: &str, label: &str| MenuItem::new(label).key(item_key(slug));
    if open || supplied {
        let open_run = ids::RUN_OPEN.on(run.id.as_str());
        let run_page = run_page_target(Some(project_id), &run.id);
        let pages = [("open", &open_run), ("page", &run_page)]
            .map(|(slug, page)| (item_key(slug), page.clone()));
        let link = |slug: &str, label: &str, call: CommandCall| {
            item(slug, label)
                .chord(state.chord(call.clone()))
                .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                    close_step_menu(s);
                    s.follow_link(call.clone(), tx);
                })
        };
        let mut menu = Menu::new(menu_key.clone())
            .label("Run actions")
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .min_width(184.0)
            .open(open)
            .on_close(close_step_menu)
            .item(link("open", "Open run", open_run))
            .item(link("page", "Open run page", run_page));
        let actions = if busy {
            Vec::new()
        } else {
            step_actions(state, run, project_id)
        };
        if !actions.is_empty() {
            menu = menu.separator();
        }
        for action in actions {
            let chord = (supplied && keys_in_reach).then(|| state.chord(action.command.clone()));
            let entry = item(action.slug, action.label).danger(action.slug == "cancel");
            let entry = match action.tip {
                Some(tip) => entry.tip(tip, chord.flatten()),
                None => entry.chord(chord.flatten()),
            };
            let run = action.run;
            let pick = move |s: &mut AppState, _: &mut Tx| {
                close_step_menu(s);
                run(s);
            };
            menu = menu.item(if supplied {
                entry.page_press(action.command, action.label, pick)
            } else {
                entry.on_select_tx(pick)
            });
        }
        mount_with_pages(menu, pages, close_step_menu, theme, overlays);
    }

    let id = run.id.clone();
    let button = IconButton::new(&icons::DOTS_THREE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(format!("Actions for run {}", short_prefix(&run.id, 8)))
        .help("Run actions")
        .expanded(open)
        .on_press(move |s: &mut AppState| {
            if let Some(active) = s.active_task.as_mut() {
                active.step_menu_run = Some(id.clone());
            }
        })
        .build(&theme.kit)
        .key(format!("task-step-menu-btn-{}", run.id));
    Menu::new(menu_key)
        .trigger(button)
        .open(open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0)
        .prefetch_run(&run.id)
}

fn close_step_menu(state: &mut AppState) {
    if let Some(active) = state.active_task.as_mut() {
        active.step_menu_run = None;
    }
}

/// What the operator can do with a run of the history.
struct StepAction {
    command: CommandId,
    slug: &'static str,
    label: &'static str,
    tip: Option<String>,
    run: Rc<dyn Fn(&mut AppState)>,
}

impl StepAction {
    fn new(
        command: CommandId,
        slug: &'static str,
        label: &'static str,
        run: impl Fn(&mut AppState) + 'static,
    ) -> Self {
        Self {
            command,
            slug,
            label,
            tip: None,
            run: Rc::new(run),
        }
    }
}

fn step_actions(state: &AppState, run: &RunSummaryView, project_id: &str) -> Vec<StepAction> {
    let mut actions = Vec::new();
    let id = || run.id.clone();
    if run.can.approve.allowed {
        let id = id();
        actions.push(StepAction::new(
            ids::RUN_APPROVE,
            "approve",
            "Approve",
            move |s| {
                s.start_run_action(&id, RunActionKind::Approve, "Approving…");
            },
        ));
    }
    if run.can.retry.allowed {
        let id = id();
        actions.push(StepAction {
            tip: Some(retry_description(&run.agent_brain, state)),
            ..StepAction::new(ids::RUN_RETRY, "retry", "Retry", move |s| {
                s.start_run_action(&id, RunActionKind::Retry, "Retrying…");
            })
        });
    }
    if run.can.edit_and_retry.allowed {
        actions.push(StepAction::new(
            ids::RUN_EDIT_AND_RETRY,
            "edit-retry",
            "Edit and retry",
            edit(run, RunEditIntent::Retry),
        ));
    }
    if run.can.run_again.allowed {
        let id = id();
        let project = project_id.to_owned();
        actions.push(StepAction::new(
            ids::RUN_AGAIN,
            "run-again",
            "Run again",
            move |s| s.run_again_unchanged(&id, Some(&project), None),
        ));
        actions.push(StepAction::new(
            ids::RUN_EDIT_AND_RUN_AGAIN,
            "edit-run-again",
            "Edit and run again",
            edit(run, RunEditIntent::RunAgain),
        ));
    }
    if run.can.resolve_failure.allowed
        && let Some(latest) = run.attempts.last()
    {
        let is_question = latest
            .outcome
            .as_ref()
            .and_then(AttemptOutcomeView::failure)
            .is_some_and(FailureView::is_question);
        let id = id();
        let attempt_id = latest.id.clone();
        actions.push(StepAction::new(
            ids::RUN_RESOLVE,
            "resolve",
            if is_question {
                "Mark answered"
            } else {
                "Mark resolved"
            },
            move |s| {
                let action = RunActionKind::ResolveFailure {
                    attempt_id: attempt_id.clone(),
                };
                s.start_run_action(&id, action, "Marking resolved…");
            },
        ));
    }
    if run.can.cancel.allowed {
        let id = id();
        actions.push(StepAction::new(
            ids::RUN_CANCEL,
            "cancel",
            "Cancel run",
            move |s| {
                if let Some(active) = s.active_task.as_mut() {
                    active.step_editing = None;
                    active.step_confirm_cancel = Some(id.clone());
                }
            },
        ));
    }
    actions
}

/// Opens the form that changes the task and the agent of `run` first, and reads that task.
fn edit(run: &RunSummaryView, intent: RunEditIntent) -> impl Fn(&mut AppState) + use<> {
    let id = run.id.clone();
    let agent = run.agent.clone();
    move |s: &mut AppState| {
        let Some(active) = s.active_task.as_mut() else {
            return;
        };
        active.step_confirm_cancel = None;
        let form = RunEditFormState {
            intent,
            task_edit: TextEdit::default(),
            agent: agent.clone(),
            agent_select: SelectState::default(),
            submitting: false,
            error: None,
        };
        active.step_editing = Some((id.clone(), form));
        let task = active.key.clone();
        s.send(AppCommand::LoadRunText {
            task,
            run_id: id.clone(),
            part: "task".to_owned(),
        });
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
