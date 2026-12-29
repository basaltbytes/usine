use rune::{El, row, text};
use rune_kit::Button;
use tracing::info;
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, EditorSlot, PendingLeave, Route};
use crate::theme::{UsineTheme, icons};

use super::{DrawerEditorMode, LoopsViewMode, set_view_mode, shows_source};

pub(crate) fn open(state: &mut AppState, identifier: &str) {
    if state.loops_ui.has_unsaved_changes() {
        state.hold(PendingLeave::LoopSource(identifier.into()));
        return;
    }
    // This source takes the place of the one that a link still waits for.
    state
        .loops_ui
        .forget_unloaded_drawer(state.configuration.as_ref());
    state.loops_ui.drawer_mode = DrawerEditorMode::Form;
    let ed = &mut state.loops_ui.source;
    ed.open_for("loop", identifier, true);
    ed.text_mode = true;
    state.send(AppCommand::LoadConfigurationEntity {
        kind: "loop".into(),
        identifier: identifier.into(),
    });
}

/// Opens the source of a loop that the running configuration doesn't load, and so has no form. A
/// source that is open already stays. While that one waits for the server to answer a write, the
/// loop stays the next to open: a write that succeeds closes the source and reads the loops again.
pub(crate) fn open_unloaded(state: &mut AppState, identifier: &str) {
    if shows_source(state) {
        let ui = &mut state.loops_ui;
        let waits = ui.source.is_writing();
        info!(loop_id = %identifier, open = %ui.source.identifier, waits, "Kept the open source");
        if waits {
            ui.drawer_loop = Some(identifier.into());
        }
        return;
    }
    set_view_mode(state, LoopsViewMode::List);
    open(state, identifier);
}

pub(super) fn view(state: &AppState, project: &str, theme: &UsineTheme) -> El {
    use crate::ui::settings::editor::{
        EditorLayout, EntityEditorConfig, entity_editor_shell, settings_page,
    };

    let ed = &state.loops_ui.source;
    let permissions = ed.entity.as_ref().and_then(|entity| entity.can.as_ref());
    let writable = state.can_edit_entity("loop", Some(project));
    let loaded = state.loops_ui.view_mode == LoopsViewMode::Flow;
    let action = if loaded { "Edit" } else { "Repair" };
    let history = Route::ProjectHistory {
        project: project.into(),
    };
    let config = EntityEditorConfig {
        slot: EditorSlot::LoopSource,
        title: format!("{action} {}", ed.identifier),
        subtitle: Some("Edit the YAML frontmatter and Markdown prompt.".into()),
        file_path: None,
        kind: "loop".into(),
        identifier: ed.identifier.clone(),
        can_edit: writable && permissions.is_none_or(|p| p.replace_configuration_entity.allowed),
        can_delete: !loaded
            && writable
            && permissions.is_none_or(|p| p.delete_configuration_entity.allowed),
        direct_edit: true,
        history_route: (state.shows_view(OperatorView::ProjectConfiguration)
            && state.can_access_route(&history))
        .then_some(history),
        references: Vec::new(),
        allow_text_toggle: false,
    };
    let back = Button::new(if loaded {
        "Back to form"
    } else {
        "Back to loops"
    })
    .icon(&icons::ARROW_LEFT)
    .disabled(ed.is_writing())
    .on_press(|s: &mut AppState| {
        if s.loops_ui.source.dirty {
            s.hold(PendingLeave::CloseSource);
        } else {
            s.loops_ui.source.reset();
        }
    })
    .build(&theme.kit)
    .key("loop-source-back");
    let source = text(ed.source_input.text.clone())
        .font(theme.mono_sm())
        .wrap();
    let editor = entity_editor_shell(
        state,
        &config,
        EditorLayout::Page(vec![row().child(back)]),
        None,
        source,
        |_| {},
        theme,
    );
    settings_page(state, "loop-source", editor, theme)
}
