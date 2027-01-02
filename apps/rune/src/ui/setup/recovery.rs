use rune::{El, col, row};
use rune_kit::{Button, ButtonVariant, ControlSize, TextArea};
use usine_rune_core::api::types::AccessProblemEntry;
use usine_rune_core::commands::AppCommand;

use super::{muted_small, title_text};
use crate::state::{AppState, EditorSlot};
use crate::theme::UsineTheme;
use crate::ui::components::{nested_standard_card, standard_card, status_badge};
use crate::ui::settings::{editor, instance};

pub(super) fn restore(state: &AppState, theme: &UsineTheme) -> El {
    nested_standard_card(theme)
        .child(title_text("Restore GitHub App credentials", theme))
        .child(
            TextArea::new(&state.setup_credentials)
                .label("Saved GitHub App credentials")
                .placeholder("Paste the contents of github-app.json")
                .secure()
                .rows(3)
                .width(None)
                .on_edit(|s: &mut AppState| &mut s.setup_credentials)
                .build(&theme.kit)
                .key("setup-credentials"),
        )
        .child(
            row().child(
                Button::new("Restore credentials")
                    .disabled(state.setup_credentials.text.trim().is_empty())
                    .on_press(|s: &mut AppState| {
                        let credentials = std::mem::take(&mut s.setup_credentials).text.clone();
                        s.send(AppCommand::RestoreSetup { credentials });
                    })
                    .build(&theme.kit)
                    .key("setup-restore"),
            ),
        )
}

pub(super) fn replace(
    state: &AppState,
    entry: &AccessProblemEntry,
    theme: &UsineTheme,
) -> Option<El> {
    if !entry.allows_replacement() || state.setup_runtime_running != Some(false) {
        return None;
    }
    let mut body = col().w_full().gap(8.0);
    if state.confirming_replacement.as_ref() == Some(&entry.problem) {
        body = body.child(muted_small(
            "usine moves the saved credentials to a backup file. The old App remains on GitHub.",
            theme,
        )).child(row().gap(8.0)
            .child(Button::new("Keep current App")
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| s.confirming_replacement = None)
                .build(&theme.kit)
                .key("setup-keep-app"))
            .child(Button::new("Set aside credentials")
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    s.confirming_replacement = None;
                    s.send(AppCommand::ReplaceSetupApp);
                })
                .build(&theme.kit)
                .key("setup-confirm-replace")));
    } else {
        let problem = entry.problem.clone();
        body = body.child(
            row().child(
                Button::new("Create another App")
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.confirming_replacement = Some(problem.clone())
                    })
                    .build(&theme.kit)
                    .key("setup-replace"),
            ),
        );
    }
    Some(body)
}

pub(super) fn supervisor(state: &AppState, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let cfg = editor::EntityEditorConfig {
        slot: EditorSlot::Settings,
        title: "Supervisor setup".into(),
        subtitle: Some("Optional. Save your selection before activating the factory.".into()),
        file_path: Some("usine.yaml".into()),
        kind: "settings".into(),
        identifier: "instance".into(),
        can_edit: true,
        can_delete: false,
        direct_edit: true,
        history_route: None,
        references: Vec::new(),
        allow_text_toggle: false,
        hidden_draft_paths: Vec::new(),
    };
    let form = col()
        .w_full()
        .gap(12.0)
        .children(supervisor_status(state, theme))
        .child(instance::supervisor_fields(
            state,
            instance::SupervisorPage::Setup,
            ed.saving || ed.entity.is_none(),
            theme,
        ));
    let shell = editor::entity_editor_shell(
        state,
        &cfg,
        editor::EditorLayout::InCard(vec![]),
        None,
        form,
        |s| {
            let ed = &s.entity_editor;
            let value = instance::serialize_settings_value(&ed.form_value, &ed.form_inputs);
            editor::dispatch_entity_save(s, value);
        },
        theme,
    );
    standard_card(theme)
        .key("setup-supervisor-card")
        .child(shell)
}

fn supervisor_status(state: &AppState, theme: &UsineTheme) -> Option<El> {
    if !state.setup_runtime_running? {
        return Some(muted_small("Checked when usine opens", theme).key("setup-supervisor-status"));
    }
    let status = state.conversation_status.as_ref()?;
    let ready = status.is_ready();
    let badge = if ready {
        status_badge("live", Some("Ready"), theme)
    } else {
        status_badge("needs-you", Some("Not ready"), theme)
    };
    let mut line = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(badge.shrink_by(0.0));
    if !ready && let Some(reason) = &status.reason {
        line = line.child(col().grow(1.0).min_w(0.0).child(muted_small(reason, theme)));
    }
    Some(line.key("setup-supervisor-status"))
}
