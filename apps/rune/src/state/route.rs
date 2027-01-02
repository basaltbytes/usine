//! Active desktop shell routes, navigation transitions, `RunDrawer` routing, and permission gates.

mod access;
mod enter;
mod key;

pub use key::TabKey;

use serde::{Deserialize, Serialize};
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::plugins::PageId;

use super::{AppState, Destination, OpenIn, RunDrawerState};

/// Active screen inside the desktop shell. The names of the pages and of their fields are in the
/// file of saved tabs, so a rename loses the tabs of that page.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(
    tag = "page",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Route {
    Overview,
    Board {
        project: String,
    },
    Tasks {
        project: String,
    },
    TaskDetail {
        project: String,
        repository: String,
        number: u64,
    },
    RunDetail {
        project: Option<String>,
        run_id: String,
    },
    Loops {
        project: String,
    },
    Conversations,
    Setup,
    NewProject,
    ProjectSettings {
        project: String,
    },
    ProjectRepository {
        project: String,
        repository: String,
    },
    ProjectAccess {
        project: String,
    },
    ProjectBinding {
        project: String,
        binding: String,
    },
    ProjectHistory {
        project: String,
    },
    Agents,
    AgentDetail {
        agent: String,
    },
    Workers,
    WorkerDetail {
        worker: String,
    },
    Plugins,
    PluginDetail {
        name: String,
    },
    Members,
    InstanceSettings,
    NewInstanceRule,
    InstanceRule {
        rule: String,
    },
    InstanceRepository {
        repository: String,
    },
    InstanceAccess,
    InstanceBinding {
        binding: String,
    },
    InstanceHistory,
    Tokens,
    /// The settings of the app on this computer.
    AppSettings,
    /// A page that a desktop plugin or `init.js` adds.
    PluginPage {
        id: PageId,
    },
}

impl Route {
    /// The name of the page [`Route::Tasks`], for its heading and every entry that opens it.
    pub(crate) const ALL_TASKS: &str = "All tasks";

    pub fn active_project(&self) -> Option<&str> {
        match self {
            Self::Board { project }
            | Self::Tasks { project }
            | Self::TaskDetail { project, .. }
            | Self::Loops { project }
            | Self::ProjectSettings { project }
            | Self::ProjectRepository { project, .. }
            | Self::ProjectAccess { project }
            | Self::ProjectBinding { project, .. }
            | Self::ProjectHistory { project } => Some(project.as_str()),
            Self::RunDetail { project, .. } => project.as_deref(),
            Self::Overview
            | Self::Conversations
            | Self::Setup
            | Self::NewProject
            | Self::Agents
            | Self::AgentDetail { .. }
            | Self::Workers
            | Self::WorkerDetail { .. }
            | Self::Plugins
            | Self::PluginDetail { .. }
            | Self::Members
            | Self::InstanceSettings
            | Self::NewInstanceRule
            | Self::InstanceRule { .. }
            | Self::InstanceRepository { .. }
            | Self::InstanceAccess
            | Self::InstanceBinding { .. }
            | Self::InstanceHistory
            | Self::Tokens
            | Self::AppSettings
            | Self::PluginPage { .. } => None,
        }
    }

    /// Maps this route to its gated [`OperatorView`] (`None` for `Setup` and
    /// `AppSettings`, which are always reachable, and for the pages of desktop plugins).
    pub fn operator_view(&self) -> Option<OperatorView> {
        match self {
            Self::Overview => Some(OperatorView::Desk),
            Self::Board { .. } => Some(OperatorView::Board),
            Self::Tasks { .. } | Self::TaskDetail { .. } => Some(OperatorView::Tasks),
            Self::RunDetail { .. } => Some(OperatorView::Project),
            Self::Loops { .. } => Some(OperatorView::Loops),
            Self::Conversations => Some(OperatorView::Conversations),
            Self::Setup | Self::AppSettings | Self::PluginPage { .. } => None,
            Self::NewProject
            | Self::ProjectSettings { .. }
            | Self::ProjectRepository { .. }
            | Self::ProjectAccess { .. }
            | Self::ProjectBinding { .. }
            | Self::ProjectHistory { .. } => Some(OperatorView::ProjectConfiguration),
            Self::Agents
            | Self::AgentDetail { .. }
            | Self::Workers
            | Self::WorkerDetail { .. }
            | Self::Plugins
            | Self::PluginDetail { .. }
            | Self::InstanceSettings
            | Self::NewInstanceRule
            | Self::InstanceRule { .. }
            | Self::InstanceRepository { .. }
            | Self::InstanceAccess
            | Self::InstanceBinding { .. }
            | Self::InstanceHistory => Some(OperatorView::Configuration),
            Self::Members => Some(OperatorView::Members),
            Self::Tokens => Some(OperatorView::Tokens),
        }
    }

    /// Whether the page lists items whose own pages take its place. Such a page opens again where the
    /// operator left it.
    pub(in crate::state) fn is_list(&self) -> bool {
        match self {
            Self::Overview
            | Self::Board { .. }
            | Self::Tasks { .. }
            | Self::Loops { .. }
            | Self::ProjectSettings { .. }
            | Self::ProjectAccess { .. }
            | Self::ProjectHistory { .. }
            | Self::Agents
            | Self::Workers
            | Self::Plugins
            | Self::Members
            | Self::InstanceSettings
            | Self::InstanceAccess
            | Self::InstanceHistory
            | Self::Tokens
            | Self::PluginPage { .. } => true,
            Self::TaskDetail { .. }
            | Self::RunDetail { .. }
            | Self::Conversations
            | Self::Setup
            | Self::NewProject
            | Self::ProjectRepository { .. }
            | Self::ProjectBinding { .. }
            | Self::AgentDetail { .. }
            | Self::WorkerDetail { .. }
            | Self::PluginDetail { .. }
            | Self::NewInstanceRule
            | Self::InstanceRule { .. }
            | Self::InstanceRepository { .. }
            | Self::InstanceBinding { .. }
            | Self::AppSettings => false,
        }
    }

    /// Returns `true` when this route is restricted to instance administrators.
    pub fn requires_admin(&self) -> bool {
        matches!(
            self,
            Self::NewProject
                | Self::Agents
                | Self::AgentDetail { .. }
                | Self::Workers
                | Self::WorkerDetail { .. }
                | Self::Plugins
                | Self::PluginDetail { .. }
                | Self::Members
                | Self::InstanceSettings
                | Self::NewInstanceRule
                | Self::InstanceRule { .. }
                | Self::InstanceRepository { .. }
                | Self::InstanceBinding { .. }
                | Self::InstanceHistory
                | Self::ProjectBinding { .. }
        )
    }
}

impl AppState {
    /// Opens (or switches) the non-modal floating `RunDrawer` for `run_id` without leaving the
    /// active page. When already on `Route::RunDetail`, navigates directly to the requested run
    /// page so the underlying full-page view is never stranded on a loading screen. The run's
    /// `project` can differ from the page's.
    pub(in crate::state) fn open_project_run(&mut self, run_id: String, project: Option<String>) {
        self.close_conversation_panel();
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.hover_cards.close();
        self.palette_open = false;
        self.row_menu = None;

        if matches!(self.route, Route::RunDetail { .. }) {
            self.navigate(Route::RunDetail { project, run_id });
            return;
        }

        if self.run_drawer.as_ref().is_none_or(|d| d.run_id != run_id) {
            self.put_drawer_away();
            let kept = self.run_for_update(&run_id);
            let closed = kept.and_then(|run| run.closed_drawer.take());
            self.run_drawer = Some(match closed {
                Some(drawer) => drawer.reopened(),
                None => RunDrawerState::new(run_id.clone(), None),
            });
        }
        if let Some(drawer) = &mut self.run_drawer {
            drawer.project = project.or(drawer.project.take());
        }
        self.select_run(&run_id);
    }

    /// Takes the drawer off the screen, and leaves it with its run while it has text that wasn't
    /// sent. Returns its run.
    pub(in crate::state) fn put_drawer_away(&mut self) -> Option<String> {
        let drawer = self.run_drawer.take()?;
        let id = drawer.run_id.clone();
        if drawer.has_unsent_text()
            && let Some(run) = self.run_for_update(&id)
        {
            run.closed_drawer = Some(Box::new(drawer));
        }
        Some(id)
    }

    /// Closes the floating `RunDrawer` and stops SSE transcript tailing unless on `Route::RunDetail`.
    pub fn close_run_drawer(&mut self) {
        if self.put_drawer_away().is_some() {
            if let Route::RunDetail { run_id, .. } = &self.route {
                let matches = self
                    .active_run
                    .as_ref()
                    .and_then(|r| r.detail.as_ref())
                    .is_some_and(|d| d.run.id == *run_id);
                if !matches {
                    let rid = run_id.clone();
                    self.select_run(&rid);
                }
            } else {
                self.leave_run();
                self.send(AppCommand::CloseRun);
            }
        }
    }

    /// The run in the drawer, and the project that its page belongs to.
    pub fn drawer_run(&self) -> Option<(Option<String>, &str)> {
        let drawer = self.run_drawer.as_ref()?;
        let detail = self.active_run.as_ref().and_then(|r| r.detail.as_ref());
        let project = detail
            .and_then(|d| self.project_for_repository(&d.run.repository))
            .or_else(|| drawer.project.clone());
        Some((project, &drawer.run_id))
    }

    /// Opens `route` without asking about unsaved edits. The Conversations page resumes the
    /// conversation it last showed.
    pub(in crate::state) fn navigate(&mut self, route: Route) {
        self.open_destination(Destination::Route(route), OpenIn::Temporary);
    }

    /// Requests what the open **Details** of the statistics show.
    fn load_run_statistics(&mut self) {
        let window = self.statistics.window;
        self.statistics.runs_loading = self.statistics.runs_data_for(window).is_none();
        self.statistics.runs_error = None;
        self.send(AppCommand::LoadRunStatistics { window });
    }

    /// Requests the statistics that Overview shows. It shows none in essential mode, or when the
    /// operator's layout leaves them out.
    fn load_overview_statistics(&mut self) {
        if !self.shows_statistics() || !self.slots.overview.lists("statistics") {
            return;
        }
        let window = self.statistics.window;
        if self.statistics.data_for(window).is_none() {
            self.statistics.loading = true;
        }
        self.send(AppCommand::LoadStatistics { window });
    }

    /// Requests the statistics while Overview is open without them.
    pub(super) fn load_missing_statistics(&mut self) {
        let ready = self.overview.is_some() && !self.in_setup();
        let missing = self.statistics.data_for(self.statistics.window).is_none();
        if ready && self.route == Route::Overview && missing && !self.statistics.loading {
            self.load_overview_statistics();
        }
    }

    /// Shows the setup in place of Overview while the instance needs it.
    pub(super) fn sync_route_after_overview(&mut self) {
        if self.in_setup() {
            self.set_tabs_aside();
            if self.route == Route::Overview {
                self.navigate(Route::Setup);
            }
        }
        self.load_missing_statistics();
        if self.configuration.is_none() {
            self.load_sidebar_configuration();
        }
    }
}
