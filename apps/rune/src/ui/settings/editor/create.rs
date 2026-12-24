//! Shared 2-step entity creation wizard panel and placeholder view.

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextInput};
use usine_rune_core::commands::AppCommand;

use super::{
    EditorLayout, EntityEditorConfig, entity_editor_shell, field_block, settings_card,
    settings_page_header,
};
use crate::state::{AppState, CreateEntityStep, EditorSlot};
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;

/// Shared 2-step Create Entity wizard panel (`CreateEntityStep::Name` probe -> `CreateEntityStep::Form`).
#[allow(clippy::too_many_arguments)]
pub fn create_entity_panel(
    state: &AppState,
    layout: EditorLayout,
    kind: &str,
    title: &str,
    name_label: &str,
    name_placeholder: &str,
    name_hint: &str,
    form_body: El,
    on_save: impl Fn(&mut AppState) + 'static,
    on_cancel: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let safe_kind = sanitize_key_segment(kind);

    match ed.create_step {
        CreateEntityStep::Name => {
            let trimmed = ed.create_name_input.text.trim().to_owned();
            let can_continue = !trimmed.is_empty() && !ed.create_probing;
            let probe_kind_submit = kind.to_owned();
            let probe_kind_btn = kind.to_owned();

            let input = TextInput::new(&ed.create_name_input)
                .placeholder(name_placeholder.to_owned())
                .width(None)
                .invalid(ed.create_probe_error.is_some())
                .read_only(ed.create_probing)
                .on_edit(|s: &mut AppState| &mut s.entity_editor.create_name_input)
                .on_submit(move |s: &mut AppState, _| {
                    let id = s.entity_editor.create_name_input.text.trim().to_owned();
                    if !id.is_empty() && !s.entity_editor.create_probing {
                        s.entity_editor.create_probing = true;
                        s.entity_editor.create_probe_error = None;
                        s.send(AppCommand::ProbeConfigurationEntity {
                            kind: probe_kind_submit.clone(),
                            identifier: id,
                        });
                    }
                })
                .build(&theme.kit)
                .key(format!("create-entity-name-{safe_kind}"));

            let card_body = col()
                .w_full()
                .gap(12.0)
                .child(field_block(
                    name_label,
                    Some(name_hint),
                    ed.create_probe_error.as_deref(),
                    input,
                    theme,
                ))
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(
                            Button::new(if ed.create_probing {
                                "Checking…"
                            } else {
                                "Continue"
                            })
                            .variant(ButtonVariant::Contrast)
                            .control_size(ControlSize::Regular)
                            .disabled(!can_continue)
                            .on_press(move |s: &mut AppState| {
                                let id = s.entity_editor.create_name_input.text.trim().to_owned();
                                if !id.is_empty() {
                                    s.entity_editor.create_probing = true;
                                    s.entity_editor.create_probe_error = None;
                                    s.send(AppCommand::ProbeConfigurationEntity {
                                        kind: probe_kind_btn.clone(),
                                        identifier: id,
                                    });
                                }
                            })
                            .build(&theme.kit)
                            .key(format!("create-entity-continue-{safe_kind}")),
                        )
                        .child(
                            Button::new("Cancel")
                                .variant(ButtonVariant::Ghost)
                                .control_size(ControlSize::Regular)
                                .disabled(ed.create_probing)
                                .on_press(on_cancel)
                                .build(&theme.kit)
                                .key(format!("create-entity-cancel-{safe_kind}")),
                        ),
                );

            col()
                .key(format!("create-entity-step-name-{safe_kind}"))
                .w_full()
                .gap(20.0)
                .child(layout.header(state, title, None, None, None, theme))
                .child(settings_card(
                    "Choose a name",
                    Some("The name uniquely identifies this configuration entity."),
                    None,
                    card_body,
                    theme,
                ))
        }
        CreateEntityStep::Form => {
            let cfg = EntityEditorConfig {
                slot: EditorSlot::Settings,
                title: format!("{title}: {}", ed.identifier),
                subtitle: None,
                file_path: None,
                kind: kind.to_owned(),
                identifier: ed.identifier.clone(),
                can_edit: true,
                can_delete: false,
                direct_edit: true,
                history_route: None,
                references: Vec::new(),
                allow_text_toggle: true,
            };

            let back_row = row().w_full().gap(8.0).center_y().child(
                Button::new("Change name")
                    .icon(&icons::ARROW_LEFT)
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .disabled(ed.saving)
                    .on_press(|s: &mut AppState| {
                        s.entity_editor.create_step = CreateEntityStep::Name;
                        s.entity_editor.create_probe_error = None;
                        s.entity_editor.write_error = None;
                    })
                    .build(&theme.kit)
                    .key(format!("create-entity-back-{safe_kind}")),
            );

            let mut layout = layout;
            match &mut layout {
                EditorLayout::Page(items) | EditorLayout::Embedded(items) => items.push(back_row),
            }
            col()
                .key(format!("create-entity-step-form-{safe_kind}"))
                .w_full()
                .child(entity_editor_shell(
                    state, &cfg, layout, None, form_body, on_save, theme,
                ))
        }
    }
}

/// Minimal placeholder card displaying current entity load status until Wave 3B/3C replace it.
#[allow(dead_code)]
pub fn entity_editor_placeholder(
    title: &str,
    kind: &str,
    identifier: &str,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let status = if state.entity_editor.loading {
        format!("Loading {kind} {identifier}…")
    } else if let Some(err) = &state.entity_editor.load_error {
        err.clone()
    } else if let Some(entity) = &state.entity_editor.entity {
        format!("Loaded revision #{} ({kind}: {identifier})", entity.number)
    } else {
        format!("Configuration entity {kind}: {identifier}")
    };

    let safe_id = sanitize_key_segment(&format!("{kind}-{identifier}"));
    col()
        .key(format!("entity-editor-{safe_id}"))
        .w_full()
        .gap(12.0)
        .child(settings_page_header(state, title, None, None, theme))
        .child(settings_card(
            &format!("{kind}: {identifier}"),
            None,
            None,
            text(status)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted),
            theme,
        ))
}
