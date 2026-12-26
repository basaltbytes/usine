//! Keep the clicked identity stable while the list behind the detail refreshes.
use super::{AppState, Route};
use usine_rune_core::api::types::{BoardItemLink, BoardTaskView, RunSummaryView};
use usine_rune_core::commands::TaskKey;

#[derive(Clone, Debug)]
pub struct TaskPreview {
    pub title: String,
    pub kind: String,
    pub state: String,
    pub lane: Option<String>,
    pub labels: Vec<String>,
    pub run_state: Option<String>,
}

impl TaskPreview {
    pub fn from_item(item: &BoardItemLink) -> Self {
        Self {
            title: item.title.clone(),
            kind: item.kind.clone(),
            state: item.state.clone(),
            lane: None,
            labels: item.labels.clone(),
            run_state: None,
        }
    }

    fn from_card(card: &BoardTaskView, number: u64, lane: &str) -> Self {
        let origin = card.items.iter().find(|i| i.number == number);
        Self {
            title: card.title.clone(),
            kind: origin.map_or(&card.kind, |o| &o.kind).clone(),
            state: origin.map_or(&card.state, |o| &o.state).clone(),
            lane: Some(lane.to_owned()),
            labels: card.labels.clone(),
            run_state: card
                .run
                .as_ref()
                .map(|r| r.state.label_text())
                .or_else(|| card.loop_states.first().map(|l| l.state.label_text())),
        }
    }
}

/// What the app knows of a run that it hasn't loaded.
#[derive(Default)]
pub(crate) struct RunName {
    pub title: String,
    pub loop_name: Option<String>,
    /// The number of the task's issue or pull request.
    pub number: Option<u64>,
}

impl RunName {
    fn of(run: &RunSummaryView, item: Option<&BoardItemLink>) -> Self {
        let subject = item
            .map(|i| format!("{}#{} · {}", run.repository, i.number, i.title))
            .unwrap_or_else(|| {
                if run.item_key.starts_with(&run.repository) {
                    run.item_key.clone()
                } else {
                    format!("{} · {}", run.repository, run.item_key)
                }
            });
        let state = run.state.label_text();
        Self {
            title: format!("{} · {state} · {subject}", run.loop_name),
            loop_name: Some(run.loop_name.clone()),
            number: item
                .map(|i| i.number)
                .or_else(|| item_number(&run.item_key)),
        }
    }
}

/// The number in the key of an issue or a pull request, such as `acme/core#142`.
pub(crate) fn item_number(item_key: &str) -> Option<u64> {
    item_key.rsplit_once('#')?.1.parse().ok()
}

impl AppState {
    pub(crate) fn task_preview(&self, project: &str, key: &TaskKey) -> Option<TaskPreview> {
        let board = self.project_by_id(project);
        let full = self.projects_full.get(project);
        let views = if matches!(self.route, Route::Tasks { .. }) {
            [full, board]
        } else {
            [board, full]
        };
        for view in views.into_iter().flatten() {
            for lane in &view.board.lanes {
                let folded = self
                    .folded_lanes
                    .get(&(project.to_owned(), lane.id().to_owned()));
                for card in lane
                    .items()
                    .iter()
                    .chain(folded.into_iter().flat_map(|f| &f.items))
                {
                    if card.repository.eq_ignore_ascii_case(&key.repository)
                        && (card.number == key.number
                            || card.items.iter().any(|i| i.number == key.number))
                    {
                        return Some(TaskPreview::from_card(card, key.number, lane.name()));
                    }
                }
            }
        }
        None
    }

    pub fn supply_task_preview(&mut self, repository: &str, number: u64, preview: TaskPreview) {
        if let Some(task) = &mut self.active_task
            && task.key.repository == repository
            && task.key.number == number
            && task.task.is_none()
        {
            if let Some(existing) = task.preview.as_mut() {
                existing.run_state = preview.run_state.or(existing.run_state.take());
                if !preview.title.is_empty() {
                    existing.title = preview.title;
                }
                if !preview.labels.is_empty() {
                    existing.labels = preview.labels;
                }
            } else {
                task.preview = Some(preview);
            }
        }
    }

    pub(super) fn run_title(&self, id: &str) -> Option<String> {
        self.run_name(id).map(|name| name.title)
    }

    pub(crate) fn run_name(&self, id: &str) -> Option<RunName> {
        let desk = self
            .desk
            .running
            .iter()
            .map(|e| (&e.run, e.item.as_ref()))
            .chain(
                self.desk
                    .last_outcomes
                    .iter()
                    .map(|e| (&e.run, e.item.as_ref())),
            )
            .chain(
                self.desk
                    .not_moving
                    .iter()
                    .filter_map(|e| Some((e.stall_run()?, Some(&e.item)))),
            );
        for (run, item) in desk {
            if run.id == id {
                return Some(RunName::of(run, item));
            }
        }
        let history = self
            .board_ui
            .run_history
            .values()
            .flat_map(|h| h.runs.iter().flatten());
        let task = self
            .active_task
            .iter()
            .flat_map(|t| t.task.iter().flat_map(|v| &v.runs));
        let projects = self
            .ordered_projects()
            .into_iter()
            .chain(self.projects_full.values());
        for project in projects {
            for card in project.board.lanes.iter().flat_map(|l| l.items()) {
                if let Some(run) = card
                    .run
                    .iter()
                    .chain(&card.run_context)
                    .find(|r| r.id == id)
                {
                    return Some(RunName::of(run, card.origin_item()));
                }
            }
            if let Some(run) = project.runs.iter().flatten().find(|r| r.id == id) {
                return Some(RunName::of(run, None));
            }
        }
        let folded = self
            .folded_lanes
            .values()
            .flat_map(|f| &f.items)
            .flat_map(|c| c.run.iter().chain(&c.run_context));
        if let Some(run) = history.chain(task).chain(folded).find(|r| r.id == id) {
            return Some(RunName::of(run, None));
        }
        let overview = self.overview.as_ref()?;
        for need in overview
            .needs_you()
            .iter()
            .chain(overview.dismissed_needs())
        {
            if let Some(attempt) = need
                .affected_attempts()
                .into_iter()
                .find(|a| a.run_id == id)
            {
                return Some(RunName {
                    title: format!(
                        "{} · {} · Attempt {}",
                        attempt.loop_name, attempt.repository, attempt.attempt_number
                    ),
                    loop_name: Some(attempt.loop_name.clone()),
                    number: need.item_link().map(|item| item.number),
                });
            }
            if let Some((fix_id, name)) = need.fix_run()
                && fix_id == id
            {
                return Some(RunName {
                    title: format!("{} · {}", name, need.repository().unwrap_or_default()),
                    loop_name: Some(name.to_owned()),
                    number: need.item_link().map(|item| item.number),
                });
            }
        }
        let need = overview
            .needs_you()
            .iter()
            .chain(overview.dismissed_needs())
            .find(|n| n.run_id() == Some(id))?;
        let mut parts = Vec::new();
        if let Some(name) = need.loop_name() {
            parts.push(name.to_owned());
        }
        if let Some(state) = need.str_field("state") {
            parts.push(state.to_owned());
        }
        if let Some(repo) = need.repository() {
            parts.push(repo);
        }
        if let Some(item) = need.item_link() {
            parts.push(format!("#{} · {}", item.number, item.title));
        } else if let Some(item) = need.raw.get("item")
            && let Some(number) = item.get("number").and_then(|n| n.as_u64())
        {
            let title = item
                .get("title")
                .and_then(|t| t.as_str())
                .unwrap_or_default();
            parts.push(format!("#{number} · {title}"));
        } else {
            parts.push(need.title());
        }
        Some(RunName {
            title: parts.join(" · "),
            loop_name: need.loop_name().map(str::to_owned),
            number: need.item_link().map(|item| item.number),
        })
    }
}
