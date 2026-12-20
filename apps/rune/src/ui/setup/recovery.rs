use rune::{El, col, row};
use rune_kit::{Button, ButtonVariant, ControlSize, TextArea};
use usine_rune_core::api::types::SetupStateView;
use usine_rune_core::commands::AppCommand;

use super::{muted_small, nested_card, title_text};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::settings::{editor, instance};

pub(super) fn restore(state: &AppState, theme: &UsineTheme) -> El {
    nested_card(theme)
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
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Regular)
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

pub(super) fn replace(state: &AppState, setup: &SetupStateView, theme: &UsineTheme) -> Option<El> {
    if !setup.problems().iter().any(|entry| {
        matches!(
            entry.problem["_tag"].as_str(),
            Some("AppOwnedByOtherAccount" | "AppCredentialsRejected")
        )
    }) {
        return None;
    }
    let mut body = col().w_full().gap(8.0);
    if state.confirm_replace_app {
        body = body.child(muted_small(
            "usine moves the saved credentials to a backup file. The old App remains on GitHub.",
            theme,
        )).child(row().gap(8.0)
            .child(Button::new("Keep current App")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.confirm_replace_app = false)
                .build(&theme.kit))
            .child(Button::new("Set aside credentials")
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| {
                    s.confirm_replace_app = false;
                    s.send(AppCommand::ReplaceSetupApp);
                })
                .build(&theme.kit)
                .key("setup-confirm-replace")));
    } else {
        body = body.child(
            row().child(
                Button::new("Create another GitHub App")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Regular)
                    .on_press(|s: &mut AppState| s.confirm_replace_app = true)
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
    };
    editor::entity_editor_shell(
        state,
        &cfg,
        editor::EditorLayout::Embedded(vec![]),
        None,
        instance::supervisor_fields(state, ed.saving || ed.entity.is_none(), theme),
        |s| {
            let ed = &s.entity_editor;
            let value = instance::serialize_settings_value(&ed.form_value, &ed.form_inputs);
            editor::dispatch_entity_save(s, "settings", "instance", Some(value), None);
        },
        theme,
    )
}
