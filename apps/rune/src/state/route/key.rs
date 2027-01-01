use usine_rune_core::commands::TaskKey;

use super::Route;

/// What makes two routes the same page. A page has at most one tab.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum TabKey {
    Overview,
    Board(String),
    Tasks(String),
    /// The repository in lower case, and the number. The project doesn't matter.
    Task(String, u64),
    Run(String),
    Loops,
    Conversations,
    Settings,
    AppSettings,
    /// The plugin, and its own ID of the page.
    PluginPage(String, String),
}

impl TabKey {
    pub(in crate::state) fn of_task(task: &TaskKey) -> Self {
        Self::Task(task.repository.to_ascii_lowercase(), task.number)
    }
}

impl Route {
    pub(in crate::state) fn task_key(&self) -> Option<TaskKey> {
        match self {
            Self::TaskDetail {
                repository, number, ..
            } => Some(TaskKey {
                repository: repository.clone(),
                number: *number,
            }),
            _ => None,
        }
    }

    pub fn tab_key(&self) -> TabKey {
        match self {
            Self::Overview => TabKey::Overview,
            Self::Board { project } => TabKey::Board(project.clone()),
            Self::Tasks { project } => TabKey::Tasks(project.clone()),
            Self::TaskDetail {
                repository, number, ..
            } => TabKey::Task(repository.to_ascii_lowercase(), *number),
            Self::RunDetail { run_id, .. } => TabKey::Run(run_id.clone()),
            Self::Loops { .. } => TabKey::Loops,
            Self::Conversations => TabKey::Conversations,
            Self::AppSettings => TabKey::AppSettings,
            Self::PluginPage { plugin, page } => TabKey::PluginPage(plugin.clone(), page.clone()),
            Self::Setup
            | Self::NewProject
            | Self::ProjectSettings { .. }
            | Self::ProjectRepository { .. }
            | Self::ProjectAccess { .. }
            | Self::ProjectBinding { .. }
            | Self::ProjectHistory { .. }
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
            | Self::Tokens => TabKey::Settings,
        }
    }
}
