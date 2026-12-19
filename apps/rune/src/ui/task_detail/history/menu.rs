use crate::state::{AppState, Route, RunEditFormState, RunEditIntent, TaskState};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::palette::page;
use crate::ui::run::parts::short_prefix;
use crate::ui::stall::retry_description;
use rune::{Color, Cursor, El, TextEdit, col, el, row, text};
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
    let list_actions = newest
        && page::collecting()
        && task_state.step_confirm_cancel.as_deref() != Some(run.id.as_str())
        && !task_state
            .step_editing
            .as_ref()
            .is_some_and(|(id, form)| id == &run.id && form.submitting);
    if open || list_actions {
        let scope = if list_actions {
            MenuScope::MenuAndPalette
        } else {
            MenuScope::MenuOnly
        };
        let mut menu = col()
            .key(format!("task-step-menu-{}", run.id))
            .w_full()
            .gap(2.0);

        let rid_drawer = run.id.clone();
        menu = menu.child(
            step_menu_item(
                MenuScope::MenuOnly,
                &format!("step-menu-open-{}", run.id),
                "Open run",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.open_run_drawer(rid_drawer.clone());
                },
            )
            .prefetch_run(&run.id),
        );

        let rid_page = run.id.clone();
        let pid = project_id.to_owned();
        menu = menu.child(
            step_menu_item(
                MenuScope::MenuOnly,
                &format!("step-menu-page-{}", run.id),
                "Open run page",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.navigate(Route::RunDetail {
                        project: Some(pid.clone()),
                        run_id: rid_page.clone(),
                    });
                },
            )
            .prefetch_run(&run.id),
        );

        let has_actions = run.can.approve.allowed
            || run.can.retry.allowed
            || run.can.edit_and_retry.allowed
            || run.can.run_again.allowed
            || run.can.resolve_failure.allowed
            || run.can.cancel.allowed;

        if has_actions {
            menu = menu.child(
                el().w_full()
                    .h(1.0)
                    .my(2.0)
                    .fill(theme.colors.border_subtle)
                    .a11y_hidden(),
            );
        }

        if run.can.approve.allowed {
            let rid = run.id.clone();
            menu = menu.child(step_menu_item(
                scope,
                &format!("step-menu-approve-{}", run.id),
                "Approve",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.send(AppCommand::RunAction {
                        run_id: rid.clone(),
                        action: RunActionKind::Approve,
                    });
                },
            ));
        }

        if run.can.retry.allowed {
            let rid = run.id.clone();
            let tip = retry_description(&run.agent_brain, state);
            menu = menu.child(step_menu_item(
                scope,
                &format!("step-menu-retry-{}", run.id),
                "Retry",
                theme.colors.text,
                Some(tip),
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.send(AppCommand::RunAction {
                        run_id: rid.clone(),
                        action: RunActionKind::Retry,
                    });
                },
            ));
        }

        if run.can.edit_and_retry.allowed {
            let rid_edit = run.id.clone();
            let agent = run.agent.clone();
            menu = menu.child(step_menu_item(
                scope,
                &format!("step-menu-edit-retry-{}", run.id),
                "Edit and retry",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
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

        if run.can.run_again.allowed {
            let rid = run.id.clone();
            menu = menu.child(step_menu_item(
                scope,
                &format!("step-menu-run-again-{}", run.id),
                "Run again",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.run_again_unchanged(&rid, None);
                },
            ));

            let rid_edit = run.id.clone();
            let agent = run.agent.clone();
            menu = menu.child(step_menu_item(
                scope,
                &format!("step-menu-edit-run-again-{}", run.id),
                "Edit and run again",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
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

        if run.can.resolve_failure.allowed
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
                scope,
                &format!("step-menu-resolve-{}", run.id),
                if is_question {
                    "Mark answered"
                } else {
                    "Mark resolved"
                },
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.send(AppCommand::RunAction {
                        run_id: rid.clone(),
                        action: RunActionKind::ResolveFailure {
                            attempt_id: aid.clone(),
                        },
                    });
                },
            ));
        }

        if run.can.cancel.allowed {
            let rid = run.id.clone();
            menu = menu.child(step_menu_item(
                scope,
                &format!("step-menu-cancel-{}", run.id),
                "Cancel run",
                theme.colors.run_failed,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    if let Some(active) = s.active_task.as_mut() {
                        active.step_editing = None;
                        active.step_confirm_cancel = Some(rid.clone());
                    }
                },
            ));
        }

        Popover::new(format!("task-step-menu-popover-{}", run.id))
            .anchor_key(trigger_key.clone())
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .padding(4.0)
            .min_width(184.0)
            .open(open)
            .on_close(|s: &mut AppState| close_step_menu(s))
            .child(menu)
            .mount(theme, overlays);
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

#[derive(Clone, Copy)]
enum MenuScope {
    MenuOnly,
    MenuAndPalette,
}

fn step_menu_item(
    scope: MenuScope,
    key: &str,
    label: &str,
    ink: Color,
    tip: Option<String>,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState) + Clone + 'static,
) -> El {
    let mut item = row()
        .key(key)
        .w_full()
        .h(28.0)
        .px(8.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .hover(theme.colors.surface1.alpha(0.75))
        .cursor(Cursor::Pointer)
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(ink),
        );
    item = match scope {
        MenuScope::MenuOnly => item.on_press(on_press),
        MenuScope::MenuAndPalette => item.on_press(page::action(label.to_owned(), on_press)),
    };
    if let Some(help) = tip {
        item = item.help(help);
    }
    item
}

pub(super) fn step_edit_form(
    state: &AppState,
    run: &RunSummaryView,
    form: &RunEditFormState,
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
    let agent_select = Select::options(select_key, options)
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
    let intent = form.intent;

    let mut box_el = col()
        .key(format!("task-step-edit-form-{}", run.id))
        .w_full()
        .padding(12.0)
        .gap(12.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_input)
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
                .color(theme.colors.run_failed)
                .wrap()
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
