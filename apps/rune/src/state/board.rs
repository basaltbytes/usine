//! Kanban Board UI state, optimistic lane moves, drag state, and folded lane pagination cache.

use std::collections::{HashMap, HashSet};

use super::{AppState, AskedFrom, Route};
use rune::{Live, TextEdit};
use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskView, CreatedIssue, ProjectView, RunSummaryView,
};
use usine_rune_core::commands::{AppCommand, ReadError};
use usine_rune_core::config::lane_fold_key;

/// Phase of an optimistic Board card lane move.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoardMovePhase {
    Saving,
    Syncing,
}

/// Optimistic move tracked per project until GitHub poll observes the label write.
#[derive(Clone, Debug)]
pub struct TrackedBoardMove {
    pub item_key: String,
    pub to_lane: String,
    pub phase: BoardMovePhase,
    pub source_state: String,
    pub source_lane_labels: Vec<String>,
    pub all_lane_labels: Vec<String>,
}

/// Active pointer drag gesture on the Kanban Board.
#[derive(Clone, Debug)]
pub struct BoardDragState {
    pub project: String,
    pub item_key: String,
    pub source_lane_id: String,
    pub active: bool,
    pub over_lane_id: Option<String>,
    pub grab_offset: [f32; 2],
    pub card_width: f32,
    pub live_pos: Live<[f32; 2]>,
}

/// Submenu open inside a Board card's `⋯` contextual menu.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoardMenuSub {
    MoveTo,
    RunHistory,
}

/// Cached lazy-loaded task run history for `CardMenu` -> `Run history`.
#[derive(Clone, Debug, Default)]
pub struct TaskRunHistoryCache {
    pub loading: bool,
    pub runs: Option<Vec<RunSummaryView>>,
    pub error: Option<String>,
}

/// Pending cancel-run confirmation dialog state launched from a Board card's `⋯` menu.
#[derive(Clone, Debug)]
pub struct BoardCancelConfirm {
    pub run_id: String,
    pub loop_name: String,
    pub item_kind: String,
    pub item_number: u64,
}

/// Paginated items fetched for a folded history lane on the Kanban Board.
#[derive(Clone, Debug, Default)]
pub struct FoldedLaneState {
    pub items: Vec<BoardTaskView>,
    pub page: LanePage,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LanePage {
    #[default]
    Complete,
    Next(u64),
    Loading(u64),
    Retry(u64),
}

impl LanePage {
    // Change notices refresh offset zero independently of scrolling.
    pub(super) fn accepts(self, offset: u64) -> bool {
        match self {
            Self::Loading(requested) | Self::Retry(requested) => requested == offset,
            Self::Complete | Self::Next(_) => offset == 0,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub enum IssuePhase {
    #[default]
    Editing,
    Publishing,
    Failed(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IssueMenu {
    Repository,
    Lane,
}

#[derive(Clone, Debug, Default)]
pub struct IssueDraft {
    pub project: String,
    pub repository: String,
    pub title: TextEdit,
    pub body: TextEdit,
    pub to_lane: Option<String>,
    pub menu: Option<IssueMenu>,
    pub phase: IssuePhase,
}

impl AppState {
    pub(super) fn on_issue_created(
        &mut self,
        project: String,
        result: Result<CreatedIssue, String>,
    ) {
        let draft = self.board_ui.issue.as_mut().filter(|draft| {
            draft.project == project && matches!(draft.phase, IssuePhase::Publishing)
        });
        match result {
            Ok(issue) => {
                if draft.is_some() {
                    self.board_ui.issue = None;
                }
                self.push_toast(
                    format!("Created {}#{}", issue.repository, issue.number),
                    false,
                );
            }
            Err(error) => {
                if let Some(draft) = draft {
                    draft.phase = IssuePhase::Failed(error);
                } else {
                    self.push_toast(error, true);
                }
            }
        }
    }
}

/// UI state dedicated to the Kanban Board (`drag-and-drop`, optimistic moves, lane folds, menus).
#[derive(Clone, Debug, Default)]
pub struct BoardUiState {
    pub issue: Option<IssueDraft>,
    pub drag: Option<BoardDragState>,
    pub viewport_rect: Option<[f32; 4]>,
    pub lane_rects: HashMap<String, [f32; 4]>,
    pub moves: HashMap<String, Vec<TrackedBoardMove>>,
    pub move_errors: HashMap<String, String>,
    pub fold_overrides: HashMap<String, bool>,
    pub open_menu_item: Option<String>,
    pub open_menu_sub: Option<BoardMenuSub>,
    pub confirm_cancel: Option<BoardCancelConfirm>,
    pub run_history: HashMap<(String, u64), TaskRunHistoryCache>,
    pub pending_run_actions: HashMap<String, String>,
    /// Where **Run again** was selected, by the run it repeats, until the server answers.
    pub run_again_from: HashMap<String, AskedFrom>,
    pub card_errors: HashMap<String, String>,
    pub cycle_blocked_items: HashSet<String>,
}

impl BoardUiState {
    pub fn clear_transient(&mut self) {
        self.issue = None;
        self.drag = None;
        self.viewport_rect = None;
        self.lane_rects.clear();
        self.open_menu_item = None;
        self.open_menu_sub = None;
        self.confirm_cancel = None;
    }

    pub fn is_lane_folded(&self, project_id: &str, lane: &BoardLaneView) -> bool {
        if !lane.is_foldable() {
            return false;
        }
        let key = lane_fold_key(project_id, lane.id());
        self.fold_overrides
            .get(&key)
            .copied()
            .unwrap_or_else(|| lane.folds_by_default())
    }

    /// Reconciles `Syncing` optimistic moves against a freshly fetched `ProjectView` and any
    /// loaded paginated/folded lane snapshots.
    pub fn reconcile_moves(
        &mut self,
        project: &ProjectView,
        folded_lanes: &HashMap<(String, String), FoldedLaneState>,
    ) {
        let pid = project.project_id();
        let Some(list) = self.moves.get_mut(pid.as_ref()) else {
            return;
        };
        list.retain(|mv| {
            if mv.phase == BoardMovePhase::Saving {
                return true;
            }
            let current = project
                .board
                .lanes
                .iter()
                .flat_map(|lane| {
                    if lane.total_items().is_some()
                        && let Some(loaded) =
                            folded_lanes.get(&(pid.as_ref().to_owned(), lane.id().to_owned()))
                    {
                        loaded.items.as_slice()
                    } else {
                        lane.items()
                    }
                })
                .find(|item| item.item_key == mv.item_key);
            let Some(item) = current else {
                return false;
            };
            if item.state != mv.source_state {
                return false;
            }
            let mut now_lane_labels: Vec<&str> = item
                .labels
                .iter()
                .filter(|lbl| mv.all_lane_labels.iter().any(|l| l == *lbl))
                .map(String::as_str)
                .collect();
            now_lane_labels.sort_unstable();
            let mut src: Vec<&str> = mv.source_lane_labels.iter().map(String::as_str).collect();
            src.sort_unstable();
            now_lane_labels == src
        });
        if list.is_empty() {
            self.moves.remove(pid.as_ref());
        }
    }
}

impl AppState {
    pub fn load_lane_page(&mut self, project: &str, lane: &str, page: LanePage) -> bool {
        let (LanePage::Next(offset) | LanePage::Retry(offset)) = page else {
            return false;
        };
        let key = (project.to_owned(), lane.to_owned());
        let history = self
            .folded_lanes
            .entry(key.clone())
            .or_insert_with(|| FoldedLaneState {
                page: LanePage::Next(0),
                ..Default::default()
            });
        if history.page != page {
            return false;
        }
        history.page = LanePage::Loading(offset);
        self.send(AppCommand::LoadFoldedLane {
            project: key.0,
            lane: key.1,
            offset,
        });
        true
    }

    pub(super) fn on_lane_page_loaded(
        &mut self,
        project: String,
        lane: String,
        offset: u64,
        items: Vec<BoardTaskView>,
        next_offset: Option<u64>,
    ) {
        let entry = self
            .folded_lanes
            .entry((project.clone(), lane))
            .or_default();
        if offset == 0 {
            entry.items = items;
        } else if entry.page.accepts(offset) {
            for item in items {
                if let Some(slot) = entry.items.iter_mut().find(|e| e.item_key == item.item_key) {
                    *slot = item;
                } else {
                    entry.items.push(item);
                }
            }
        } else {
            return;
        }
        entry.page = match entry.page {
            LanePage::Loading(n) | LanePage::Retry(n) if offset == 0 && next_offset == Some(n) => {
                entry.page
            }
            _ => next_offset.map_or(LanePage::Complete, LanePage::Next),
        };
        if let Some(proj) = self.projects.get(&project) {
            self.board_ui.reconcile_moves(proj, &self.folded_lanes);
        }
    }

    pub(super) fn on_project_loaded(
        &mut self,
        project: ProjectView,
        full: bool,
        tx: &mut rune::Tx,
    ) {
        self.request_project_avatars(&project);
        let id = project.project_id().into_owned();
        self.set_project_error(&id, full, None);
        if full {
            self.projects_full.insert(id.clone(), project.clone());
            // Preserve paginated lane totals from an existing board projection.
            self.projects.entry(id).or_insert(project);
        } else {
            if self.projects.is_empty() || self.overview.is_none() {
                tx.instant();
            }
            self.board_ui.reconcile_moves(&project, &self.folded_lanes);
            self.projects.insert(id, project);
        }
    }

    pub(super) fn on_project_failed(&mut self, project: &str, full: bool, error: ReadError) {
        let loaded = if full {
            self.projects_full.contains_key(project)
        } else {
            self.refresh.board_updated.contains_key(project)
        };
        if !loaded {
            self.set_project_error(project, full, Some(&error));
        }
    }

    /// Changes the error on every page that shows this read of `project`.
    fn set_project_error(&mut self, project: &str, full: bool, error: Option<&ReadError>) {
        if self.route.shows_project_read(project, full) {
            self.project_error = error.cloned();
        }
        let tabs: Vec<_> = self.workspace.parked_pages().collect();
        for (id, route) in tabs {
            if route.shows_project_read(project, full)
                && let Some(reads) = self.workspace.reads_of(id)
            {
                reads.project_error = error.cloned();
            }
        }
    }
}

impl Route {
    pub(super) fn shows_project_read(&self, id: &str, full: bool) -> bool {
        match self {
            Self::Board { project } => !full && project == id,
            Self::Tasks { project } => full && project == id,
            _ => false,
        }
    }
}
