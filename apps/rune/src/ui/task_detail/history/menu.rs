use crate::commands::page::{self, PageControl};
use crate::commands::{CommandId, OpensPage, ids, run_page_target};
use crate::state::{AppState, RunEditFormState, RunEditIntent, TaskState};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{
    MENU_MAX_WIDTH, reveal_current_option, surface_card, with_menu_shortcut, with_shortcut_help,
};
use crate::ui::run::parts::short_prefix;
use crate::ui::stall::retry_description;
use rune::{Chord, Color, Cursor, El, TextEdit, Tx, col, el, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Placement, Popover, Select,
    SelectAppearance, SelectOption, SelectState, TextArea,
};
use usine_rune_core::api::types::{AttemptOutcomeView, FailureView, RunSummaryView};
use usine_rune_core::commands::{AppCommand, RunActionKind};

pub(super) fn step_menu_trigger_and_popover(
    state: &AppState,
    task_state: &TaskState,
    run: &RunSummaryView,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let trigger_key = format!("task-step-menu-btn-{}", run.id);
    let open = task_state.step_menu_run.as_deref() == Some(run.id.as_str());
    let rid_toggle = run.id.clone();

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
    let command = |id: CommandId| {
        let chord = keys_in_reach.then(|| state.chord(id.clone()));
        (id, chord.flatten())
    };
    if open || supplied {
        let mut menu = col()
            .key(format!("task-step-menu-{}", run.id))
            .w_full()
            .gap(2.0);

        let open_run = ids::RUN_OPEN.on(run.id.as_str());
        let chord = state.chord(open_run.clone());
        menu = menu.child(with_menu_shortcut(
            step_menu_item(
                None,
                &format!("step-menu-open-{}", run.id),
                "Open run",
                theme.colors.text,
                None,
                theme,
                {
                    let open_run = open_run.clone();
                    move |s: &mut AppState, tx: &mut Tx| {
                        close_step_menu(s);
                        s.follow_link(open_run.clone(), tx);
                    }
                },
            )
            .opens_page(open_run)
            .prefetch_run(&run.id),
            chord,
            theme,
        ));

        let run_page = run_page_target(Some(project_id), &run.id);
        let chord = state.chord(run_page.clone());
        menu = menu.child(with_menu_shortcut(
            step_menu_item(
                None,
                &format!("step-menu-page-{}", run.id),
                "Open run page",
                theme.colors.text,
                None,
                theme,
                {
                    let run_page = run_page.clone();
                    move |s: &mut AppState, tx: &mut Tx| {
                        close_step_menu(s);
                        s.follow_link(run_page.clone(), tx);
                    }
                },
            )
            .opens_page(run_page)
            .prefetch_run(&run.id),
            chord,
            theme,
        ));

        let has_actions = !busy
            && (run.can.approve.allowed
                || run.can.retry.allowed
                || run.can.edit_and_retry.allowed
                || run.can.run_again.allowed
                || run.can.resolve_failure.allowed
                || run.can.cancel.allowed);

        if has_actions {
            menu = menu.child(
                el().w_full()
                    .h(1.0)
                    .my(2.0)
                    .fill(theme.colors.border_subtle)
                    .a11y_hidden(),
            );
        }

        if !busy && run.can.approve.allowed {
            let rid = run.id.clone();
            menu = menu.child(step_menu_item(
                supplied.then(|| command(ids::RUN_APPROVE)),
                &format!("step-menu-approve-{}", run.id),
                "Approve",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState, _: &mut Tx| {
                    close_step_menu(s);
                    s.start_run_action(&rid, RunActionKind::Approve, "Approving…");
                },
            ));
        }

        if !busy && run.can.retry.allowed {
            let rid = run.id.clone();
            let tip = retry_description(&run.agent_brain, state);
            menu = menu.child(step_menu_item(
                supplied.then(|| command(ids::RUN_RETRY)),
                &format!("step-menu-retry-{}", run.id),
                "Retry",
                theme.colors.text,
                Some(tip),
                theme,
                move |s: &mut AppState, _: &mut Tx| {
                    close_step_menu(s);
                    s.start_run_action(&rid, RunActionKind::Retry, "Retrying…");
                },
            ));
        }

        if !busy && run.can.edit_and_retry.allowed {
            let rid_edit = run.id.clone();
            let agent = run.agent.clone();
            menu = menu.child(step_menu_item(
                supplied.then(|| command(ids::RUN_EDIT_AND_RETRY)),
                &format!("step-menu-edit-retry-{}", run.id),
                "Edit and retry",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState, _: &mut Tx| {
                    close_step_menu(s);
                    if let Some(active) = s.active_task.as_mut() {
                        active.step_confirm_cancel = None;
                        active.step_editing = Some((
                            rid_edit.clone(),
                            RunEditFormState {
                                intent: RunEditIntent::Retry,
                                task_edit: TextEdit::default(),
                                agent: agent.clone(),
                                agent_select: SelectState::default(),
                                submitting: false,
                                error: None,
                            },
                        ));
                    }
                    s.send(AppCommand::LoadRunText {
                        run_id: rid_edit.clone(),
                        part: "task".to_owned(),
                    });
                },
            ));
        }

        if !busy && run.can.run_again.allowed {
            let rid = run.id.clone();
            let project = project_id.to_owned();
            menu = menu.child(step_menu_item(
                supplied.then(|| command(ids::RUN_AGAIN)),
                &format!("step-menu-run-again-{}", run.id),
                "Run again",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState, _: &mut Tx| {
                    close_step_menu(s);
                    if s.run_busy(&rid) {
                        return;
                    }
                    s.board_ui
                        .pending_run_actions
                        .insert(rid.clone(), "Opening a run…".to_owned());
                    s.run_again_unchanged(&rid, Some(&project), None);
                },
            ));

            let rid_edit = run.id.clone();
            let agent = run.agent.clone();
            menu = menu.child(step_menu_item(
                supplied.then(|| command(ids::RUN_EDIT_AND_RUN_AGAIN)),
                &format!("step-menu-edit-run-again-{}", run.id),
                "Edit and run again",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState, _: &mut Tx| {
                    close_step_menu(s);
                    if let Some(active) = s.active_task.as_mut() {
                        active.step_confirm_cancel = None;
                        active.step_editing = Some((
                            rid_edit.clone(),
                            RunEditFormState {
                                intent: RunEditIntent::RunAgain,
                                task_edit: TextEdit::default(),
                                agent: agent.clone(),
                                agent_select: SelectState::default(),
                                submitting: false,
                                error: None,
                            },
                        ));
                    }
                    s.send(AppCommand::LoadRunText {
                        run_id: rid_edit.clone(),
                        part: "task".to_owned(),
                    });
                },
            ));
        }

        if !busy
            && run.can.resolve_failure.allowed
            && let Some(latest) = run.attempts.last()
        {
            let is_question = latest
                .outcome
                .as_ref()
                .and_then(AttemptOutcomeView::failure)
                .is_some_and(FailureView::is_question);
            let rid = run.id.clone();
            let aid = latest.id.clone();
            menu = menu.child(step_menu_item(
                supplied.then(|| command(ids::RUN_RESOLVE)),
                &format!("step-menu-resolve-{}", run.id),
                if is_question {
                    "Mark answered"
                } else {
                    "Mark resolved"
                },
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState, _: &mut Tx| {
                    close_step_menu(s);
                    let action = RunActionKind::ResolveFailure {
                        attempt_id: aid.clone(),
                    };
                    s.start_run_action(&rid, action, "Marking resolved…");
                },
            ));
        }

        if !busy && run.can.cancel.allowed {
            let rid = run.id.clone();
            menu = menu.child(step_menu_item(
                supplied.then(|| command(ids::RUN_CANCEL)),
                &format!("step-menu-cancel-{}", run.id),
                "Cancel run",
                theme.ink(theme.colors.run_failed),
                None,
                theme,
                move |s: &mut AppState, _: &mut Tx| {
                    close_step_menu(s);
                    if let Some(active) = s.active_task.as_mut() {
                        active.step_editing = None;
                        active.step_confirm_cancel = Some(rid.clone());
                    }
                },
            ));
        }

        if open {
            Popover::new(format!("task-step-menu-popover-{}", run.id))
                .anchor_key(trigger_key.clone())
                .placement(Placement::BottomEnd)
                .gutter(4.0)
                .padding(4.0)
                .min_width(184.0)
                .max_width(MENU_MAX_WIDTH)
                .open(true)
                .on_close(|s: &mut AppState| close_step_menu(s))
                .child(menu)
                .mount(theme, overlays);
        }
    }

    IconButton::new(&icons::DOTS_THREE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(format!("Actions for run {}", short_prefix(&run.id, 8)))
        .help("Run actions")
        .on_press(move |s: &mut AppState| {
            if let Some(active) = s.active_task.as_mut() {
                if active.step_menu_run.as_deref() == Some(rid_toggle.as_str()) {
                    active.step_menu_run = None;
                } else {
                    active.step_menu_run = Some(rid_toggle.clone());
                }
            }
        })
        .build(&theme.kit)
        .key(trigger_key)
}

fn close_step_menu(state: &mut AppState) {
    if let Some(active) = state.active_task.as_mut() {
        active.step_menu_run = None;
    }
}

/// An item of the menu, which also supplies `command` and shows the key that runs it.
fn step_menu_item(
    command: Option<(CommandId, Option<Chord>)>,
    key: &str,
    label: &str,
    ink: Color,
    tip: Option<String>,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + Clone + 'static,
) -> El {
    let mut item = row()
        .key(key)
        .w_full()
        .h(28.0)
        .px(8.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .hover(theme.colors.surface_hover.alpha(0.75))
        .cursor(Cursor::Pointer)
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(ink)
                .nowrap()
                .shrink_by(0.0),
        );
    let chord = command.as_ref().and_then(|(_, chord)| *chord);
    item = match command {
        Some((command, chord)) => {
            let item = item.page_press(command, label, on_press);
            with_menu_shortcut(item, chord, theme)
        }
        None => item.on_press_tx(on_press),
    };
    if let Some(help) = tip {
        item = with_shortcut_help(item.help(help), chord);
    }
    item
}

pub(super) fn step_edit_form(
    state: &AppState,
    run: &RunSummaryView,
    form: &RunEditFormState,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let (title, submit_label) = match form.intent {
        RunEditIntent::Retry => ("Edit and retry", "Save and retry"),
        RunEditIntent::RunAgain => ("Edit and run again", "Save and run again"),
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
                .disabled(form.submitting || !valid)
                .on_press(move |s: &mut AppState| {
                    let payload = s
                        .active_task
                        .as_mut()
                        .and_then(|a| a.step_editing.as_mut())
                        .map(|(_, f)| {
                            f.submitting = true;
                            f.error = None;
                            (f.task_edit.text.trim().to_owned(), f.agent.clone())
                        });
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
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action,
                        });
                    }
                })
                .build(&theme.kit)
                .key(format!("task-step-edit-submit-{}", run.id)),
            ),
    )
}
