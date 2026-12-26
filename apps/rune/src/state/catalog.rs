//! What the references in prose resolve to, and when that changes.

use std::hash::Hash;

use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::BackendEvent;
use usine_rune_core::references::ReferenceCatalog;

use super::AppState;

impl AppState {
    /// Builds a read-only [`ReferenceCatalog`] snapshot for resolving inline Markdown references.
    pub fn reference_catalog(&self) -> ReferenceCatalog<'_> {
        ReferenceCatalog {
            overview: self.overview.as_ref(),
            projects: &self.projects,
            projects_full: Some(&self.projects_full),
            desk: Some(&self.desk),
            configuration: self.configuration.as_ref(),
            shows_configuration: self.shows_configuration_links(),
        }
    }

    fn shows_configuration_links(&self) -> bool {
        self.shows_view(OperatorView::Configuration) && self.is_admin()
    }

    /// Changes the catalog's version with an event that carries a part of it.
    pub(super) fn observe_catalog(&mut self, event: &BackendEvent) {
        if matches!(
            event,
            BackendEvent::OverviewLoaded(_)
                | BackendEvent::OverviewShellLoaded(_)
                | BackendEvent::OverviewLoadedWithoutAttention(_)
                | BackendEvent::DeskLoaded(_)
                | BackendEvent::ProjectLoaded(_)
                | BackendEvent::ProjectFullLoaded(_)
                | BackendEvent::ConfigurationLoaded(_)
        ) {
            self.catalog_revision += 1;
        }
    }

    /// Part of the version of memoized prose: it changes when a reference can resolve to something
    /// else, such as a task that has moved on.
    pub(crate) fn catalog_version(&self) -> impl Hash {
        (self.catalog_revision, self.shows_configuration_links())
    }
}
