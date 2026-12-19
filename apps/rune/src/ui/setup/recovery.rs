use rune::{El, col, row};
use rune_kit::{Button, ButtonVariant, TextArea};
use usine_rune_core::api::types::AccessProblemEntry;
use usine_rune_core::commands::AppCommand;

use super::{muted_small, nested_card, title_text};
use crate::state::{AppState, SetupReplacement};
use crate::theme::UsineTheme;
use crate::ui::components::status_badge;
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
    if !entry.allows_replacement()
        || matches!(state.setup_replacement, SetupReplacement::Unavailable)
    {
        return None;
    }
    let mut body = col().w_full().gap(8.0);
    if matches!(&state.setup_replacement, SetupReplacement::Confirming(problem) if *problem == entry.problem)
    {
        body = body.child(muted_small(
            "usine moves the saved credentials to a backup file. The old App remains on GitHub.",
            theme,
        )).child(row().gap(8.0)
            .child(Button::new("Keep current App")
                .on_press(|s: &mut AppState| s.setup_replacement = SetupReplacement::Available)
                .build(&theme.kit))
            .child(Button::new("Set aside credentials")
                .variant(ButtonVariant::Danger)
                .on_press(|s: &mut AppState| {
                    s.setup_replacement = SetupReplacement::Available;
                    s.send(AppCommand::ReplaceSetupApp);
                })
                .build(&theme.kit)
                .key("setup-confirm-replace")));
    } else {
        let problem = entry.problem.clone();
        body = body.child(
            row().child(
                Button::new("Create another App")
                    .on_press(move |s: &mut AppState| {
                        s.setup_replacement = SetupReplacement::Confirming(problem.clone())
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
    let status = state.conversation_status.as_ref().map(|status| {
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
        line.key("setup-supervisor-status")
    });
    let form = col()
        .w_full()
        .gap(12.0)
        .children(status)
        .child(instance::supervisor_fields(
            state,
            ed.saving || ed.entity.is_none(),
            theme,
        ));
    editor::entity_editor_shell(
        state,
        &cfg,
        editor::EditorLayout::Embedded(vec![]),
        None,
        form,
        |s| {
            let ed = &s.entity_editor;
            let value = instance::serialize_settings_value(&ed.form_value, &ed.form_inputs);
            editor::dispatch_entity_save(s, "settings", "instance", Some(value), None);
        },
        theme,
    )
}
