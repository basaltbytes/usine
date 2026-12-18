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
use self::repos::unassigned_repositories_card;
use self::status::{readonly_settings_body, runtime_status_card};
use self::upgrades::server_upgrades_card;
use crate::state::{AppState, Route};
use crate::theme::UsineTheme;
use crate::ui::settings::editor::{
    EntityEditorConfig, dispatch_entity_save, entity_editor_shell, settings_page,
};
use crate::ui::settings::tabs::instance_settings_tabs;

#[allow(unused_imports)]
pub(crate) use self::general::{effort_options, supervisor_harness_options};
#[allow(unused_imports)]
pub(crate) use self::repos::unassigned_repositories;
pub(crate) use self::serialize::serialize_settings_value;
#[allow(unused_imports)]
pub(crate) use self::upgrades::{release_ref, upgrade_compare_url};

/// Renders `Route::InstanceSettings`.
pub fn settings_view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    let is_admin = state.is_admin();
    if is_admin && state.entity_editor.kind == "rule" {
        return settings_page(
            "rule-editor-scroll",
            980.0,
            rules::editor(state, theme),
            theme,
        );
    }
    let cfg = EntityEditorConfig {
        title: "Instance settings".to_owned(),
        subtitle: Some(
            "Orchestrator limits, upgrade policy, supervisor brain, and tracing.".to_owned(),
        ),
        file_path: Some("usine.yaml".to_owned()),
        kind: "settings".to_owned(),
        identifier: "instance".to_owned(),
        can_edit: is_admin,
        can_delete: false,
        direct_edit: true,
        history_route: is_admin.then_some(Route::InstanceHistory),
        references: Vec::new(),
        allow_text_toggle: true,
    };

    let editor_section = entity_editor_shell(
        state,
        &cfg,
        Some(readonly_settings_body(state, theme)),
        settings_form_body(state, theme),
        |s: &mut AppState| {
            let value =
                serialize_settings_value(&s.entity_editor.form_value, &s.entity_editor.form_inputs);
            s.entity_editor.form_value = value.clone();
            dispatch_entity_save(s, "settings", "instance", Some(value), None);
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
        .child(instance_settings_tabs(state, theme))
        .child(settings_page(
            "instance-settings-scroll",
            980.0,
            page_body,
            theme,
        ))
}
