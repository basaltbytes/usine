//! Instance Settings (`Route::InstanceSettings`): instance configuration editor, runtime status,
//! unassigned repositories, dynamic provider connections, and server release upgrades.

mod general;
mod providers;
mod repos;
mod rules;
mod serialize;
mod status;
mod upgrades;

#[cfg(test)]
mod tests;

use rune::{El, col};

use self::general::settings_form_body;
use self::providers::provider_connections_card;
pub(crate) use self::repos::repository_picker;
use self::repos::unassigned_repositories_card;
use self::status::{readonly_settings_body, runtime_status_card};
use self::upgrades::server_upgrades_card;
use crate::state::{AppState, EditorSlot, Route};
use crate::theme::UsineTheme;
use crate::ui::settings::editor::{
    EditorLayout, EntityEditorConfig, dispatch_entity_save, entity_editor_shell, settings_page,
    settings_page_header,
};
use crate::ui::settings::tabs::instance_settings_tabs;

pub(crate) use crate::ui::settings::brain::SupervisorPage;

#[allow(unused_imports)]
pub(crate) use self::general::{
    mount_supervisor_models, supervisor_fields, supervisor_harness_options,
};
#[allow(unused_imports)]
pub(crate) use self::repos::unassigned_repositories;
pub(crate) use self::rules::rule_view;
pub(crate) use self::serialize::serialize_settings_value;
#[allow(unused_imports)]
pub(crate) use self::upgrades::{
    UPGRADE_NOW, release_ref, running_upgrade_pill, upgrade_available_copy, upgrade_compare_url,
    upgrade_effect_el,
};

/// Renders `Route::InstanceSettings` in essential mode, which hides everything on the page except
/// what an update of the app can wait for.
pub fn upgrade_view(state: &AppState, theme: &UsineTheme) -> El {
    let content = col()
        .key("instance-upgrade-page")
        .child(settings_page_header(
            state,
            "Instance settings",
            None,
            None,
            theme,
        ))
        .child(server_upgrades_card(state, theme));
    settings_page(state, "instance-upgrade-scroll", content, theme)
}

/// Renders `Route::InstanceSettings`.
pub fn settings_view(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) -> El {
    mount_supervisor_models(state, SupervisorPage::Settings, overlays);
    let is_admin = state.is_admin();
    let cfg = EntityEditorConfig {
        slot: EditorSlot::Settings,
        title: "Instance settings".to_owned(),
        subtitle: None,
        file_path: Some("usine.yaml".to_owned()),
        kind: "settings".to_owned(),
        identifier: "instance".to_owned(),
        can_edit: is_admin,
        can_delete: false,
        direct_edit: true,
        history_route: is_admin.then_some(Route::InstanceHistory),
        references: Vec::new(),
        allow_text_toggle: true,
        hidden_draft_paths: general::supervisor_brain(SupervisorPage::Settings)
            .hidden_draft_paths(&state.entity_editor),
    };

    let editor_section = entity_editor_shell(
        state,
        &cfg,
        EditorLayout::Page(vec![instance_settings_tabs(state, theme)]),
        Some(readonly_settings_body(state, theme)),
        settings_form_body(state, theme),
        |s: &mut AppState| {
            let value =
                serialize_settings_value(&s.entity_editor.form_value, &s.entity_editor.form_inputs);
            s.entity_editor.form_value = value.clone();
            dispatch_entity_save(s, value);
        },
        theme,
    );

    let mut page_body = col()
        .key("instance-settings-content")
        .w_full()
        .gap(20.0)
        .child(editor_section)
        .child(runtime_status_card(state, theme));

    if let Some(card) = rules::rules_card(state, theme) {
        page_body = page_body.child(card);
    }

    if let Some(unassigned) = unassigned_repositories_card(state, theme) {
        page_body = page_body.child(unassigned);
    }

    if is_admin {
        page_body = page_body
            .child(provider_connections_card(state, theme))
            .child(server_upgrades_card(state, theme));
    }

    col()
        .key("instance-settings-page")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(settings_page(
            state,
            "instance-settings-scroll",
            page_body,
            theme,
        ))
}
