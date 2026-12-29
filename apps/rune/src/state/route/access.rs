use usine_rune_core::api::types::{ConversationStatusView, FactoryOverview, OperatorView, permits};

use super::{AppState, Route};

impl AppState {
    /// Returns `true` while the instance is in initial `NeedsSetup` state.
    pub fn in_setup(&self) -> bool {
        self.overview
            .as_ref()
            .is_some_and(FactoryOverview::is_needs_setup)
    }

    /// Returns `true` when the supervisor reports `state == "ready"`.
    pub fn is_supervisor_ready(&self) -> bool {
        self.conversation_status
            .as_ref()
            .is_some_and(ConversationStatusView::is_ready)
    }

    /// Returns the instance's `settings.web_pages` setting, defaulting to `"all"`.
    pub fn web_pages(&self) -> &str {
        self.overview
            .as_ref()
            .map_or("all", FactoryOverview::web_pages)
    }

    /// Returns whether the UI displays `view` under the instance's `web_pages` setting.
    pub fn shows_view(&self, view: OperatorView) -> bool {
        usine_rune_core::api::types::shows_view(self.web_pages(), view, self.is_supervisor_ready())
    }

    /// Returns whether Overview displays Statistics under the instance's `web_pages` setting.
    pub fn shows_statistics(&self) -> bool {
        usine_rune_core::api::types::shows_statistics(self.web_pages())
    }

    /// Returns whether Conversations is accessible: always in `"all"` mode once setup is complete,
    /// and only when the supervisor is ready in `"essential"` mode.
    pub fn shows_conversations(&self) -> bool {
        !self.in_setup() && self.shows_view(OperatorView::Conversations)
    }

    /// Checks whether the current session holds `permission` (scoped to `project`, if any).
    ///
    /// Returns `true` before session permissions load so offline scenes and local admin boot cleanly.
    pub fn can(&self, permission: &str, project: Option<&str>) -> bool {
        if self.session_loaded {
            permits(&self.session_permissions, permission, project)
        } else {
            true
        }
    }

    /// Returns whether the current session holds instance administrator permission.
    pub fn is_admin(&self) -> bool {
        self.can("admin", None)
    }

    /// Keep the startup shell until the authenticated session supplies its grants.
    pub fn can_read_overview(&self) -> bool {
        !self.session_loaded
            || usine_rune_core::api::types::can_read_overview(&self.session_permissions)
    }

    /// Returns whether the current session is authorized to open `route`.
    pub fn can_access_route(&self, route: &Route) -> bool {
        if *route == Route::AppSettings {
            return true;
        }
        if !self.can_read_overview() {
            return *route == Route::Tokens;
        }
        if route.requires_admin() {
            return self.is_admin();
        }
        if let Route::ProjectHistory { project } = route {
            // The server lets whoever reads the project read its revisions.
            return self.can("read", Some(project));
        }
        true
    }

    /// Returns whether the current session can edit configuration entity `kind` scoped to `project`.
    pub fn can_edit_entity(&self, kind: &str, project: Option<&str>) -> bool {
        if self.session_loaded {
            usine_rune_core::api::types::can_edit_entity(&self.session_permissions, kind, project)
        } else {
            true
        }
    }
}
