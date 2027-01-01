//! What a tab says about its page, from the data that the app has. What tells the page from others
//! comes first, because a narrow tab cuts off the end.

use usine_rune_core::api::types::{TaskItemView, TaskView, is_pr_kind};
use usine_rune_core::commands::TaskKey;
use usine_rune_core::flow::short_name;

use super::TabId;
use crate::plugins::full_id;
use crate::state::preview::item_number;
use crate::state::{AppState, ConversationTarget, Destination, Route};
use crate::theme::icons;
use crate::ui::run::parts::resolve_run_task_heading;

impl AppState {
    /// The title of a tab. A page whose data isn't there keeps the title that it had.
    pub fn tab_title(&self, id: TabId) -> String {
        let kept = || {
            let title = &self.workspace.tab(id)?.title;
            (!title.is_empty()).then(|| title.clone())
        };
        self.page_title(id)
            .or_else(kept)
            .unwrap_or_else(|| self.untitled(id))
    }

    /// The conversation on the page of a tab.
    pub(crate) fn tab_conversation(&self, id: TabId) -> Option<String> {
        match self.page_destination(id)? {
            Destination::Conversation(ConversationTarget::Existing(id)) => Some(id),
            _ => None,
        }
    }

    pub fn tab_icon(&self, id: TabId) -> &'static rune::Icon {
        if self.tab_unsaved(id) {
            return &icons::EDIT;
        }
        match self.tab_route(id).unwrap_or(&self.route) {
            Route::Overview => &icons::OVERVIEW,
            Route::Board { .. } => &icons::BOARD,
            Route::Tasks { .. } => &icons::TASKS,
            Route::Loops { .. } => &icons::LOOPS,
            Route::TaskDetail {
                project,
                repository,
                number,
            } => {
                let kind = self.task_kind(project, repository, *number);
                if kind.is_some_and(|kind| is_pr_kind(&kind)) {
                    &icons::PULL_REQUEST
                } else {
                    &icons::ISSUE
                }
            }
            Route::RunDetail { .. } => &icons::PLAY,
            Route::Conversations => &icons::CONVERSATIONS,
            Route::PluginPage { plugin, page } => self
                .desktop_plugins
                .page(plugin, page)
                .map_or(&icons::PLUG, |page| page.icon),
            _ => &icons::GEAR,
        }
    }

    /// Keeps the titles that are known now, for when their data is gone.
    pub(super) fn keep_titles(&mut self) {
        for at in 0..self.workspace.len() {
            let id = self.workspace.tabs[at].id;
            if let Some(title) = self.page_title(id) {
                self.workspace.tabs[at].title = title;
            }
        }
    }

    fn page_title(&self, id: TabId) -> Option<String> {
        let page = |project: &str, page: &str| {
            let name = self.project_by_id(project)?.display_name();
            Some(format!("{page} · {name}"))
        };
        let own = |name: &str| Some(name.to_owned());
        match self.tab_route(id)? {
            Route::Overview => own("Overview"),
            Route::Board { project } => page(project, "Board"),
            Route::Tasks { project } => page(project, "Tasks"),
            Route::Loops { project } => page(project, "Loops"),
            Route::TaskDetail {
                project,
                repository,
                number,
            } => {
                let key = task_key(repository, *number);
                if let Some(task) = self.loaded_task(&key) {
                    return Some(format!(
                        "#{} {}",
                        task.number,
                        task_item(task).map_or(&task.title, |item| &item.title)
                    ));
                }
                let title = self.task_preview(project, &key)?.title;
                (!title.is_empty()).then(|| format!("#{number} {title}"))
            }
            Route::RunDetail { run_id, .. } => self.short_run_title(run_id),
            Route::Conversations => match self.page_destination(id)? {
                Destination::Conversation(ConversationTarget::Existing(id)) => {
                    self.conversation_title(&id).map(str::to_owned)
                }
                _ => own("New conversation"),
            },
            Route::Setup => own("Setup"),
            Route::NewProject => own("New project"),
            Route::ProjectSettings { .. } | Route::InstanceSettings => own("Settings"),
            Route::ProjectAccess { .. } | Route::InstanceAccess => own("Access"),
            Route::ProjectHistory { .. } | Route::InstanceHistory => own("History"),
            Route::Agents => own("Agents"),
            Route::Workers => own("Workers"),
            Route::Plugins => own("Plugins"),
            Route::Members => own("Members"),
            Route::Tokens => own("Tokens"),
            Route::AppSettings => own("App settings"),
            Route::NewInstanceRule => own("New supervisor rule"),
            Route::ProjectRepository { repository, .. }
            | Route::InstanceRepository { repository } => own(repository),
            Route::ProjectBinding { binding, .. } | Route::InstanceBinding { binding } => {
                own(binding)
            }
            Route::PluginPage { plugin, page } => {
                Some(self.desktop_plugins.page(plugin, page)?.title)
            }
            Route::AgentDetail { agent } => own(agent),
            Route::WorkerDetail { worker } => own(worker),
            Route::PluginDetail { name } => own(name),
            Route::InstanceRule { rule } => own(rule),
        }
    }

    /// The title of a page that the app knows nothing of yet.
    fn untitled(&self, id: TabId) -> String {
        match self.tab_route(id) {
            Some(Route::Board { project }) => format!("Board · {project}"),
            Some(Route::Tasks { project }) => format!("Tasks · {project}"),
            Some(Route::Loops { project }) => format!("Loops · {project}"),
            Some(Route::TaskDetail { number, .. }) => format!("#{number}"),
            Some(Route::RunDetail { run_id, .. }) => {
                format!("Run {}", run_id.chars().take(8).collect::<String>())
            }
            Some(Route::PluginPage { plugin, page }) => full_id(plugin, page),
            _ => "Conversations".to_owned(),
        }
    }

    pub(crate) fn conversation_title(&self, id: &str) -> Option<&str> {
        let active = self.active_conversation.iter().map(|c| &c.conversation);
        let listed = self.conversations.iter().map(|entry| &entry.conversation);
        active
            .chain(listed)
            .find(|conversation| conversation.id == id)
            .map(|conversation| conversation.title.as_str())
    }

    pub(crate) fn task_kind(&self, project: &str, repository: &str, number: u64) -> Option<String> {
        let key = task_key(repository, number);
        if let Some(task) = self.loaded_task(&key) {
            return task_item(task).map(|item| item.kind.clone());
        }
        self.task_preview(project, &key).map(|task| task.kind)
    }

    /// The task and the loop of a run, such as `#142 · implement`.
    fn short_run_title(&self, id: &str) -> Option<String> {
        let (loop_name, number) = if let Some(detail) = self.loaded_run(id) {
            let number = resolve_run_task_heading(detail, self)
                .map(|task| task.number)
                .or_else(|| item_number(&detail.run.item_key));
            (detail.run.loop_name.clone(), number?)
        } else {
            let name = self.run_name(id)?;
            (name.loop_name?, name.number?)
        };
        Some(format!("#{number} · {}", short_name(&loop_name)))
    }
}

/// The item that names a task, which can be another one than the page was opened for.
fn task_item(task: &TaskView) -> Option<&TaskItemView> {
    task.items.iter().find(|item| item.number == task.number)
}

fn task_key(repository: &str, number: u64) -> TaskKey {
    TaskKey {
        repository: repository.to_owned(),
        number,
    }
}
