//! The part of the trail that tells whose history the page lists.

use rune::El;

use super::{breadcrumb_link, breadcrumb_section_label, breadcrumb_sep};
use crate::commands::ids;
use crate::state::AppState;

/// The trail of the page whose history is listed, while the list shows one entity. Without it,
/// opening the history of an agent would drop the agent from the trail.
pub(super) fn subject(state: &AppState, project: Option<&str>) -> Vec<El> {
    let theme = &state.theme;
    let history = &state.history_ui;
    let name = history.identifier_filter.text.trim();
    let Some(kind) = history.kind_filter.as_deref().filter(|_| !name.is_empty()) else {
        return Vec::new();
    };
    let named = |name: &str| breadcrumb_section_label(name, theme);
    let (list, entity): (El, Option<El>) = match (kind, project) {
        ("agent", None) => (
            breadcrumb_link("Agents".to_owned(), ids::NAV_AGENTS, state),
            Some(breadcrumb_link(
                name.to_owned(),
                ids::AGENT_OPEN.on(name),
                state,
            )),
        ),
        ("worker", None) => (
            breadcrumb_link("Workers".to_owned(), ids::NAV_WORKERS, state),
            Some(breadcrumb_link(
                name.to_owned(),
                ids::WORKER_OPEN.on(name),
                state,
            )),
        ),
        ("plugin", None) => (
            breadcrumb_link("Plugins".to_owned(), ids::NAV_PLUGINS, state),
            Some(named(name)),
        ),
        ("settings", None) => (
            breadcrumb_link("Settings".to_owned(), ids::NAV_SETTINGS, state),
            None,
        ),
        ("rule" | "repository", None) => (
            breadcrumb_link("Settings".to_owned(), ids::NAV_SETTINGS, state),
            Some(named(name)),
        ),
        ("binding", None) => (
            breadcrumb_link("Access".to_owned(), ids::NAV_ACCESS, state),
            Some(named(name)),
        ),
        ("loop", Some(project)) => (
            breadcrumb_link("Loops".to_owned(), ids::NAV_LOOPS.on(project), state),
            Some(named(name)),
        ),
        ("project", Some(project)) => (
            breadcrumb_link(
                "Settings".to_owned(),
                ids::NAV_PROJECT_SETTINGS.on(project),
                state,
            ),
            None,
        ),
        ("repository", Some(project)) => (
            breadcrumb_link(
                "Settings".to_owned(),
                ids::NAV_PROJECT_SETTINGS.on(project),
                state,
            ),
            Some(named(name)),
        ),
        ("binding", Some(project)) => (
            breadcrumb_link(
                "Access".to_owned(),
                ids::NAV_PROJECT_ACCESS.on(project),
                state,
            ),
            Some(named(name)),
        ),
        _ => return Vec::new(),
    };
    let mut trail = vec![list, breadcrumb_sep(theme)];
    if let Some(entity) = entity {
        trail.extend([entity, breadcrumb_sep(theme)]);
    }
    trail
}
