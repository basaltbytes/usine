//! Shared Settings tab bar (`General`, `Access`, `History`) for Project and Instance settings.

use crate::ui::components::{page_tab, page_tabs};
use rune::El;

use crate::state::{AppState, Route};
use crate::theme::UsineTheme;
use crate::ui::markdown::sanitize_key_segment;

fn settings_tab_button(
    key: String,
    label: &str,
    active: bool,
    target: Route,
    theme: &UsineTheme,
) -> El {
    page_tab(key, label, active, theme)
        .on_press(move |s: &mut AppState| s.request_navigate(target.clone()))
}

/// Renders the `General | Access | History` tab strip for a project's Settings pages.
pub fn project_settings_tabs(state: &AppState, project: &str, theme: &UsineTheme) -> El {
    let safe_project = sanitize_key_segment(project);
    let on_general = matches!(
        &state.route,
        Route::ProjectSettings { project: p } | Route::ProjectRepository { project: p, .. }
            if p == project
    );
    let on_access = matches!(
        &state.route,
        Route::ProjectAccess { project: p } | Route::ProjectBinding { project: p, .. }
            if p == project
    );
    let on_history = matches!(&state.route, Route::ProjectHistory { project: p } if p == project);

    let mut bar = page_tabs(format!("project-settings-tabs-{safe_project}"), theme)
        .w_full()
        .child(settings_tab_button(
            format!("project-tab-general-{safe_project}"),
            "General",
            on_general,
            Route::ProjectSettings {
                project: project.to_owned(),
            },
            theme,
        ))
        .child(settings_tab_button(
            format!("project-tab-access-{safe_project}"),
            "Access",
            on_access,
            Route::ProjectAccess {
                project: project.to_owned(),
            },
            theme,
        ));

    if state.is_admin() || state.can("maintain", Some(project)) {
        bar = bar.child(settings_tab_button(
            format!("project-tab-history-{safe_project}"),
            "History",
            on_history,
            Route::ProjectHistory {
                project: project.to_owned(),
            },
            theme,
        ));
    }

    bar
}

/// Renders the `General | Access | History` tab strip for the instance's Settings pages.
pub fn instance_settings_tabs(state: &AppState, theme: &UsineTheme) -> El {
    let on_general = matches!(
        &state.route,
        Route::InstanceSettings
            | Route::NewInstanceRule
            | Route::InstanceRule { .. }
            | Route::InstanceRepository { .. }
    );
    let on_access = matches!(
        &state.route,
        Route::InstanceAccess | Route::InstanceBinding { .. }
    );
    let on_history = matches!(&state.route, Route::InstanceHistory);

    let mut bar = page_tabs("instance-settings-tabs", theme).w_full();

    if state.is_admin() {
        bar = bar.child(settings_tab_button(
            "instance-tab-general".to_owned(),
            "General",
            on_general,
            Route::InstanceSettings,
            theme,
        ));
    }
    bar = bar.child(settings_tab_button(
        "instance-tab-access".to_owned(),
        "Access",
        on_access,
        Route::InstanceAccess,
        theme,
    ));
    if state.is_admin() {
        bar = bar.child(settings_tab_button(
            "instance-tab-history".to_owned(),
            "History",
            on_history,
            Route::InstanceHistory,
            theme,
        ));
    }

    bar
}
