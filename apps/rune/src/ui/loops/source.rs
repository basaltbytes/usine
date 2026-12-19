use rune::{El, row, text};
use rune_kit::Button;
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};

use super::{DrawerEditorMode, LoopsViewMode, PendingLeave};

pub(super) fn open(state: &mut AppState, identifier: &str) {
    if state.loops_ui.has_unsaved_changes() {
        state.loops_ui.leave_guard = Some(PendingLeave::LoopSource(identifier.into()));
        return;
    }
    state.loops_ui.drawer_mode = DrawerEditorMode::Form;
    state.entity_editor.open_for("loop", identifier, true);
    state.entity_editor.text_mode = true;
    state.send(AppCommand::LoadConfigurationEntity {
        kind: "loop".into(),
        identifier: identifier.into(),
    });
}

pub(super) fn view(state: &AppState, project: &str, theme: &UsineTheme) -> El {
    use crate::ui::settings::editor::{
        EditorLayout, EntityEditorConfig, PageKind, entity_editor_shell, settings_page,
    };

    let ed = &state.entity_editor;
    let permissions = ed.entity.as_ref().and_then(|entity| entity.can.as_ref());
    let writable = state.can_edit_entity("loop", Some(project));
    let loaded = state.loops_ui.view_mode == LoopsViewMode::Flow;
    let action = if loaded { "Edit" } else { "Repair" };
    let history = Route::ProjectHistory {
        project: project.into(),
    };
    let config = EntityEditorConfig {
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
    .disabled(ed.saving || ed.deleting)
    .on_press(|s: &mut AppState| {
        if s.entity_editor.dirty {
            s.entity_editor.leave_guard =
                Some(crate::state::PendingEditorLeave::Route(s.route.clone()));
        } else {
            s.entity_editor.reset();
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
    settings_page("loop-source", PageKind::Form, editor, theme)
}
