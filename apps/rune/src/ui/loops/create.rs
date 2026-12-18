//! `New loop` overlay dialog: pick a short name and roster agent, then create the loop paused.

use rune::{El, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, Select, SelectAppearance, SelectOption, TextInput,
};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::{FlowStream, new_loop_template_on, project_loops};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};

/// Mounts the `New loop` dialog into `overlays` when open.
pub fn mount_new_loop_dialog(
    state: &AppState,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(modal) = &state.loops_ui.new_loop else {
        return;
    };

    let roster = state
        .configuration
        .as_ref()
        .map(|c| c.agents.as_slice())
        .unwrap_or(&[]);
    let agent_options: Vec<SelectOption> = roster
        .iter()
        .map(|a| {
            SelectOption::new(
                a.name.clone(),
                format!("{} — {} · {}", a.name, a.harness, a.model),
            )
        })
        .collect();

    let name_input = TextInput::new(&modal.name_edit)
        .placeholder("e.g. triage or review-pr")
        .width(None)
        .autofocus()
        .invalid(modal.error.is_some())
        .on_edit_opt(|s: &mut AppState| s.loops_ui.new_loop.as_mut().map(|m| &mut m.name_edit))
        .on_change(|s: &mut AppState, _| {
            if let Some(m) = s.loops_ui.new_loop.as_mut() {
                m.error = None;
            }
        })
        .build(&theme.kit)
        .key("new-loop-name-input");

    let make_agent_select = |options: Vec<SelectOption>| {
        Select::options("new-loop-agent-select", options)
            .appearance(SelectAppearance::Field)
            .fill()
            .match_trigger_width()
            .label("Agent")
            .placeholder("Choose an agent")
            .current((!modal.agent.is_empty()).then_some(modal.agent.as_str()))
            .open_state(&modal.agent_select, |s: &mut AppState| {
                // Safe fallback when modal is open; closure only runs while trigger is mounted.
                match s.loops_ui.new_loop.as_mut() {
                    Some(m) => &mut m.agent_select,
                    None => &mut s.loops_ui.agent_select,
                }
            })
            .on_choose(|s: &mut AppState, val, _| {
                if let Some(m) = s.loops_ui.new_loop.as_mut() {
                    m.agent = val.to_owned();
                    m.error = None;
                }
            })
    };

    let has_agents = !agent_options.is_empty();
    let agent_field = if !has_agents {
        text("No agents configured in the roster yet.")
            .font(theme.kit.ty.small)
            .color(theme.colors.warning)
    } else {
        make_agent_select(agent_options.clone()).build_trigger(&theme.kit)
    };

    let mut body = col()
        .key("new-loop-dialog-body")
        .w_full()
        .gap(14.0)
        .child(
            text("New loops start paused. Review triggers, label changes, and preview matching items before resuming.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        )
        .child(
            col()
                .w_full()
                .gap(5.0)
                .child(
                    text("Step 1 · Loop name")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .child(name_input)
                .child(
                    text(format!("Stored as {project_id}/<name>. Use lowercase letters, numbers, and hyphens."))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0)
                        .wrap(),
                ),
        )
        .child(
            col()
                .w_full()
                .gap(5.0)
                .child(
                    text("Step 2 · Agent")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .child(agent_field),
        )
        .child(super::drawer::settings::item_access(
            Some(&modal.item),
            |s, mode| {
                if let Some(m) = s.loops_ui.new_loop.as_mut() {
                    m.item = mode.to_owned();
                }
            },
            theme,
        ));

    if let Some(err) = &modal.error {
        body = body.child(
            text(err.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap(),
        );
    }

    let proj_submit = project_id.to_owned();
    let submitting = modal.submitting;
    let footer = row()
        .gap(8.0)
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.loops_ui.new_loop = None)
                .build(&theme.kit)
                .key("new-loop-cancel-btn"),
        )
        .child(
            Button::new(if submitting {
                "Creating…"
            } else {
                "Create loop"
            })
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .disabled(submitting)
            .on_press(move |s: &mut AppState| submit_new_loop(s, &proj_submit))
            .build(&theme.kit)
            .key("new-loop-submit-btn"),
        );

    Dialog::new("new-loop-dialog", "New loop")
        .open(true)
        .width(460.0)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.loops_ui.new_loop = None)
        .child(body)
        .footer(footer)
        .build(&theme.kit, overlays);

    // Mount the Select dropdown overlay AFTER the Dialog so it paints above the modal scrim.
    if has_agents {
        make_agent_select(agent_options).build_overlay(&theme.kit, overlays);
    }
}

fn submit_new_loop(state: &mut AppState, project_id: &str) {
    let Some(modal) = state.loops_ui.new_loop.as_ref() else {
        return;
    };
    let short = modal.name_edit.text.trim().to_owned();
    let agent = modal.agent.trim().to_owned();

    if short.is_empty() {
        if let Some(m) = state.loops_ui.new_loop.as_mut() {
            m.error = Some("Enter a loop name.".to_owned());
        }
        return;
    }
    if short.contains('/')
        || !short
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        if let Some(m) = state.loops_ui.new_loop.as_mut() {
            m.error = Some("Use lowercase letters, numbers, and hyphens only.".to_owned());
        }
        return;
    }
    if agent.is_empty() {
        if let Some(m) = state.loops_ui.new_loop.as_mut() {
            m.error = Some("Choose an agent for this loop.".to_owned());
        }
        return;
    }

    let full_name = format!("{project_id}/{short}");
    let duplicate = state.loops_ui.stored_loops.contains_key(&full_name)
        || state.configuration.as_ref().is_some_and(|cfg| {
            project_loops(cfg, project_id)
                .iter()
                .any(|l| l.name == full_name)
        });
    if duplicate {
        if let Some(m) = state.loops_ui.new_loop.as_mut() {
            m.error = Some("A loop with this name already exists in this project.".to_owned());
        }
        return;
    }

    let default_stream = state
        .capabilities
        .issue_stream_name()
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let uses_namespaced = state
                .configuration
                .as_ref()
                .is_some_and(|cfg| cfg.loops.iter().any(|l| l.stream.contains('.')))
                || state.loops_ui.stored_loops.values().any(|(ent, _)| {
                    ent.value
                        .get("trigger")
                        .and_then(|t| t.get("on"))
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|s| s.contains('.'))
                });
            if uses_namespaced {
                FlowStream::Issue.as_namespaced_wire().to_owned()
            } else {
                FlowStream::Issue.as_wire().to_owned()
            }
        });
    let mut value = new_loop_template_on(project_id, &short, &agent, &default_stream);
    value["item"] = serde_json::Value::String(modal.item.clone());
    if let Some(m) = state.loops_ui.new_loop.as_mut() {
        m.submitting = true;
        m.error = None;
    }
    state.send(AppCommand::CreateLoop {
        project: project_id.to_owned(),
        short_name: short,
        value,
        message: None,
    });
}
