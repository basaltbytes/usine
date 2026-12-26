//! `New loop` overlay dialog: pick a short name and roster agent, then create the loop paused.

use rune::{El, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, Select, SelectAppearance, SelectOption, TextInput,
};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::{project_loops, project_quarantined};

use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{compact_empty_state, reveal_current_option};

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
        compact_empty_state("No agents configured in the roster yet.", theme)
    } else {
        make_agent_select(agent_options.clone()).build_trigger(&theme.kit)
    };

    let mut body = col()
        .key("new-loop-dialog-body")
        .w_full()
        .gap(12.0)
        .child(
            text("Starts paused.")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap(),
        )
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    text("Loop name")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_secondary),
                )
                .child(name_input)
                .child(
                    text(format!("{project_id}/<name> (lowercase, digits, hyphens)"))
                        .font(theme.kit.ty.small)
                        .color(theme.detail_ink)
                        .wrap(),
                ),
        )
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    text("Agent")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_secondary),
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
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere(),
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
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.loops_ui.new_loop = None)
        .child(body)
        .footer(footer)
        .mount(theme, overlays);

    // Mount the Select dropdown overlay AFTER the Dialog so it paints above the modal scrim.
    if has_agents {
        make_agent_select(agent_options).build_overlay(&theme.kit, overlays);
        reveal_current_option(overlays, "new-loop-agent-select", &modal.agent);
    }
}

fn submit_new_loop(state: &mut AppState, project_id: &str) {
    if !super::can_create_loop(state, project_id) {
        state.loops_ui.new_loop = None;
        return;
    }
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
                || project_quarantined(cfg, project_id)
                    .iter()
                    .any(|l| l.name == full_name)
        });
    if duplicate {
        if let Some(m) = state.loops_ui.new_loop.as_mut() {
            m.error = Some("A loop with this name already exists in this project.".to_owned());
        }
        return;
    }

    let item = modal.item.clone();
    if let Some(m) = state.loops_ui.new_loop.as_mut() {
        m.submitting = true;
        m.error = None;
    }
    state.send(AppCommand::CreateLoop {
        project: project_id.to_owned(),
        short_name: short,
        agent,
        item,
        message: None,
    });
}
